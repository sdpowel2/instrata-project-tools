# Vendor Connections — Implementation Plan

Branch: `feature/vendor-connections` (cut from `main`, 2026-12-02)
Status: **Approved 2026-12-02 with the recommended defaults (§11). Phases 1–4 and 7 built on the branch (2026-12-02), migration applied and `vendor-price-sync` deployed to production 2026-12-03. Live 2026-12-04: production credentials set, dry run reviewed, auto-apply and the daily 2:00 AM ET schedule on.** Phase 0 (sandbox spike) is now the **Test connection** button, so it runs after the deploy instead of before it.

**Build state (2026-12-02):**
- Migration `supabase/migrations/add_vendor_connections.sql`.
- Edge function `supabase/functions/vendor-price-sync/` (`index.ts`, `matching.ts`, `connectors/tdsynnex.ts`).
- UI: `app/src/components/vendors/` and `app/src/lib/vendorConnections.ts`.
- Import-script guard; secrets script `scripts/set-vendor-sync-secrets.ps1`.
- Offline checks: `node scripts/verify-vendor-sync.mts`, 60+ checks including the real migration in PGlite.
- Go-live order: apply migration → deploy function → set sandbox secrets → Test connection → set production secrets → switch to Production → Dry run → review → Auto-apply + schedule on.
- Guard implementation note: the guards are database triggers rather than edits to the D-Tools sync code, so every writer is covered.

**Decisions (2026-12-02):**
- When cost changes, sell price follows it, keeping each product's own price/cost ratio.
- Changes within ±40% apply automatically; bigger ones are held for approval.
- Promo pricing is captured as `promo_cost` (second call per batch).
- US only.
- Discontinued / Not authorized are flagged only; `product_catalog.discontinued` is never set.
- Once live, the schedule is daily at 2:00 AM ET.
- Sandbox runs never write the catalog or the SKU map, and stop after a 500-product sample.

## 1. Goal

Keep catalog pricing current by pulling it straight from distributor partner APIs, starting with TD SYNNEX.

- v1 job: every product in the catalog that has a **Synnex** price (preferred *or* alternate vendor) gets that price refreshed on a schedule.
- Admin-only to start. It lives as a new **Vendor Connections** tab on the Products page. The schedule is set under **Settings → Vendor Connections**.
- Built so more vendors (Almo, ADI, Midwich, …) plug in later as new connectors without new tables or pages.

## 2. What the data looks like today (checked against production, read-only)

| Fact | Value |
|---|---|
| `product_catalog` rows | 111,161 |
| Products with a Synnex row in `product_vendor_pricing` | **48,534** (47,682 with Synnex as preferred vendor) |
| Synnex `price_date` range | 2026-11-24 → 2026-11-30 (from the D-Tools catalog-update export) |
| Synnex `vendor_sku` format | D-Tools style, e.g. `AXI-BN-CKM-S-T-AX` — **not** the TD SYNNEX numeric SKU |
| Synnex `vendor_part_number` | the manufacturer part number (= `model_number` in the samples) |
| `product_catalog.unit_price` | the export's sell price, about `cost / 0.70`; `margin` is null |
| `pg_cron` | enabled. `pg_net` is not enabled yet |

The SKU finding matters: we don't have TD SYNNEX SKUs yet, so the first run has to find each product by manufacturer part number and save the SKU it finds (see §5).

## 3. TD SYNNEX API — what we'll use

From the OpenAPI file Seth supplied (`TD SYNNEX Partner API 1.0`):

- **Auth:** `POST https://sso.us.tdsynnex.com/oauth2/v1/token`, client-credentials grant. The token lasts 2 hours. We cache it for the length of a run.
- **Prices:** `POST /api/v1/webservice/json/GetPriceAvailability`. It takes up to **100 items** per call, by `synnexSKU` or `mfgPN`, and matches lines back by `lineNumber`. With OAuth the customer account comes from the token.
  - `version: "2.8"` also returns `msrp`, `weight` and `parcelShippable`.
  - `priceType` **defaults to PROMOTION when omitted**, so we always send it explicitly (see open question Q3).
  - One `mfgPN` can expand to several SKUs, and duplicate `mfgPN`s in one request are de-duplicated. The response carries `mfgCode` and `synnexSKU`, which we use to tell them apart.
  - Status per line: `Active`, `Inactive`, `Discontinued`, `Not found`, `Not authorized`, … `price` is null when the SKU isn't Active.
  - Business errors come back as HTTP 200 with `errorMessage`/`errorDetail`. 429 = `API_RATE_LIMIT`.
- **Hosts:** sandbox `api-uat.us.tdsynnex.com`, production `api.us.tdsynnex.com` (CA hosts exist but aren't needed).
- **Volume:** 48.5k products ÷ 100 = about **486 calls per full refresh** (about 970 if we also pull promo pricing).

Not used in v1, but in the same API and worth doing later: `GetAvailability` (stock by warehouse), `SubmitPO` / `GetPOStatus` / `GetPOList` (orders and tracking numbers into Purchasing), `GetInvoice` / `GetInvoiceList`, and freight quotes.

## 4. Architecture

```
pg_cron (every 10 min) ──pg_net──▶ Edge Function  vendor-price-sync  (op=tick)
                                     │  is a run due? is one in progress?
                                     │  process the next chunk (~30 API calls, ~100 s budget)
                                     ├──▶ TD SYNNEX OAuth + GetPriceAvailability
                                     └──▶ RPC apply_vendor_prices(run, batch)  ──▶ product_vendor_pricing
                                                                                  product_catalog
                                                                                  vendor_price_changes
Products ▸ Vendor Connections tab ──▶ same function: op=test | run | cancel | status
Settings ▸ Vendor Connections      ──▶ vendor_connections table (RLS, admin write)
```

**Why an edge function + pg_cron and not a Fly worker:**
- It fits the pattern already in use: the browser never holds a third-party secret; edge functions call outside APIs.
- No new Fly app while the move to the company Fly account is pending.
- `pg_cron` is already on. We'd turn on `pg_net` (one click, Database → Extensions).

**Chunked, resumable runs.** A full refresh doesn't fit in one edge-function call. A run is a row with a cursor: each tick processes as many 100-item batches as fit in about 100 seconds, saves the cursor and exits. The next tick carries on. A full Synnex refresh should finish in roughly 2–3 hours of ticks. While a run is active the tick can go every 2 minutes to speed this up. A run that fails partway resumes from its cursor; nothing gets half-written within a batch, because each batch is applied in one transaction.

**Connector interface** (`supabase/functions/_shared/vendors/`). Each vendor is one module:

```ts
interface VendorConnector {
  key: 'tdsynnex' | …;
  authenticate(env): Promise<Session>;
  lookup(session, items: LookupItem[]): Promise<VendorQuote[]>;  // ≤ batchSize
  batchSize: number;            // 100 for TD SYNNEX
  minIntervalMs?: number;       // politeness / rate limit
}
```

Everything after `lookup` (matching, applying, logging, UI) is shared, so adding a vendor means one new module and a row in `vendor_connections`.

**Secrets** (Supabase function secrets, never the database or browser): `TDSYNNEX_CLIENT_ID`, `TDSYNNEX_CLIENT_SECRET` (plus `_UAT` variants for the sandbox), and `VENDOR_SYNC_CRON_SECRET` (cron → function shared secret). They're set with a clipboard-reading PowerShell script, same as before.

## 5. Matching catalog products to TD SYNNEX SKUs

1. **Mapping pass** (first run, plus any product that has no saved SKU yet). Look up by `mfgPN` = the Synnex row's `vendor_part_number`, falling back to `model_number`.
   - One Active result: match it, and remember its `mfgCode` → our `manufacturer`.
   - Several results: pick the one whose `mfgCode` maps to the product's manufacturer. If that's unknown → **Ambiguous**. It goes to the Needs Attention list, where an admin picks the SKU once.
   - `Not found` / `Not authorized`: recorded and shown, and retried on the next mapping pass (monthly).
   - Two catalog products with the same part number (different manufacturers) are never put in the same request, because TD SYNNEX de-duplicates them.
2. **Refresh runs.** Look up by the saved `synnexSKU`, which is exact and needs no guessing.

The `mfgCode` → manufacturer table learns itself from unambiguous matches, so ambiguity should shrink quickly.

## 6. What a price update writes

For each matched product in a batch, one set-based RPC (`apply_vendor_prices`) does the following:

1. **Synnex vendor row** (`product_vendor_pricing`, vendor = `Synnex`):
   - `dealer_cost` = REGULAR price; `promo_cost` = PROMOTION price when it's lower, otherwise null.
   - `msrp`, `price_date` = today, `priced_from` = `Synnex MM/DD/YYYY`.
   - `source_file` = `api:tdsynnex`.
   - `vendor_sku` is left as-is (the D-Tools SKU); the TD SYNNEX SKU lives in the mapping table.
2. **Re-rank that product's vendors.** Update `price_rank`, `is_preferred`, `delta_vs_preferred` and `delta_vs_preferred_pct`. The rule is the existing one: preferred = lowest dealer cost.
3. **Catalog summary row** (`product_catalog`):
   - If the preferred vendor is now Synnex: update `cost`, `priced_from`, `preferred_vendor`, `price_date`, `list_price`/MSRP and `unit_price` (see Q1).
   - If Synnex lost (or gained) preferred to another vendor: the catalog takes the new preferred vendor's numbers.
   - Every touched product gets `alternate_vendor_pricing` rebuilt and `pricing_updated_at` stamped.
4. **Change log** (`vendor_price_changes`): old/new dealer, promo and MSRP values, the % change, and whether the preferred vendor flipped. Only real changes are logged; unchanged prices just bump `price_date`.

**Guardrails (nothing is ever zeroed out):**
- Null price or a non-Active status: the price is left alone, and the product is flagged (Discontinued / Inactive / Not authorized).
- A change bigger than the threshold (default **±40%**) is held for admin approval, not applied.
- **Dry-run mode** per connection: everything is computed and logged, but nothing is written to the catalog. The first production run uses it.

## 7. Database (one migration, `add_vendor_connections.sql`)

| Table | Purpose |
|---|---|
| `vendor_connections` | One row per connector: `key`, `display_name`, `vendor_name` (`Synnex`, matching `product_vendor_pricing.vendor`), `environment` (sandbox/production), `enabled`, `schedule` (frequency + run time, ET), `price_type`, `apply_mode` (auto / dry-run), `change_threshold_pct`, `last_run_at`, `next_run_at`, `last_status`. |
| `vendor_sku_map` | product × connection → `vendor_sku` (synnexSKU), `mfg_pn`, `mfg_code`, `match_method` (auto/manual), `status` (matched / ambiguous / not_found / not_authorized / ignored), `candidates` jsonb (for ambiguous), `last_seen_at`, `last_status`. Unique `(connection_id, product_id)`. |
| `vendor_mfg_codes` | connection × `mfg_code` → our `manufacturer` (learned, admin-editable). |
| `vendor_sync_runs` | One row per run: `trigger` (scheduled / manual / test), `mode` (apply / dry-run / mapping), `status` (queued / running / completed / failed / canceled), `cursor`, counts (checked, changed, unchanged, held, not_found, ambiguous, errors), `api_calls`, `error`, timestamps. |
| `vendor_price_changes` | One row per real price change (or held change): run, product, old → new values, % change, `preferred_changed`, `state` (applied / held / approved / rejected / dry_run). Pruned after 180 days. |

RLS: admin-only read and write on all five. The edge function uses the service role. A `pg_cron` job, `vendor-price-sync-tick`, is scheduled in the same migration (guarded the way `add_oauth_server.sql` does it).

## 8. UI

**Products → Vendor Connections tab** (admin; added to `TABS` in `ProductsPage.tsx` with `adminOnly: true`):
- **Connection card** per vendor: TD SYNNEX logo, a Sandbox/Production badge, credentials configured ✓/✗, last run (when, result, counts), next scheduled run. Buttons: **Test connection** (token + a 5-SKU lookup), **Run now**, **Dry run**, **Pause**, **Cancel run**. Live progress bar while a run is going.
- **Run history**: table of runs → click for that run's price changes (search, sort by % change, filter increases/decreases/preferred flips). CSV export.
- **Needs attention**: Ambiguous matches (pick the right SKU from the candidates), Held big changes (approve/reject, in bulk too), Not found / Not authorized / Discontinued lists.

**Settings → Vendor Connections** (admin section in `SettingsPage.tsx`, following the existing section pattern), per connection:
- Enabled toggle, environment (Sandbox / Production).
- **Update interval:** Manual only · Every 6 h · Every 12 h · Daily · Weekly (pick a day) · Monthly (pick a date), plus a run time (ET; default 2:00 AM).
- Apply mode (auto-apply / dry run), big-change threshold %, price type.

**Catalog viewer:** the Synnex row in the vendor-pricing expansion gets a small "API · 12/02/2026" tag, so people can tell live pricing from export pricing.

## 9. Knock-on effects to handle

- **The other two price writers would overwrite API prices with older ones.** Both `scripts/import-catalog-pricing.mts` (which also *prunes* vendor rows missing from a file) and the D-Tools catalog sync (`lib/dtools/import-catalog.ts`) write cost and priced-from. Fix: newest `price_date` wins for a vendor row, and API-maintained rows (`source_file = 'api:%'`) are never pruned.
- **Auto-Review catalog check:** catalog prices will now be newer than the ICs' Priced From dates more often, so expect more "cost ≠ catalog" notes. The notes already say when the catalog price is newer. This is the intended effect, but worth knowing before the first scheduled run.
- **MCP `get_product_pricing`** reads the same tables, so it picks up live prices for free.
- **Company Supabase/Fly migration:** the `pg_cron` job, `pg_net` and the TD SYNNEX secrets have to be recreated on the new project. They'll be added to that checklist.
- **Docs:** PROJECT_DOCS.md — schema, edge-function inventory, feature inventory, environment & secrets.

## 10. Build phases

| # | Phase | Output | Needs from Seth |
|---|---|---|---|
| 0 | **Sandbox spike** | Script that gets a token and prices ~20 known products in UAT. It settles priceType/promo behaviour, multi-SKU `mfgPN` behaviour and rate limits. | TD SYNNEX UAT credentials (client id/secret), set via the clipboard script |
| 1 | **Schema** | `add_vendor_connections.sql` (tables, RLS, apply RPC, cron job guarded off) | OK to apply to production |
| 2 | **Edge function** | `vendor-price-sync` (test/run/tick/cancel/status), TD SYNNEX connector, mapping, dry-run | OK to deploy |
| 3 | **UI** | Vendor Connections tab + Settings section + catalog tag | — |
| 4 | **Guard the other writers** | newest-wins in the import script and D-Tools catalog sync | — |
| 5 | **First production run (dry run)** | Mapping pass over all 48.5k products; review match rate, ambiguous count, change distribution | Production credentials; review the dry-run report |
| 6 | **Go live** | Switch to auto-apply, turn on the schedule | Pick the interval |
| 7 | **Docs** | PROJECT_DOCS.md + changelog | — |

Each production step (migration, deploy, secret, schedule on) waits for Seth's OK.

## 11. Open questions (recommended defaults in **bold**)

1. **Sell price (`unit_price`).** When cost changes: **keep each product's current price/cost ratio (≈30% margin) and recompute the sell price**, or leave `unit_price` untouched?
2. **Apply mode.** **Auto-apply changes within ±40% and hold bigger ones for approval**, or hold everything for review?
3. **Promo pricing.** **Capture promo as `promo_cost` (a second call per batch)**, or regular price only?
4. **Credentials.** Do you have UAT (sandbox) credentials, or production only? **US only** for now?
5. **Discontinued / Not authorized from TD SYNNEX.** **Flag only**, or also set `product_catalog.discontinued`?
6. **Default interval** once live: **Daily at 2:00 AM ET** (full refresh ≈ 486–970 calls), or weekly?

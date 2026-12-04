# Vendor Price Lists (Midwich monthly file) — Implementation Plan

Branch: `feature/vendor-price-lists` (cut from `main` at `03ecd4c`, 2026-12-04)
Status: **Approved 2026-12-04 (answers in §12; §6a confirmed with all three buttons). Live 2026-12-04: migration applied, `vendor-price-sync` redeployed, first Midwich list (12/04) applied.**

**Build state (2026-12-04):**
- Migration `supabase/migrations/add_vendor_price_lists.sql` (applied 2026-12-04, including the later brand-learning and sell-price fixes).
- `vendor-price-sync` skips file connections (redeployed 2026-12-04).
- UI: `app/src/components/vendors/PriceListCard.tsx`, `BrandQueue.tsx`, shared `vendorUi.tsx` / `vendorFormat.ts`; reader `app/src/lib/priceListFile.ts`; data layer `lib/vendorConnections.ts`; Settings (`VendorConnectionsSettings.tsx`), Products tab gate.
- Offline checks: `node scripts/verify-vendor-sync.mts` (130 checks; the price-list section runs the real migration in PGlite).
- Go-live order: apply the migration → deploy `vendor-price-sync` → upload the 12/04 list → review the dry run → Apply → add brands.
- Not built: Catalog Check flagging discontinued products on a quote (§6a) — the catalog flag is set, but `dtools-review-notes` doesn't read it yet.

Builds on Vendor Connections (`vendor-connections-plan.md`, live for TD SYNNEX since 2026-12-04). TD SYNNEX prices come from an API. Midwich has no pricing API, so it sends its whole catalog as a monthly file instead. This plan adds file-based connections that use the same review pipeline, and a way to add new products to the catalog by brand.

## 1. Goal

- **Monthly refresh.** Each month, an admin (or Hope) drops Midwich's price list into **Products → Vendor Connections → Midwich**.
- **Same pipeline as TD SYNNEX.** It's compared with the catalog's current Midwich prices and goes through the same rules:
  - a dry-run preview first
  - changes within ±40% apply
  - bigger ones are held for approval
  - the sell price follows cost
  - the preferred vendor is re-ranked
  - everything goes in the change log
- **New products.** Products in the list that aren't in the catalog are shown **grouped by brand**. You pick the brands to add, rather than adding all ~21k rows or approving them one SKU at a time.
- **Built for more vendors.** Another file-based vendor, or a later automatic email intake, plugs into the same upload step.

## 2. What Midwich sends (first file checked 2026-12-04)

- **Delivery:** emailed monthly from an automated sender (`webmaster@starin.biz`; Starin is Midwich US), "Instrata Tech Pricing MM/DD/YYYY", with Seth and Hope as recipients.
- **Format:** an Excel workbook, not a CSV (`customer_36598_products.xlsx`, 2.9 MB, one sheet "Instrata Tech Pricing"). About 21k rows, by Seth's count.
- **Columns:**
  - **Identity:** Brand, Item Code/SKU, Model, Name, Vendor Part.
  - **Categories:** Product Category, Main Category.
  - **Descriptions:** Description, Short Description.
  - **Prices and stock:** List Price, MAP, Dealer, Qty Avail.
  - **Case and unit dimensions and weight.**
  - **Other:** UPC, EAN, Image Location, Country of Origin, Can Ship Parcel?, Date Added, **Date Discontinued**.
- **The catalog today:** 14,772 products carry a Midwich price, all with a `vendor_sku`, and Midwich is preferred on 7,325. All are dated 11/30/2026, from the per-brand `Customer_Pricing_36598_*.xlsx` files.
- **Matching:** the stored `vendor_sku` uses the same format as the file's **Item Code/SKU** (`CMHMA/MHMA10`, `CMDP/HM6`), so existing products match exactly by SKU. No part-number guessing like TD SYNNEX needed.
- **Brand names differ from ours.** For example, the file's "Kramer" is two catalog manufacturers, "KRAMER" (1,258) and "Kramer Electronics" (808). Canon and Dynacord aren't in the catalog at all. Brands need a map (§6).
- **Still to measure** once the build starts, from the full file:
  - the exact row count
  - per brand: how many SKUs are new vs already in the catalog
  - how many catalog Midwich products are missing from the list

## 3. Recommendation on adding products

**Add by brand, by choice, not automatically.** Pulling all ~21k rows in every month would fill search, Catalog Check and BOM matching with products we never sell. Midwich lists a lot of camera, case and consumer gear. Brand is the right unit to choose by:

- A **"New in this price list"** tab lists one row per brand: how many SKUs are new, how many we already have, and which catalog manufacturer the brand maps to. Each row has **Preview** and **Add N products**.
- **Preview** shows that brand's new items. You can filter by Main Category (e.g. leave out cases) and untick individual items, but you don't have to.
- **Keep this brand up to date** (a per-brand option, off by default): once a brand is picked, later uploads add its new SKUs automatically, so you only choose once.
- **One row per brand, always.** The tab shows the latest list's candidates, not a pile of requests: a brand you skip appears once next month, with the new list's items; a brand that drops out of the list disappears. Picking or skipping never creates a second row for the same brand.
- Discontinued items are never added.

The same brand-picking screen is meant to work for TD SYNNEX later (§10). Only the source of the candidate list changes.

## 4. Architecture

```
Upload (browser)                     Database (SQL, admin RPCs)
────────────────                     ──────────────────────────
pick file + price date
read workbook (SheetJS, in app)
check headers, normalise rows   ──►  vendor_price_lists        (one row per upload)
save original to Storage             vendor_price_list_rows    (staged rows)
                                ──►  vendor_process_price_list(list, mode, batch)
progress bar, resumable                ├─ match rows → products (§5)
                                       ├─ vendor_apply_prices(run, rows)   ← same as TD SYNNEX
                                       └─ flags: discontinued, missing from list
review tabs (same as TD SYNNEX)      vendor_sync_runs / vendor_price_changes / vendor_sku_map
"Apply this price list"         ──►  same staged rows, mode = apply (no re-upload)
"New in this price list" by brand──► vendor_add_products(list, brand, manufacturer, sku[])
```

- **Connections get a `kind`.** `vendor_connections.kind` is `api` (TD SYNNEX) or `file` (Midwich).
  - File connections have no schedule. Instead, `expected_every_days` (31) drives an **overdue badge**, e.g. "Last price list 12/04, next expected by 01/04".
  - Seed row: `midwich` / vendor `Midwich` / file / dry run.
- **No edge function needed.** Matching by SKU is a set-based SQL join, so the browser calls an admin RPC in batches of about 2,000 rows. 21k rows should take well under a minute. The upload is resumable: if the tab closes, **Continue** picks up from the cursor.
- **Two-step apply.** Every upload runs first as a **dry run** against the staged rows. **Apply this price list** then runs the same staged rows for real, so there's no second upload and no chance of applying a different file than the one reviewed.
- **The original file is kept** in a private Storage bucket, `vendor-price-lists/midwich/YYYY-MM-DD.xlsx`, for audit.
- **Header check.** If Midwich renames or drops a column, the upload stops with a clear message. It never guesses columns.

## 5. Matching rows to catalog products

Each staged row is matched in this order:

1. **By Midwich SKU:** the row's Item Code/SKU equals an existing Midwich row's `vendor_sku`. This should cover nearly all 14,772.
2. **By brand + part number:** the brand maps to a catalog manufacturer (§6), and Model or Vendor Part equals the product's `model_number` / `part_number` (case and punctuation ignored, exactly one match). This finds products we have that aren't priced from Midwich yet.
   - **Recommended:** add Midwich as a vendor on the product (logged; it may change the preferred vendor). They're listed in their own **"Newly linked"** filter for review.
3. **Otherwise it's new**, and goes to the "New in this price list" tab, grouped by brand.

A SKU that matches two products (a brand split across "KRAMER" and "Kramer Electronics", say) is never picked automatically. It goes to **Needs a match**, like TD SYNNEX's Needs a SKU.

## 6. What an upload writes

These go through the existing `vendor_apply_prices` / `vendor_write_change`, extended to take `map_price` and the file's price date. That keeps the same guards, threshold, change log and sell-price rule.

| File column | Written to |
|---|---|
| Dealer | `product_vendor_pricing.dealer_cost` (Midwich row) |
| List Price | `msrp` (and `product_catalog.list_price` when Midwich is preferred, as today) |
| MAP | `map_price` (0 → empty) |
| Item Code/SKU | `vendor_sku` |
| Model / Vendor Part | `vendor_part_number` |
| Qty Avail | `vendor_sku_map.last_qty` (shown, not used for pricing) |
| Date Discontinued | flag **Discontinued** (flag only, like TD SYNNEX) |
| — | `price_date` = the price date chosen at upload (default today); `priced_from` "Midwich MM/DD/YYYY"; `source_file` `file:midwich/<name>` |

Two flags, neither of which changes prices:
- **Missing from this list:** the product has a Midwich price but isn't in the file (likely discontinued or dropped). Its price is left alone and it gets a "Not in latest Midwich list" badge.
- **Discontinued:** the file has a Date Discontinued.

### 6a. Acting on flagged products (TD SYNNEX and Midwich)

Today the TD SYNNEX **Not authorized / Discontinued** list can only ignore a product or check it again. It can't change the catalog. Every flagged row, for TD SYNNEX and Midwich alike, gets catalog actions. They work per row and in bulk (select, then act), are **admin only**, and are logged with Undo. The flags covered are Not authorized, Discontinued, Inactive, and Midwich's "Missing from this list".

| Action | What it does | Vendor runs |
|---|---|---|
| **Mark as discontinued** | `product_catalog.discontinued = true`, with who and when. The product stays in the catalog and search with a Discontinued badge, and Catalog Check flags it on a quote. | Skipped by every vendor run |
| **Remove from catalog** | **Soft removal:** the product is hidden from search, Catalog Check, BOM matching and vendor runs, but kept with its price history. A **Removed** list offers **Restore**. | Skipped by every vendor run |
| **Remove this vendor's price** *(proposed third button)* | Deletes only that vendor's price row. The product stays, priced by its other vendors. It suits Not authorized at TD SYNNEX when Midwich or Almo still sell it. | That vendor skips it |

**Why soft removal, not a delete:**
- **History.** A real delete takes the product's vendor rows and change history with it (cascade).
- **It would come back.** The D-Tools catalog sync and the catalog imports upsert by manufacturer + model, so they'd recreate a deleted product on the next run.
  - Removal therefore leaves a marker that those imports respect.
  - The same guard keeps **Discontinued** from being reset to false by a later D-Tools sync. Today the sync writes D-Tools' own Discontinued value, default false.
- **Projects aren't affected either way.** No project, BOM or submittal table references catalog products directly; only the vendor tables do.

**Brand map** (new table `vendor_brand_map`): vendor brand → catalog manufacturer.
- It's filled in automatically from step 1 matches: if Kramer SKUs land on "KRAMER" products, that's the suggestion.
- You can also set it in the brand row's dropdown, including "New manufacturer: Canon".
- It also stores the per-brand **Keep this brand up to date** option.

## 7. Adding products (by brand)

**Add N products** creates, for each selected SKU:
- **A `product_catalog` row:**
  - **Manufacturer:** the mapped manufacturer.
  - **Model and part number:** `model_number` = Model, `part_number` = Vendor Part.
  - **Descriptions:** `short_description` / `description` = Short Description (else Name); `long_description` = Description.
  - **Categories:** `category` = Main Category, `subcategory` = Product Category.
  - **Prices:** `list_price`, `map_price`.
  - **Physical:** unit dimensions and weight.
  - **Status:** `catalog_status` = 'New', meaning not in D-Tools yet. 85,121 products already carry 'New', so added products are tracked through `vendor_product_adds`, not this field.
- **A Midwich `product_vendor_pricing` row.** Then `vendor_refresh_product` sets the cost, preferred vendor (Midwich) and Priced From.
- **A sell price:** cost × that manufacturer's median price/cost ratio in our catalog. If the manufacturer is new to us, cost ÷ 0.70 (30% margin; the catalog-wide median ratio is 1.4286). It's never below MAP when MAP is set.
- **A log row** (`vendor_product_adds`: list, brand, product, added by, when). That gives an **Undo add**, which removes the products added by that action unless they've since been used on a project.

**Rules for adding:**
- Existing products are never duplicated. The catalog's unique (`manufacturer`, `model_number`) is checked first.
- Discontinued items and rows with no Dealer price are skipped.

## 8. Access

Vendor Connections is admin-only, and **Hope is a member**, not an admin. Two options:

**Decided (Seth, 2026-12-04):** a Settings allow-list, `vendor_price_list_users`, like `dtools_price_push_users`.
- **Listed people can:** upload price lists, run the dry run, and **Apply**.
- **Admin only:**
  - approving or rejecting held changes
  - choosing which brands go into the catalog (Add, Keep up to date, brand map)
  - matching SKUs (Needs a match / Needs a SKU)
  - the catalog actions in §6a (discontinue, remove, remove a vendor's price)

The function checks this server-side; the page only hides the controls.

## 9. D-Tools and other knock-on effects

- **New products only exist in Project Tools** until they're in D-Tools. Catalog Check, BOM matching and catalog search will see them; D-Tools estimates won't.
  - **Recommended later phase:** an **Export new products for D-Tools** button that writes a D-Tools catalog import file for `catalog_status = 'New'` products.
- **The D-Tools catalog sync** won't overwrite Midwich prices from the file with older data. This uses the same `price_date` guard as TD SYNNEX, extended from `api:%` to `file:%` sources.
- **TD SYNNEX and Midwich on the same product:** both vendors keep their own rows, and the preferred vendor is the lower dealer cost, as now. A monthly Midwich price can be up to a month old next to a daily TD SYNNEX price. The vendor ranking shows each vendor's price date.

## 10. Later

- **Email intake.** A small intake step takes the attachment from the monthly email, creates the price list as a dry run, and notifies you (My Day / email) that "Midwich price list 01/04 is ready to review". Two routes, both needing IT:
  - a **Power Automate** flow ("new email from `webmaster@starin.biz` with attachment" → HTTP POST to an intake function with a shared secret; the HTTP connector is premium)
  - a **Microsoft Graph** app registration that reads a mailbox (needs admin consent)
  - Best done with the company-accounts migration. Asking Midwich to send to a shared address (e.g. pricing@) would also help.
- **TD SYNNEX "search and add by manufacturer".** `GetPriceAvailability` only prices part numbers we give it; it can't list a manufacturer's products. Adding from TD SYNNEX needs their product catalog feed (the reseller price/catalog file or a catalog API). It's worth asking the rep. The brand-picking screen in §3/§7 is built to take candidates from any source.

## 11. Build phases

| # | Phase | What | Check |
|---|---|---|---|
| 1 | **Schema** | One migration, `add_vendor_price_lists.sql`: `kind` + `expected_every_days` on connections, `vendor_price_lists`, `vendor_price_list_rows`, `vendor_brand_map`, `vendor_product_adds`, Storage bucket, RPCs, Midwich seed, guard extended to `file:%`, `map_price` in apply | PGlite checks in `verify-vendor-sync.mts` |
| 2 | **Upload + dry run** | Midwich card, upload dialog (file, price date, header check), staged rows, batch processing with progress and resume, run history and change review (reused) | Real 12/04 file as a dry run on production; review the numbers |
| 3 | **Apply** | Apply this price list; held changes; Missing from list / Discontinued flags | Apply the 12/04 list |
| 4 | **New in this price list** | Brand table, brand map, preview, Add N, Keep up to date, Undo add | Add one small brand, check catalog and pricing |
| 5 | **Access** | `vendor_price_list_users` allow-list, with admin-only actions enforced in the RPCs | Hope uploads next month's list |
| 5a | **Catalog actions** | §6a for TD SYNNEX and Midwich flags: discontinue, soft remove + Removed list / Restore, remove vendor price, bulk select, Undo; vendor work lists skip them; D-Tools sync / import guard | Act on a few TD SYNNEX Not authorized rows, check the next run skips them |
| 6 | **Docs** | PROJECT_DOCS (schema, feature inventory), changelog | — |
| Later | D-Tools export; email intake; TD SYNNEX add-by-manufacturer | | |

## 12. Decisions (Seth, 2026-12-04)

1. **Newly linked products:** Midwich is added as a vendor automatically, and the products are listed under "Newly linked" for review.
2. **Flagged products** (TD SYNNEX Not authorized / Discontinued / Inactive, Midwich missing from the list): each gets **Mark as discontinued** and **Remove from catalog**, and either one stops vendor calls for it. Details and the proposed third button are in §6a, **pending Seth's confirmation**.
3. **Sell price for added products:** the manufacturer's median ratio, else a 30% margin, never below MAP.
4. **Keep this brand up to date:** offered per brand. Skipped brands stay in the queue and update with each new list, with exactly one row per brand. Brands that drop out of the list disappear.
5. **Hope's access:** the allow-list. Brand decisions, SKU matching, approvals and catalog removal stay admin-only (§8).
6. **Uploads:** dry run first, then Apply, with the same ±40% hold.
7. **D-Tools export of new products:** a later phase, to be discussed after this build.

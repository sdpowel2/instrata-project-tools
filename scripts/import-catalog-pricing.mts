// Catalog + vendor pricing import.
//
// Loads the two D-Tools catalog-update exports into Supabase:
//   Pricing/DTools-Catalog-Update_Catalog_v1.csv         → product_catalog
//   Pricing/DTools-Catalog-Update_Vendor-Pricing_v1.csv  → product_vendor_pricing
//
// Needs supabase/migrations/add_catalog_vendor_pricing.sql applied first.
//
// Usage (PowerShell, from the repo root):
//   $env:SUPABASE_SERVICE_ROLE_KEY = Get-Clipboard
//   node scripts/import-catalog-pricing.mts --dry-run     # parse + validate + match, no writes
//   node scripts/import-catalog-pricing.mts               # write
//
// Flags:
//   --dry-run              No writes. Reads the live catalog only if a key is set.
//   --no-prune             Keep vendor rows that are not in this import (default: delete them).
//   --catalog <path>       Override the catalog CSV path.
//   --vendors <path>       Override the vendor-pricing CSV path.
//
// Behaviour:
//   • Products match existing rows on manufacturer + model, case-insensitively,
//     so "SHURE"/"Shure" updates the existing row instead of adding a duplicate.
//   • Pricing columns are always overwritten from the export. Descriptive columns
//     (descriptions, URL, labor, phase, category…) keep the existing value when
//     the export cell is blank, so D-Tools detail on existing products survives.
//   • Products already in the catalog but absent from the export are left alone
//     and listed in the report.
//   • Every vendor row for every product is upserted on (product_id, vendor).
//     Vendor rows from earlier imports that this file no longer has are pruned.
//   • Vendor Connections (add_vendor_connections.sql): rows kept current by a
//     partner API (source_file 'api:…') are never pruned, and the database keeps
//     their price unless this export's price date is newer. Afterwards the
//     vendor ranking and catalog summary of those products are rebuilt with
//     vendor_refresh_products(), so the newest price from any source wins.

import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// ─── Args / config ────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const DRY_RUN = flag('--dry-run');
const PRUNE = !flag('--no-prune');
const CATALOG_CSV = opt('--catalog', 'Pricing/DTools-Catalog-Update_Catalog_v1.csv');
const VENDOR_CSV = opt('--vendors', 'Pricing/DTools-Catalog-Update_Vendor-Pricing_v1.csv');
const REPORT_PATH = 'Pricing/import-report.txt';
const BATCH = 1000;

function supabaseUrl(): string {
  if (process.env.SUPABASE_URL) return process.env.SUPABASE_URL.replace(/\/$/, '');
  try {
    const env = readFileSync('app/.env', 'utf8');
    const m = env.match(/^VITE_SUPABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
    if (m) return m[1].trim().replace(/\/$/, '');
  } catch { /* fall through */ }
  throw new Error('Set SUPABASE_URL (or run from the repo root so app/.env can be read).');
}

// Trim: Get-Clipboard can carry a trailing newline or spaces.
const KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
// Legacy service_role keys are JWTs ("eyJ…") and go in both headers. The newer
// secret keys ("sb_secret_…") are not JWTs: send them as `apikey` only and the
// gateway authorizes the request as service_role.
const KEY_IS_JWT = KEY.startsWith('eyJ');
if (KEY && !KEY_IS_JWT && !KEY.startsWith('sb_secret_')) {
  console.error(
    `SUPABASE_SERVICE_ROLE_KEY starts with "${KEY.slice(0, 12)}…", which is not a service-role or secret key. ` +
    'Copy the service_role key (Legacy API keys tab) or a Secret key (sb_secret_…), not the anon/publishable key.',
  );
  process.exit(1);
}
if (!DRY_RUN && !KEY) {
  console.error('SUPABASE_SERVICE_ROLE_KEY is not set. Copy the service-role key, then:\n  $env:SUPABASE_SERVICE_ROLE_KEY = Get-Clipboard');
  process.exit(1);
}

// ─── CSV (RFC 4180: quoted fields may contain commas, quotes and newlines) ───

function parseCsv(text: string): Record<string, string>[] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }

  const [header, ...body] = rows;
  const keys = header.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

// ─── Value helpers ────────────────────────────────────────────────────────────

const s = (v: string | undefined) => (v ?? '').trim();
const sOrNull = (v: string | undefined) => s(v) || null;
function num(v: string | undefined): number | null {
  const t = s(v).replace(/[$,]/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
function int(v: string | undefined): number | null {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}
// MM/DD/YYYY → YYYY-MM-DD
function date(v: string | undefined): string | null {
  const m = s(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}
const keyOf = (mfr: string, model: string) => `${mfr.trim().toLowerCase()}\u0000${model.trim().toLowerCase()}`;

// ─── PostgREST ────────────────────────────────────────────────────────────────

const BASE = supabaseUrl();

async function rest(method: string, path: string, body?: unknown, prefer?: string): Promise<unknown> {
  const headers: Record<string, string> = {
    apikey: KEY,
    'Content-Type': 'application/json',
  };
  if (KEY_IS_JWT) headers.Authorization = `Bearer ${KEY}`;
  if (prefer) headers.Prefer = prefer;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}/rest/v1/${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      if (attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    if (res.ok) {
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
    const detail = await res.text();
    if (res.status === 401) {
      throw new Error(
        `401 from ${new URL(BASE).host}: the key was rejected. Check it is the service_role / secret key ` +
        `for THIS project (Settings → API Keys on the project whose URL is ${BASE}). Detail: ${detail}`,
      );
    }
    if (res.status >= 500 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    throw new Error(`${method} ${path.split('?')[0]} → ${res.status}: ${detail}`);
  }
}

// ─── 1. Parse ─────────────────────────────────────────────────────────────────

console.log(`Reading ${CATALOG_CSV}`);
const catRows = parseCsv(readFileSync(CATALOG_CSV, 'utf8'));
console.log(`Reading ${VENDOR_CSV}`);
const venRows = parseCsv(readFileSync(VENDOR_CSV, 'utf8'));
console.log(`Parsed ${catRows.length.toLocaleString()} products, ${venRows.length.toLocaleString()} vendor price rows`);

// Excel prefixes numeric-looking text with an apostrophe to keep it as text
// ('01073, '757120010739). Strip it from identifier columns so "'01073" matches
// the existing "01073" row and part numbers read cleanly. Descriptions are left alone.
const ID_COLUMNS = ['Model', 'Part Number', 'Vendor Part Number', 'Vendor SKU'];
let apostrophesStripped = 0;
for (const r of [...catRows, ...venRows]) {
  for (const col of ID_COLUMNS) {
    const v = r[col];
    if (v !== undefined && v.trimStart().startsWith("'")) {
      r[col] = v.trimStart().slice(1);
      apostrophesStripped++;
    }
  }
}
if (apostrophesStripped) console.log(`Stripped a leading Excel apostrophe from ${apostrophesStripped.toLocaleString()} model/part/SKU values`);

// ─── 2. Validate ──────────────────────────────────────────────────────────────

const problems: string[] = [];
const catByKey = new Map<string, Record<string, string>>();
for (const [i, r] of catRows.entries()) {
  if (!s(r['Manufacturer']) || !s(r['Model'])) { problems.push(`Catalog row ${i + 2}: missing Manufacturer/Model`); continue; }
  const k = keyOf(r['Manufacturer'], r['Model']);
  if (catByKey.has(k)) problems.push(`Catalog row ${i + 2}: duplicate ${r['Manufacturer']} ${r['Model']}`);
  catByKey.set(k, r);
}

const vendorsByKey = new Map<string, Record<string, string>[]>();
for (const [i, r] of venRows.entries()) {
  const k = keyOf(r['Manufacturer'], r['Model']);
  if (!catByKey.has(k)) { problems.push(`Vendor row ${i + 2}: ${r['Manufacturer']} ${r['Model']} not in catalog file`); continue; }
  if (!s(r['Vendor'])) { problems.push(`Vendor row ${i + 2}: missing Vendor`); continue; }
  const list = vendorsByKey.get(k) ?? [];
  if (list.some((x) => s(x['Vendor']).toLowerCase() === s(r['Vendor']).toLowerCase())) {
    problems.push(`Vendor row ${i + 2}: duplicate vendor ${r['Vendor']} for ${r['Manufacturer']} ${r['Model']}`);
    continue;
  }
  list.push(r);
  vendorsByKey.set(k, list);
}

let noVendor = 0, noPreferred = 0, multiPreferred = 0, promoCount = 0, promoBeatsPreferred = 0;
for (const [k, cat] of catByKey) {
  const list = vendorsByKey.get(k) ?? [];
  if (!list.length) { noVendor++; continue; }
  const prefs = list.filter((v) => s(v['Preferred']).toUpperCase() === 'Y');
  if (prefs.length === 0) noPreferred++;
  if (prefs.length > 1) multiPreferred++;
  const prefCost = num(prefs[0]?.['Dealer Cost']) ?? num(cat['Unit Cost']);
  for (const v of list) {
    const promo = num(v['Promo Cost']);
    if (promo !== null) {
      promoCount++;
      if (s(v['Preferred']).toUpperCase() !== 'Y' && prefCost !== null && promo < prefCost) promoBeatsPreferred++;
    }
  }
}
console.log(
  `Validation: ${problems.length} problems · ${noVendor} products with no vendor rows · ` +
  `${noPreferred} with no preferred vendor · ${multiPreferred} with >1 preferred · ` +
  `${promoCount} promo prices (${promoBeatsPreferred} where an alternate's promo beats the preferred dealer cost)`,
);
for (const p of problems.slice(0, 20)) console.log('  ' + p);
if (problems.length > 20) console.log(`  … ${problems.length - 20} more`);

// ─── 3. Read the live catalog (to match existing rows) ───────────────────────

type Existing = {
  id: string; manufacturer: string; model_number: string; description: string | null;
  category: string | null; subcategory: string | null; phase: string | null; part_number: string | null;
  system_name: string | null; product_url: string | null; short_description: string | null;
  long_description: string | null; labor_types: string | null; unit_labor_hours: number | null;
  unit_of_measure: string | null;
};
const existingByKey = new Map<string, Existing>();
const existingDupes: string[] = [];

if (KEY) {
  const cols = 'id,manufacturer,model_number,description,category,subcategory,phase,part_number,system_name,' +
    'product_url,short_description,long_description,labor_types,unit_labor_hours,unit_of_measure';
  for (let from = 0; ; from += BATCH) {
    const page = (await rest('GET', `product_catalog?select=${cols}&order=id&offset=${from}&limit=${BATCH}`)) as Existing[];
    for (const e of page) {
      const k = keyOf(e.manufacturer, e.model_number);
      if (existingByKey.has(k)) existingDupes.push(`${e.manufacturer} ${e.model_number}`);
      else existingByKey.set(k, e);
    }
    process.stdout.write(`\rRead ${(from + page.length).toLocaleString()} existing catalog rows`);
    if (page.length < BATCH) break;
  }
  process.stdout.write('\n');
} else {
  console.log('No SUPABASE_SERVICE_ROLE_KEY — skipping the live-catalog match (dry run only).');
}

// Manufacturer names the live catalog uses that the export's Aliases column
// doesn't list. Keyed by the export's manufacturer name (lower-case).
const EXTRA_ALIASES: Record<string, string[]> = {
  'crestron electronics': ['Crestron'],
  'jbl': ['JBL Commercial'],
};

// Resolve each export row to an existing catalog row (export key → existing row).
// Pass 1: exact manufacturer + model. Pass 2: the export's Aliases (plus
// EXTRA_ALIASES) + model, so "Kramer Electronics VS-44" finds an existing
// "KRAMER VS-44" instead of creating a duplicate. An existing row is claimed once.
const matchByKey = new Map<string, Existing>();
const claimed = new Set<string>();
for (const k of catByKey.keys()) {
  const e = existingByKey.get(k);
  if (e) { matchByKey.set(k, e); claimed.add(e.id); }
}
const aliasMatches = new Map<string, number>(); // "DB name → export name" → count
for (const [k, r] of catByKey) {
  if (matchByKey.has(k)) continue;
  const names = [
    ...s(r['Aliases']).split(';'),
    ...(EXTRA_ALIASES[s(r['Manufacturer']).toLowerCase()] ?? []),
  ].map((n) => n.trim()).filter(Boolean);
  for (const name of names) {
    const e = existingByKey.get(keyOf(name, r['Model']));
    if (e && !claimed.has(e.id)) {
      matchByKey.set(k, e);
      claimed.add(e.id);
      const label = `${e.manufacturer} → ${s(r['Manufacturer'])}`;
      aliasMatches.set(label, (aliasMatches.get(label) ?? 0) + 1);
      break;
    }
  }
}

const matched = matchByKey.size;
const aliasMatched = [...aliasMatches.values()].reduce((a, b) => a + b, 0);
const notInExport = [...existingByKey.values()].filter((e) => !claimed.has(e.id)).map((e) => `${e.manufacturer}\t${e.model_number}`);
console.log(
  `Match: ${matched.toLocaleString()} existing products updated (${aliasMatched.toLocaleString()} via manufacturer alias) · ` +
  `${(catByKey.size - matched).toLocaleString()} new · ` +
  `${notInExport.length.toLocaleString()} catalog products not in the export (left as-is) · ` +
  `${existingDupes.length} case-duplicate rows already in the catalog`,
);
for (const [label, n] of [...aliasMatches.entries()].sort((a, b) => b[1] - a[1])) console.log(`  alias ${label}: ${n}`);

// ─── 4. Build catalog records ────────────────────────────────────────────────

const today = new Date().toISOString().slice(0, 10);
const nowIso = new Date().toISOString();

function catalogRecord(k: string, r: Record<string, string>) {
  const e = matchByKey.get(k);
  const vendors = vendorsByKey.get(k) ?? [];
  const pref = vendors.find((v) => s(v['Preferred']).toUpperCase() === 'Y') ?? vendors[0];
  const short = s(r['Short Description']);
  const long = s(r['Long Description']);
  const csvCategory = s(r['Category']);
  // Keep a real existing category over the export's placeholder.
  const category = (csvCategory && csvCategory !== 'Unassigned') ? csvCategory : (e?.category || csvCategory || '');

  return {
    // Identity — existing spelling wins so the upsert hits the existing row
    manufacturer:             e?.manufacturer ?? s(r['Manufacturer']),
    model_number:             e?.model_number ?? s(r['Model']),

    // Descriptive — export value, else keep existing
    category,
    subcategory:              sOrNull(r['Subcategory']) ?? e?.subcategory ?? null,
    phase:                    sOrNull(r['Phase']) ?? e?.phase ?? null,
    part_number:              sOrNull(r['Part Number']) ?? e?.part_number ?? null,
    system_name:              sOrNull(r['System']) ?? e?.system_name ?? null,
    product_url:              sOrNull(r['URL']) ?? e?.product_url ?? null,
    description:              short || long || e?.description || '',
    short_description:        short || e?.short_description || null,
    long_description:         long || e?.long_description || null,
    labor_types:              sOrNull(r['Labor Types']) ?? e?.labor_types ?? null,
    unit_labor_hours:         num(r['Unit Labor Hours']) ?? e?.unit_labor_hours ?? null,

    // Pricing — always from the export
    list_price:               num(r['MSRP']),
    cost:                     num(r['Unit Cost']),
    unit_price:               num(r['Unit Price']),
    map_price:                num(pref?.['MAP']),
    unit_of_measure:          s(pref?.['UOM']) || e?.unit_of_measure || '',
    preferred_vendor:         sOrNull(r['Preferred Vendor']),
    alternate_vendors:        sOrNull(r['Alternate Vendors']),
    alternate_vendor_pricing: sOrNull(r['Alternate Vendor Pricing']),
    priced_from:              sOrNull(r['Priced From']),
    price_date:               date(pref?.['Price Date']),
    aliases:                  sOrNull(r['Aliases']),
    catalog_status:           sOrNull(r['Catalog Status']),
    vendor_count:             vendors.length,
    pricing_updated_at:       nowIso,
    last_updated:             today,
  };
}

// Records are written under the existing spelling when matched by alias, so map
// the written key back to the export key (used to attach vendor rows). Two
// export rows must never land on the same written key in one upsert.
const exportKeyByWrittenKey = new Map<string, string>();
const catalogRecords: { k: string; rec: ReturnType<typeof catalogRecord> }[] = [];
for (const [k, r] of catByKey) {
  const rec = catalogRecord(k, r);
  const wk = keyOf(rec.manufacturer, rec.model_number);
  if (exportKeyByWrittenKey.has(wk)) {
    problems.push(`${r['Manufacturer']} ${r['Model']}: resolves to the same catalog row as another export row; skipped`);
    continue;
  }
  exportKeyByWrittenKey.set(wk, k);
  catalogRecords.push({ k, rec });
}

// ─── 5. Write ─────────────────────────────────────────────────────────────────

const report: string[] = [
  `Catalog + vendor pricing import — ${nowIso}${DRY_RUN ? ' (DRY RUN)' : ''}`,
  `Catalog file: ${CATALOG_CSV} (${catRows.length} rows)`,
  `Vendor file:  ${VENDOR_CSV} (${venRows.length} rows)`,
  `Existing products matched: ${matched} (${aliasMatched} via manufacturer alias; existing spelling kept)`,
  ...[...aliasMatches.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]) => `  ${label}: ${n}`),
  `New products: ${catByKey.size - matched}`,
  `Validation problems: ${problems.length}`,
  ...problems.map((p) => '  ' + p),
  `Case-duplicate rows already in the catalog (${existingDupes.length}):`,
  ...existingDupes.map((d) => '  ' + d),
];

if (DRY_RUN) {
  report.push(`Catalog products not in the export (${notInExport.length}):`, ...notInExport.map((d) => '  ' + d));
  writeFileSync(REPORT_PATH, report.join('\n') + '\n');
  console.log(`Dry run — nothing written. Report: ${REPORT_PATH}`);
  process.exit(0);
}

// 5a. product_catalog — upsert, returning ids for the vendor rows
const idByKey = new Map<string, string>();
for (let i = 0; i < catalogRecords.length; i += BATCH) {
  const slice = catalogRecords.slice(i, i + BATCH);
  const returned = (await rest(
    'POST',
    'product_catalog?on_conflict=manufacturer,model_number&select=id,manufacturer,model_number',
    slice.map((x) => x.rec),
    'resolution=merge-duplicates,return=representation',
  )) as { id: string; manufacturer: string; model_number: string }[];
  for (const row of returned) {
    const k = exportKeyByWrittenKey.get(keyOf(row.manufacturer, row.model_number));
    if (k) idByKey.set(k, row.id);
  }
  process.stdout.write(`\rproduct_catalog: ${Math.min(i + BATCH, catalogRecords.length).toLocaleString()} / ${catalogRecords.length.toLocaleString()}`);
}
process.stdout.write('\n');

// 5b. product_vendor_pricing — upsert every vendor row
const batchId = randomUUID();
const vendorRecords: Record<string, unknown>[] = [];
let unmapped = 0;
for (const [k, list] of vendorsByKey) {
  const productId = idByKey.get(k);
  if (!productId) { unmapped += list.length; continue; }
  for (const v of list) {
    vendorRecords.push({
      product_id:             productId,
      vendor:                 s(v['Vendor']),
      vendor_type:            sOrNull(v['Vendor Type']),
      vendor_part_number:     sOrNull(v['Vendor Part Number']),
      vendor_sku:             sOrNull(v['Vendor SKU']),
      dealer_cost:            num(v['Dealer Cost']),
      promo_cost:             num(v['Promo Cost']),
      msrp:                   num(v['MSRP']),
      map_price:              num(v['MAP']),
      uom:                    sOrNull(v['UOM']),
      price_date:             date(v['Price Date']),
      priced_from:            sOrNull(v['Priced From']),
      is_preferred:           s(v['Preferred']).toUpperCase() === 'Y',
      price_rank:             int(v['Price Rank']),
      delta_vs_preferred:     num(v['Delta vs Preferred']),
      delta_vs_preferred_pct: num(v['Delta vs Preferred %']),
      vendor_description:     sOrNull(v['Vendor Description']),
      source_category:        sOrNull(v['Source Category']),
      source_file:            sOrNull(v['Source File']),
      import_batch_id:        batchId,
      updated_at:             nowIso,
    });
  }
}
if (unmapped) console.log(`Warning: ${unmapped} vendor rows had no product id after the catalog upsert`);

for (let i = 0; i < vendorRecords.length; i += BATCH) {
  await rest(
    'POST',
    'product_vendor_pricing?on_conflict=product_id,vendor',
    vendorRecords.slice(i, i + BATCH),
    'resolution=merge-duplicates,return=minimal',
  );
  process.stdout.write(`\rproduct_vendor_pricing: ${Math.min(i + BATCH, vendorRecords.length).toLocaleString()} / ${vendorRecords.length.toLocaleString()}`);
}
process.stdout.write('\n');

// 5c. Prune vendor rows this import no longer has (never API-maintained rows)
if (PRUNE) {
  const pruned = (await rest(
    'DELETE',
    `product_vendor_pricing?and=(or(import_batch_id.is.null,import_batch_id.neq.${batchId}),or(source_file.is.null,source_file.not.like.api:*))&select=id`,
    undefined,
    'return=representation',
  )) as unknown[];
  console.log(`Pruned ${pruned.length} stale vendor rows`);
  report.push(`Pruned stale vendor rows: ${pruned.length}`);
}

// 5d. Re-rank + re-summarise products that have API-maintained vendor rows
// (the database kept those rows' newer prices during the upsert above).
const apiProducts = new Set<string>();
for (let from = 0; ; from += 1000) {
  const rows = (await rest('GET', `product_vendor_pricing?source_file=like.api:*&select=product_id&order=product_id&offset=${from}&limit=1000`)) as { product_id: string }[] | null;
  for (const r of rows ?? []) apiProducts.add(r.product_id);
  if (!rows || rows.length < 1000) break;
}
const imported = new Set(idByKey.values());
const toRefresh = [...apiProducts].filter((id) => imported.has(id));
for (let i = 0; i < toRefresh.length; i += 200) {
  await rest('POST', 'rpc/vendor_refresh_products', { p_ids: toRefresh.slice(i, i + 200) });
  process.stdout.write(`Refreshed API-priced products: ${Math.min(i + 200, toRefresh.length).toLocaleString()} / ${toRefresh.length.toLocaleString()}`);
}
if (toRefresh.length) process.stdout.write('
');
report.push(`API-priced products re-ranked after import: ${toRefresh.length}`);

report.push(
  `Import batch: ${batchId}`,
  `product_catalog rows upserted: ${catalogRecords.length}`,
  `product_vendor_pricing rows upserted: ${vendorRecords.length}`,
  `Vendor rows without a product id: ${unmapped}`,
  `Catalog products not in the export (${notInExport.length}):`,
  ...notInExport.map((d) => '  ' + d),
);
writeFileSync(REPORT_PATH, report.join('\n') + '\n');
console.log(`Done. Report: ${REPORT_PATH}`);

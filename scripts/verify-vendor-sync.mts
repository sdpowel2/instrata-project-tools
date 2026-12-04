// Offline verification of Vendor Connections (no network, no production DB).
//
//   node scripts/verify-vendor-sync.mts
//
// 1. Pure logic the edge function uses: TD SYNNEX request/response parsing,
//    SKU matching, part-number batching.
// 2. The real add_vendor_connections.sql migration in PGlite (in-process
//    Postgres) with minimal Supabase stubs: schedule math, price apply, vendor
//    re-ranking, sell-price recompute, held/approve, dry run, work list.
//    PGlite comes from sync-engine/node_modules (run `npm ci` there once).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '../sync-engine/node_modules/@electric-sql/pglite/dist/index.js';
import { buildRequest, isItemRejection, parsePriceAvailability } from '../supabase/functions/vendor-price-sync/connectors/tdsynnex.ts';
import {
  classifyStatus, groupByLine, planPnBatches, resolveMatch, splitWork, toLookupItems, normPn,
  isSuspectPn, lookupIsolatingRejects, mapStatusFor, SUSPECT_BATCH_SIZE, type MfgCodeIndex, type WorkItem,
} from '../supabase/functions/vendor-price-sync/matching.ts';
import { VendorApiError, type LookupItem, type VendorQuote } from '../supabase/functions/vendor-price-sync/connectors/types.ts';

let failures = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.log(`  ✖ ${name}${detail ? `\n      ${detail}` : ''}`); }
}
const sortKeys = (v: any): any => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : Array.isArray(v) ? v.map(sortKeys) : v);
const eq = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

// ── 1. TD SYNNEX parsing ────────────────────────────────────────────────────
console.log('\nTD SYNNEX request / response');
{
  const req = buildRequest([{ line: 1, sku: '439866' }, { line: 2, mfgPN: '108R00645' }], 'REGULAR');
  check('version 2.8, priceType always sent', req.version === '2.8' && req.skuList.every((s: any) => s.priceType === 'REGULAR'));
  check('sku line uses synnexSKU only', eq(req.skuList[0], { lineNumber: 1, synnexSKU: '439866', priceType: 'REGULAR' }));
  check('part line uses mfgPN only', eq(req.skuList[1], { lineNumber: 2, mfgPN: '108R00645', priceType: 'REGULAR' }));

  // Shape from the OpenAPI v2.8 example.
  const quotes = parsePriceAvailability({
    version: 2.8,
    PriceAvailabilityList: [
      { synnexSKU: 439866, mfgPN: '108R00645', mfgCode: 13439, status: 'Active', description: 'IMAGING UNIT', price: '281.86',
        priceType: 'REGULAR', totalQuantity: 240, msrp: '299.99', lineNumber: 1 },
      { synnexSKU: 5, mfgPN: 'X', status: 'Not found', price: null, lineNumber: 2 },
      { synnexSKU: 6, mfgPN: 'Y', status: 'Active', price: '', lineNumber: 3 },
    ],
    errorMessage: null, errorDetail: null,
  });
  check('sku number → string', quotes[0].sku === '439866');
  check('mfgCode number → string', quotes[0].mfgCode === '13439');
  check('price / msrp parsed', quotes[0].price === 281.86 && quotes[0].msrp === 299.99);
  check('null and empty price → null', quotes[1].price === null && quotes[2].price === null);
  let threw = false;
  try { parsePriceAvailability({ errorMessage: 'ValidateVersion', errorDetail: 'bad version' }); } catch { threw = true; }
  check('in-body errorMessage throws', threw);
}

// ── 2. Status classes ───────────────────────────────────────────────────────
console.log('\nStatus classes');
for (const [s, want] of [
  ['Active', 'active'], ["Active-'A'", 'active'], ['Not found', 'not_found'], ['Not authorized', 'not_authorized'],
  ['Not authorized to buy', 'not_authorized'], ['Discontinued', 'discontinued'], ['Inactive', 'inactive'], ['Unknown:X', 'inactive'],
] as const) check(`${s} → ${want}`, classifyStatus(s) === want);

// ── 3. Matching ─────────────────────────────────────────────────────────────
console.log('\nSKU matching');
const work = (over: Partial<WorkItem>): WorkItem => ({
  product_id: 'p1', manufacturer: 'Monoprice', model_number: '560', part_number: null, vendor_part_number: '560',
  map_status: null, vendor_sku: null, mfg_code: null, match_method: null, skip: false, ...over,
});
const q = (over: Partial<VendorQuote>): VendorQuote => ({
  line: 1, sku: '100', mfgPN: '560', mfgCode: 'M1', status: 'Active', description: null, price: 10, msrp: null, qty: 1, ...over,
});
{
  const none: MfgCodeIndex = new Map();
  let r = resolveMatch(work({}), [q({})], none);
  check('single exact unknown → matched + learn', r.kind === 'matched' && r.learn === true);

  r = resolveMatch(work({}), [q({ status: 'Not found', sku: '0' })], none);
  check('only "Not found" → not_found', r.kind === 'not_found');

  r = resolveMatch(work({}), [q({ mfgPN: '560-B' })], none);
  check('single non-exact unknown → ambiguous', r.kind === 'ambiguous');

  r = resolveMatch(work({}), [q({ sku: '1', mfgCode: 'A' }), q({ sku: '2', mfgCode: 'B' })], none);
  check('two exact unknowns (part-number collision) → ambiguous', r.kind === 'ambiguous');

  const codes: MfgCodeIndex = new Map([['B', new Set(['monoprice'])], ['A', new Set(['axis'])]]);
  r = resolveMatch(work({}), [q({ sku: '1', mfgCode: 'A' }), q({ sku: '2', mfgCode: 'B' })], codes);
  check('known code for this manufacturer wins', r.kind === 'matched' && r.quote.sku === '2' && !r.learn);

  r = resolveMatch(work({}), [q({ sku: '1', mfgCode: 'A' })], codes);
  check('code known for another manufacturer is never auto-picked', r.kind === 'ambiguous');

  r = resolveMatch(work({ manufacturer: 'MONOPRICE, Inc.' }), [q({ sku: '2', mfgCode: 'B' })], new Map([['B', new Set(['monopriceinc'])]]));
  check('manufacturer key normalises punctuation/case', r.kind === 'matched');

  r = resolveMatch(work({}), [q({ status: 'Not authorized' })], none);
  check('not-authorized single exact still matches (SKU saved, flagged)', r.kind === 'matched');
}

// ── 4. Batching ─────────────────────────────────────────────────────────────
console.log('\nBatching');
{
  const items = [
    work({ product_id: 'a', vendor_part_number: '560' }),
    work({ product_id: 'b', vendor_part_number: '560', manufacturer: 'Other' }),
    work({ product_id: 'c', vendor_part_number: 'x-1' }),
    work({ product_id: 'd', vendor_part_number: 'X1' }),   // same normalised PN as c
    work({ product_id: 'e', vendor_part_number: 'q' }),
  ];
  const batches = planPnBatches(items, 100);
  check('repeat part numbers split across batches', batches.length === 2
    && batches.every((b) => new Set(b.map((w) => normPn(w.vendor_part_number))).size === b.length));
  check('batch size respected', planPnBatches(Array.from({ length: 250 }, (_, i) => work({ product_id: String(i), vendor_part_number: `P${i}` })), 100).map((b) => b.length).join() === '100,100,50');

  // Suspect part numbers (spaces / odd characters) go last, in small batches.
  check('suspect PN detection', isSuspectPn('PROART PF120 FAN PWM WHITE') && isSuspectPn('ABé') && !isSuspectPn('MB570LL/B-AX')
    && !isSuspectPn('77Z00AA#ABA') && !isSuspectPn('AX43200S22D/16GK'));
  const mixed = planPnBatches([
    ...Array.from({ length: 150 }, (_, i) => work({ product_id: `c${i}`, vendor_part_number: `P${i}` })),
    ...Array.from({ length: 7 }, (_, i) => work({ product_id: `s${i}`, vendor_part_number: `BAD PN ${i}` })),
  ], 100);
  check('suspects batched apart and small', mixed.map((b) => b.length).join() === `100,50,${SUSPECT_BATCH_SIZE},${7 - SUSPECT_BATCH_SIZE}`
    && mixed.slice(0, 2).flat().every((w) => !isSuspectPn(w.vendor_part_number!))
    && mixed.slice(2).flat().every((w) => isSuspectPn(w.vendor_part_number!)));

  const split = splitWork([work({ vendor_sku: '9' }), work({}), work({ skip: true }), work({ vendor_part_number: null, model_number: '' })]);
  check('split: sku / pn / skipped', split.bySku.length === 1 && split.byPn.length === 1 && split.skipped.length === 2);

  const li = toLookupItems([work({ vendor_part_number: 'AA' }), work({ vendor_part_number: 'BB' })], 'pn');
  const grouped = groupByLine(li, [q({ line: 1, mfgPN: 'AA', sku: '1' }), q({ line: 1, mfgPN: 'AA', sku: '2' }), q({ line: 999, mfgPN: 'BB', sku: '3' })]);
  check('expanded part number keeps both lines', grouped.get(1)!.length === 2);
  check('unknown line number re-attached by part number', grouped.get(2)!.length === 1 && grouped.get(2)![0].sku === '3');
}

// ── 4b. Isolating rejected part numbers ─────────────────────────────────────
console.log('\nRejected part numbers');
{
  check('TD SYNNEX invalid mfgPN is an item rejection', (() => {
    try { parsePriceAvailability({ errorMessage: 'Client.InvalidMfgPartNumber', errorDetail: 'Found invalid mfgPN value,detail: ' }); return false; }
    catch (e) { return e instanceof VendorApiError && e.itemRejected; }
  })());
  check('other in-body errors are not item rejections', (() => {
    try { parsePriceAvailability({ errorMessage: 'Server.Unavailable' }); return false; }
    catch (e) { return e instanceof VendorApiError && !e.itemRejected; }
  })() && !isItemRejection('TD SYNNEX 401: unauthorized'));

  // Fake vendor: rejects any request containing a part number with a space.
  let calls = 0;
  const fake = async (items: LookupItem[]): Promise<VendorQuote[]> => {
    calls++;
    if (items.some((i) => /\s/.test(i.mfgPN ?? ''))) throw new VendorApiError('TD SYNNEX: Client.InvalidMfgPartNumber', null, false, true);
    return items.map((i) => q({ line: i.line, mfgPN: i.mfgPN!, sku: `S${i.line}`, price: 10 }));
  };
  const isRej = (e: unknown) => e instanceof VendorApiError && e.itemRejected;
  const items: LookupItem[] = Array.from({ length: 100 }, (_, i) => ({ line: i + 1, mfgPN: i === 37 ? 'BAD PN' : `P${i}` }));
  const out = await lookupIsolatingRejects(items, fake, isRej);
  const bad = out.find((x) => x.line === 38)!;
  check('one bad PN isolated, the other 99 priced', out.length === 100 && out.filter((x) => x.price === 10).length === 99
    && classifyStatus(bad.status) === 'not_found' && mapStatusFor(bad) === 'not_found');
  check('isolation stays cheap (< 16 calls for 1 bad in 100)', calls < 16, `calls=${calls}`);
  const lines = groupByLine(items, out);
  check('rejected PN resolves as not found', resolveMatch(work({ vendor_part_number: 'BAD PN' }), lines.get(38)!, new Map()).kind === 'not_found');

  let threw = false;
  try { await lookupIsolatingRejects(items, async () => { throw new VendorApiError('TD SYNNEX 500', 500, true); }, isRej); }
  catch { threw = true; }
  check('non-rejection errors still fail the call', threw);
}

// ── 5. SQL in PGlite ────────────────────────────────────────────────────────
console.log('\nMigration (PGlite)');
const MIGRATION = fileURLToPath(new URL('../supabase/migrations/add_vendor_connections.sql', import.meta.url));
const FIX_DRY_RUN = fileURLToPath(new URL('../supabase/migrations/fix_vendor_dry_run_holds.sql', import.meta.url));
const STUBS = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create table public.profiles (id uuid primary key, role text default 'member');
  create function public.is_admin() returns boolean language sql stable security definer set search_path = public as $$
    select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin') $$;
  create table public.product_catalog (
    id uuid primary key default gen_random_uuid(), manufacturer text not null, model_number text not null,
    part_number text, cost numeric, unit_price numeric, list_price numeric, preferred_vendor text,
    priced_from text, price_date date, alternate_vendor_pricing text, alternate_vendors text,
    vendor_count integer, pricing_updated_at timestamptz);
  create table public.product_vendor_pricing (
    id uuid primary key default gen_random_uuid(),
    product_id uuid not null references public.product_catalog(id) on delete cascade,
    vendor text not null, vendor_part_number text, vendor_sku text, dealer_cost numeric, promo_cost numeric,
    effective_cost numeric generated always as (least(dealer_cost, promo_cost)) stored,
    msrp numeric, price_date date, priced_from text, is_preferred boolean not null default false,
    price_rank integer, delta_vs_preferred numeric, delta_vs_preferred_pct numeric, source_file text,
    updated_at timestamptz not null default now(), unique (product_id, vendor));
`;
const pg = new PGlite();
await pg.exec(STUBS);
await pg.exec(readFileSync(MIGRATION, 'utf8').replace(/create extension if not exists pg_net;/, ''));
await pg.exec(readFileSync(FIX_DRY_RUN, 'utf8'));
const one = async (sql: string, params: unknown[] = []) => (await pg.query<any>(sql, params)).rows[0];
const all = async (sql: string, params: unknown[] = []) => (await pg.query<any>(sql, params)).rows;

// Schedule math (ET). 2026-12-02 is a Wednesday; 15:00 UTC = 10:00 ET.
{
  const at = '2026-12-02T15:00:00Z';
  const t = async (f: string, wd = 1, md = 1) =>
    new Date((await one(`select public.vendor_next_run($1, '02:00', $2::smallint, $3::smallint, $4) as t`, [f, wd, md, at])).t).toISOString();
  check('daily → tomorrow 02:00 ET', (await t('daily')) === '2026-12-03T07:00:00.000Z', await t('daily'));
  check('every 6h (anchor 02:00) → 14:00 ET today', (await t('every_6h')) === '2026-12-02T19:00:00.000Z', await t('every_6h'));
  check('every 12h → 14:00 ET today', (await t('every_12h')) === '2026-12-02T19:00:00.000Z');
  check('weekly Monday → Dec 7', (await t('weekly', 1)) === '2026-12-07T07:00:00.000Z', await t('weekly', 1));
  check('weekly Wednesday (already past 02:00) → Dec 9', (await t('weekly', 3)) === '2026-12-09T07:00:00.000Z');
  check('monthly day 1 → Jan 1', (await t('monthly', 1, 1)) === '2027-01-01T07:00:00.000Z');
  check('monthly day 15 → Dec 15', (await t('monthly', 1, 15)) === '2026-12-15T07:00:00.000Z');
  const m = await one(`select public.vendor_next_run('manual', '02:00', 1::smallint, 1::smallint, $1) as t`, [at]);
  check('manual → null', m.t === null);
}

// Seed + trigger.
const conn = await one(`select * from public.vendor_connections where key = 'tdsynnex'`);
check('TD SYNNEX seeded: sandbox, off, dry run, vendor Synnex',
  conn && conn.environment === 'sandbox' && !conn.enabled && conn.apply_mode === 'dry_run' && conn.vendor_name === 'Synnex');
check('disabled → no next run', conn.next_run_at === null);
await pg.query(`update public.vendor_connections set enabled = true where id = $1`, [conn.id]);
check('enabling sets next_run_at', (await one(`select next_run_at from public.vendor_connections where id = $1`, [conn.id])).next_run_at !== null);
await pg.query(`update public.vendor_connections set environment = 'production', apply_mode = 'auto' where id = $1`, [conn.id]);

// Catalog fixtures.
async function product(mfr: string, model: string, unitPrice: number, vendors: [string, number, number | null][]) {
  const p = await one(`insert into public.product_catalog (manufacturer, model_number, unit_price, cost) values ($1, $2, $3, $4) returning id`,
    [mfr, model, unitPrice, Math.min(...vendors.map((v) => v[1]))]);
  for (const [vendor, dealer, msrp] of vendors) {
    await pg.query(`insert into public.product_vendor_pricing (product_id, vendor, vendor_part_number, dealer_cost, msrp, price_date, priced_from)
      values ($1, $2, $3, $4, $5, '2026-11-24', $2 || ' 11/24/2026')`, [p.id, vendor, model, dealer, msrp]);
  }
  await pg.query(`select public.vendor_refresh_product($1, false)`, [p.id]);
  return p.id as string;
}
const p1 = await product('Axis', 'P1', 142.86, [['Synnex', 100, 150], ['Midwich', 110, 150]]);
const p2 = await product('Axis', 'P2', 140, [['Synnex', 100, null]]);
const p3 = await product('Axis', 'P3', 70, [['Synnex', 50, null]]);
const p4 = await product('Axis', 'P4', 70, [['Synnex', 50, null]]);

{
  const r = await one(`select preferred_vendor, cost, alternate_vendor_pricing, vendor_count from public.product_catalog where id = $1`, [p1]);
  check('fixture: Synnex preferred at 100, Midwich listed as alternate',
    r.preferred_vendor === 'Synnex' && Number(r.cost) === 100 && r.alternate_vendor_pricing === 'Midwich $110.00 (11/24/2026)' && r.vendor_count === 2,
    JSON.stringify(r));
}

// Work list.
const runApply = (await one(`insert into public.vendor_sync_runs (connection_id, trigger, mode, environment) values ($1, 'manual', 'apply', 'production') returning id`, [conn.id])).id;
{
  const w = await all(`select * from public.vendor_next_work($1, 500)`, [runApply]);
  check('work list = every Synnex product', w.length === 4, String(w.length));
  check('work list ordered by product id', eq(w.map((x: any) => x.product_id), [...w.map((x: any) => x.product_id)].sort()));
  check('work count matches', (await one(`select public.vendor_count_work($1) as n`, [conn.id])).n === 4);
  let dupe = false;
  try { await pg.query(`insert into public.vendor_sync_runs (connection_id, trigger, mode, environment) values ($1, 'manual', 'apply', 'production')`, [conn.id]); }
  catch { dupe = true; }
  check('only one active run per connection', dupe);
}

// Apply: P1 up 20% (Midwich becomes preferred), P2 up 100% (held), P3 unchanged, P4 promo >= dealer ignored.
const res = await one(`select public.vendor_apply_prices($1, $2::jsonb) as r`, [runApply, JSON.stringify([
  { product_id: p1, vendor_sku: '111', dealer_cost: 120, promo_cost: 115, msrp: 155 },
  { product_id: p2, vendor_sku: '222', dealer_cost: 200, promo_cost: null, msrp: null },
  { product_id: p3, vendor_sku: '333', dealer_cost: 50, promo_cost: null, msrp: null },
  { product_id: p4, vendor_sku: '444', dealer_cost: 55, promo_cost: 60, msrp: null },
])]);
check('apply counts: 2 changed, 1 unchanged, 1 held', eq(res.r, { changed: 2, unchanged: 1, held: 1, missing: 0 }), JSON.stringify(res.r));
{
  const c1 = await one(`select preferred_vendor, cost, unit_price, alternate_vendor_pricing, list_price from public.product_catalog where id = $1`, [p1]);
  check('P1: Midwich now preferred, catalog cost 110', c1.preferred_vendor === 'Midwich' && Number(c1.cost) === 110, JSON.stringify(c1));
  check('P1: sell price keeps ratio (142.86 × 110/100)', Number(c1.unit_price) === 157.146, String(c1.unit_price));
  check('P1: Synnex shown as alternate with today\'s API price', /^Synnex \$120\.00 \(\d\d\/\d\d\/\d{4}\)$/.test(c1.alternate_vendor_pricing), c1.alternate_vendor_pricing);
  const v1 = await one(`select dealer_cost, promo_cost, effective_cost, msrp, source_file, price_rank, delta_vs_preferred, delta_vs_preferred_pct from public.product_vendor_pricing where product_id = $1 and vendor = 'Synnex'`, [p1]);
  check('P1 Synnex row: 120 / promo 115 / msrp 155 / api source', Number(v1.dealer_cost) === 120 && Number(v1.promo_cost) === 115 && Number(v1.msrp) === 155 && v1.source_file === 'api:tdsynnex', JSON.stringify(v1));
  check('P1 Synnex re-ranked 2nd, +$10 / +9.1%', v1.price_rank === 2 && Number(v1.delta_vs_preferred) === 10 && Number(v1.delta_vs_preferred_pct) === 9.1, JSON.stringify(v1));
  const ch1 = await one(`select state, pct_change, preferred_changed, old_preferred_vendor, new_preferred_vendor, new_unit_price from public.vendor_price_changes where product_id = $1`, [p1]);
  check('P1 change logged: applied, +20%, preferred flipped', ch1.state === 'applied' && Number(ch1.pct_change) === 20 && ch1.preferred_changed === true && ch1.new_preferred_vendor === 'Midwich', JSON.stringify(ch1));

  const c2 = await one(`select cost from public.product_catalog where id = $1`, [p2]);
  const ch2 = await one(`select id, state from public.vendor_price_changes where product_id = $1`, [p2]);
  check('P2 (+100%) held, catalog untouched', ch2.state === 'held' && Number(c2.cost) === 100);

  const v3 = await one(`select dealer_cost, price_date, source_file from public.product_vendor_pricing where product_id = $1`, [p3]);
  check('P3 unchanged: price kept, date confirmed today', Number(v3.dealer_cost) === 50 && v3.source_file === 'api:tdsynnex'
    && (await one(`select count(*)::int n from public.vendor_price_changes where product_id = $1`, [p3])).n === 0);

  const v4 = await one(`select dealer_cost, promo_cost from public.product_vendor_pricing where product_id = $1`, [p4]);
  check('P4: promo not lower than dealer → no promo', Number(v4.dealer_cost) === 55 && v4.promo_cost === null);

  // Approve the held change as an admin.
  const admin = '00000000-0000-0000-0000-0000000000a1';
  await pg.exec(`insert into auth.users (id) values ('${admin}'); insert into public.profiles (id, role) values ('${admin}', 'admin');`);
  let denied = false;
  try { await pg.query(`select public.vendor_decide_changes(array[$1]::uuid[], true)`, [ch2.id]); } catch { denied = true; }
  check('non-admin cannot approve', denied);
  await pg.query(`select set_config('request.jwt.claim.sub', $1, false)`, [admin]);
  const d = await one(`select public.vendor_decide_changes(array[$1]::uuid[], true) as r`, [ch2.id]);
  const c2b = await one(`select cost, unit_price from public.product_catalog where id = $1`, [p2]);
  check('approve applies held change (cost 200, sell 280)', eq(d.r, { decided: 1, superseded: 0 }) && Number(c2b.cost) === 200 && Number(c2b.unit_price) === 280, JSON.stringify([d.r, c2b]));
  check('approved state recorded', (await one(`select state from public.vendor_price_changes where id = $1`, [ch2.id])).state === 'approved');
}

// Guards: older sources can't overwrite API prices.
{
  // P2's preferred (only) vendor row is now API-maintained at 200.
  await pg.query(`update public.product_catalog set cost = 1, unit_price = 2, priced_from = 'Synnex 01/01/2026', model_number = 'P2-renamed' where id = $1`, [p2]);
  const c = await one(`select cost, unit_price, priced_from, model_number from public.product_catalog where id = $1`, [p2]);
  check('catalog guard: D-Tools-style update keeps API pricing, other columns still update',
    Number(c.cost) === 200 && Number(c.unit_price) === 280 && c.model_number === 'P2-renamed', JSON.stringify(c));

  await pg.query(`update public.product_vendor_pricing set dealer_cost = 90, price_date = '2026-11-30', source_file = 'export.xlsx' where product_id = $1`, [p2]);
  let v = await one(`select dealer_cost, source_file from public.product_vendor_pricing where product_id = $1`, [p2]);
  check('vendor-row guard: older export date keeps the API price', Number(v.dealer_cost) === 200 && v.source_file === 'api:tdsynnex', JSON.stringify(v));

  await pg.query(`update public.product_vendor_pricing set dealer_cost = 190, price_date = current_date + 1, source_file = 'export.xlsx' where product_id = $1`, [p2]);
  v = await one(`select dealer_cost, source_file from public.product_vendor_pricing where product_id = $1`, [p2]);
  check('vendor-row guard: newer export date wins', Number(v.dealer_cost) === 190 && v.source_file === 'export.xlsx', JSON.stringify(v));

  const n = await one(`select public.vendor_refresh_products(array[$1]::uuid[]) as n`, [p2]);
  const c2 = await one(`select cost, unit_price from public.product_catalog where id = $1`, [p2]);
  check('vendor_refresh_products rebuilds the summary (cost 190, sell 266)', n.n === 1 && Number(c2.cost) === 190 && Number(c2.unit_price) === 266, JSON.stringify(c2));
}

// Dry run logs only.
await pg.query(`update public.vendor_sync_runs set status = 'completed' where id = $1`, [runApply]);
const runDry = (await one(`insert into public.vendor_sync_runs (connection_id, trigger, mode, environment) values ($1, 'manual', 'dry_run', 'production') returning id`, [conn.id])).id;
{
  const r = await one(`select public.vendor_apply_prices($1, $2::jsonb) as r`, [runDry, JSON.stringify([{ product_id: p3, vendor_sku: '333', dealer_cost: 45 }])]);
  const v3 = await one(`select dealer_cost from public.product_vendor_pricing where product_id = $1`, [p3]);
  const ch = await one(`select state from public.vendor_price_changes where run_id = $1`, [runDry]);
  check('dry run: logged as dry_run, price untouched', r.r.changed === 1 && ch.state === 'dry_run' && Number(v3.dealer_cost) === 50);

  // Over the threshold in a dry run: counted as held (not changed), logged as
  // dry_run, catalog untouched, and a change already waiting for approval stays held.
  const waiting = (await one(`insert into public.vendor_price_changes (run_id, connection_id, product_id, old_dealer_cost, new_dealer_cost, pct_change, state)
    values ($1, $2, $3, 55, 150, 172.73, 'held') returning id`, [runApply, conn.id, p4])).id;
  const r2 = await one(`select public.vendor_apply_prices($1, $2::jsonb) as r`, [runDry, JSON.stringify([{ product_id: p4, vendor_sku: '444', dealer_cost: 200 }])]);
  check('dry run over threshold: counted as held, not changed', eq(r2.r, { changed: 0, unchanged: 0, held: 1, missing: 0 }), JSON.stringify(r2.r));
  const ch4 = await one(`select state, pct_change from public.vendor_price_changes where run_id = $1 and product_id = $2`, [runDry, p4]);
  const v4 = await one(`select dealer_cost from public.product_vendor_pricing where product_id = $1`, [p4]);
  check('dry run over threshold: logged as dry_run, price untouched', ch4.state === 'dry_run' && Number(v4.dealer_cost) === 55, JSON.stringify([ch4, v4]));
  check('dry run leaves a waiting held change alone', (await one(`select state from public.vendor_price_changes where id = $1`, [waiting])).state === 'held');
  await pg.query(`delete from public.vendor_price_changes where id = $1`, [waiting]);
}

// Skip logic: recently not-found products are counted, not re-queried.
{
  await pg.query(`insert into public.vendor_sku_map (connection_id, product_id, status, last_checked_at) values ($1, $2, 'not_found', now())`, [conn.id, p4]);
  await pg.query(`insert into public.vendor_sku_map (connection_id, product_id, status) values ($1, $2, 'ignored')`, [conn.id, p3]);
  const w = await all(`select product_id, skip from public.vendor_next_work($1, 500)`, [runDry]);
  check('ignored products leave the work list', !w.some((x: any) => x.product_id === p3));
  check('recently not-found products are skipped', w.find((x: any) => x.product_id === p4)?.skip === true);
  await pg.query(`update public.vendor_sync_runs set cursor = $2 where id = $1`, [runDry, [p1, p2].sort()[0]]);
  const after = await all(`select product_id from public.vendor_next_work($1, 500)`, [runDry]);
  check('keyset cursor resumes after the last product', after.every((x: any) => x.product_id > [p1, p2].sort()[0]));
}

await pg.close();
console.log(failures ? `\n✖ ${failures} check(s) failed` : '\n✓ all checks passed');
process.exit(failures ? 1 : 0);

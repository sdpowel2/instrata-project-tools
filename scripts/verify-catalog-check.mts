// Offline verification of the Auto-Review catalog cost check.
// Runs the exact module the dtools-review-notes edge function uses.
//
//   node scripts/verify-catalog-check.mts            # assertions + real-data smoke
//   node scripts/verify-catalog-check.mts --notes    # also print every note from the smoke run

import { existsSync, readFileSync } from 'node:fs';
import {
  runCatalogCheck, applyReviewerInputs, vendorFromPricedFrom, dateFromPricedFrom, vendorMatches, isAutoReviewNote, notePrefixFor,
  DEFAULT_CHECK_CONFIG, type CatalogProduct, type VendorPrice, type DtoolsItem, type CheckConfig, type ReviewerInput,
} from '../supabase/functions/dtools-review-notes/catalogCheck.ts';
import { parseCsv } from '../app/src/utils/reviewEngine.ts';

let failures = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.log(`  ✖ ${name}${detail ? `\n      ${detail}` : ''}`); }
}

// ── 1. Priced From parsing (formats seen in real payloads) ──────────────────
console.log('\nPriced From → vendor');
const pf: [string, string | null][] = [
  ['Almo 2-12-26', 'Almo'], ['Crestron 3/11/26', 'Crestron'], ['Legrand 2/2026', 'Legrand'],
  ['Almo 11/30/2026', 'Almo'], ['LEGRAND', 'LEGRAND'], ['Apple.com', 'Apple.com'],
  ['Sonance/Iport', 'Sonance/Iport'], ['', null], ['  ', null], ['Lightware 6-10-25', 'Lightware'],
  ['Biamp 10 20 26', 'Biamp'], ['Crestron Electronics 10 20 2026', 'Crestron Electronics'],
  ['Synnex 10 20 26 Per Pair', 'Synnex'], ['Almo (2-12-26)', 'Almo'], ['10/20/26 Almo', 'Almo'],
  ['Sonance 8 Pack', 'Sonance 8 Pack'],
];
for (const [raw, want] of pf) check(`"${raw}" → ${JSON.stringify(want)}`, vendorFromPricedFrom(raw) === want, `got ${JSON.stringify(vendorFromPricedFrom(raw))}`);

console.log('\nPriced From → date');
const pd: [string, string | null][] = [
  ['Biamp 10 20 26', '2026-10-20'], ['Almo 2-12-26', '2026-02-12'], ['Almo 11/30/2026', '2026-11-30'],
  ['Crestron 3/11', null], ['Legrand 2/2026', null], ['LEGRAND', null], ['Almo 13/40/26', null],
  ['Synnex 10 20 26 Per Pair', '2026-10-20'],
];
for (const [raw, want] of pd) check(`"${raw}" → ${JSON.stringify(want)}`, dateFromPricedFrom(raw) === want, `got ${JSON.stringify(dateFromPricedFrom(raw))}`);

console.log('\nVendor matching');
const vm: [string, string, boolean][] = [
  ['Crestron', 'Crestron Electronics', true], ['Legrand', 'Legrand AV', true], ['Almo', 'Exertis Almo', true],
  ['LEGRAND', 'Legrand AV', true], ['Biamp', 'Biamp Systems', true], ['Almo', 'Synnex', false],
  ['ADI', 'Almo', false], ['Allen & Heath', 'Allen and Heath', true],
];
for (const [a, b, want] of vm) check(`"${a}" ~ "${b}" = ${want}`, vendorMatches(a, b, {}) === want);
check('alias map: "TD Synnex" ~ "Synnex"', vendorMatches('TD Synnex', 'Synnex', { 'td synnex': 'synnex' }));

// ── 2. Outcomes on synthetic data ───────────────────────────────────────────
console.log('\nOutcomes');
const catalog: CatalogProduct[] = [
  { id: 'p-qb55c', manufacturer: 'Samsung', model_number: 'QB55C', cost: 681.5 },
  { id: 'p-a25', manufacturer: 'Yealink', model_number: 'A25-031', cost: 1810 },
  { id: 'p-nopricing', manufacturer: 'Chief', model_number: 'XSM1U', cost: 295.83 },
  { id: 'p-promo', manufacturer: 'Shure', model_number: 'MXA920', cost: 3900 },
];
const vendors: VendorPrice[] = [
  { product_id: 'p-qb55c', vendor: 'Synnex', dealer_cost: 681.5, promo_cost: null },
  { product_id: 'p-qb55c', vendor: 'Almo', dealer_cost: 703, promo_cost: null },
  { product_id: 'p-qb55c', vendor: 'Midwich', dealer_cost: 730, promo_cost: null },
  { product_id: 'p-a25', vendor: 'Almo', dealer_cost: 1810, promo_cost: null },
  { product_id: 'p-a25', vendor: 'Synnex', dealer_cost: 1809.5, promo_cost: null }, // < $1 cheaper: not worth a note
  { product_id: 'p-promo', vendor: 'Shure', dealer_cost: 3900, promo_cost: null },
  { product_id: 'p-promo', vendor: 'Almo', dealer_cost: 3950, promo_cost: 3700 },   // promo is cheapest
];
const item = (o: Partial<DtoolsItem>): DtoolsItem => ({ TypeId: 1, Manufacturer: 'Samsung', Model: 'QB55C', ...o });
const cfg: CheckConfig = { ...DEFAULT_CHECK_CONFIG, notePrefix: '[AR 12/01]', noteNotInCatalog: true };
const cases: { name: string; it: DtoolsItem; rule: string | null; contains?: string[] }[] = [
  { name: 'cheapest vendor, correct cost → no note', it: item({ SIItemId: 'a', UnitCost: 681.5, CustomField1: 'Synnex 11/30/26' }), rule: null },
  { name: 'correct from Almo, Synnex cheaper → CHEAPER_SOURCE', it: item({ SIItemId: 'b', UnitCost: 703, CustomField1: 'Almo 11-30-26' }), rule: 'CHEAPER_SOURCE', contains: ['Almo $703.00 matches catalog', 'Synnex $681.50', '-$21.50 / -3.1%'] },
  { name: 'Almo cost wrong → COST_MISMATCH + cheapest', it: item({ SIItemId: 'c', UnitCost: 730, CustomField1: 'Almo 2/2026' }), rule: 'COST_MISMATCH', contains: ['vs Almo catalog $703.00', '+$27.00', 'Cheapest: Synnex $681.50'] },
  { name: 'cost within tolerance of Almo ($703.50) → still matches', it: item({ SIItemId: 'd', UnitCost: 703.5, CustomField1: 'ALMO' }), rule: 'CHEAPER_SOURCE' },
  { name: 'bought from ADI, catalog cheaper → UNLISTED_VENDOR', it: item({ SIItemId: 'e', UnitCost: 750, CustomField1: 'ADI 2-12-26' }), rule: 'UNLISTED_VENDOR', contains: ['Priced from ADI at $750.00', 'Synnex $681.50'] },
  { name: 'bought from ADI at catalog best → no note', it: item({ SIItemId: 'f', UnitCost: 681.5, CustomField1: 'ADI 2-12-26' }), rule: null },
  { name: 'blank Priced From → MISSING_PRICED_FROM', it: item({ SIItemId: 'g', UnitCost: 703, CustomField1: '' }), rule: 'MISSING_PRICED_FROM', contains: ['Priced From is blank', 'matches Almo', 'Cheapest: Synnex'] },
  { name: 'blank Priced From, cost below catalog → shows catalog price', it: item({ SIItemId: 'g2', UnitCost: 650, CustomField1: '' }), rule: 'MISSING_PRICED_FROM', contains: ['Cost $650.00 vs catalog Synnex $681.50', '-$31.50 / -4.6%'] },
  { name: 'blank Priced From, cost above all vendors → shows catalog price', it: item({ SIItemId: 'g3', UnitCost: 720, CustomField1: '' }), rule: 'MISSING_PRICED_FROM', contains: ['Cost $720.00 vs catalog Synnex $681.50', '+$38.50 / +5.6%'] },
  { name: 'cheaper by < $1 → no note', it: item({ SIItemId: 'h', Manufacturer: 'Yealink', Model: 'A25-031', UnitCost: 1810, CustomField1: 'Almo 2-12-26' }), rule: null },
  { name: 'promo is cheapest → labelled (promo)', it: item({ SIItemId: 'i', Manufacturer: 'Shure', Model: 'MXA920', UnitCost: 3900, CustomField1: 'Shure 3/11/26' }), rule: 'CHEAPER_SOURCE', contains: ['Almo $3,700.00 (promo)'] },
  { name: 'cost matches own promo price → correct (when promo is cheapest)', it: item({ SIItemId: 'j', Manufacturer: 'Shure', Model: 'MXA920', UnitCost: 3700, CustomField1: 'Almo' }), rule: null },
  { name: 'no vendor rows, cost off → COST_VS_CATALOG', it: item({ SIItemId: 'k', Manufacturer: 'Chief', Model: 'XSM1U', UnitCost: 325 }), rule: 'COST_VS_CATALOG', contains: ['vs catalog $295.83'] },
  { name: 'not in catalog → NOT_IN_CATALOG', it: item({ SIItemId: 'l', Model: 'MYSTERY-1', UnitCost: 10 }), rule: 'NOT_IN_CATALOG' },
  { name: 'owner furnished → skipped', it: item({ SIItemId: 'm', UnitCost: 999, IsOfe: true }), rule: null },
  { name: 'S&H → skipped', it: item({ SIItemId: 'n', Model: 'S&H', UnitCost: 50 }), rule: null },
  { name: 'misc hardware line → skipped', it: item({ SIItemId: 'o', Manufacturer: 'Acme', Model: 'Miscellaneous hardware. cables, connectors', UnitCost: 500 }), rule: null },
  { name: 'internal manufacturer (Premiere) → skipped', it: item({ SIItemId: 'p', Manufacturer: 'Premiere', Model: 'Tariff Surcharge', UnitCost: 120 }), rule: null },
];
const results = runCatalogCheck(cases.map((c) => c.it), catalog, vendors, cfg);
for (const c of cases) {
  const r = results.find((x) => x.siItemId === c.it.SIItemId);
  const ok = !!r && r.rule === c.rule && (c.contains ?? []).every((s) => r.note?.includes(s));
  check(c.name, ok, `rule=${r?.rule} note=${JSON.stringify(r?.note)}`);
  if (r?.note) check(`  note carries the prefix (${c.it.SIItemId})`, r.note.startsWith('[AR 12/01] ') && isAutoReviewNote(r.note));
}
check('correct lines produce null notes', results.filter((r) => r.rule === null).every((r) => r.note === null));
check('NOT_IN_CATALOG is off by default', runCatalogCheck([item({ SIItemId: 'q', Model: 'MYSTERY-2', UnitCost: 10 })], catalog, vendors)[0]?.note === null);
check('labor / calculated rows ignored', runCatalogCheck([{ TypeId: 2, SIItemId: 'x', Model: 'Install' }, { TypeId: 1, Model: 'QB55C', UnitCost: 1 }], catalog, vendors, cfg).length === 0);

console.log('\nExample notes');
for (const r of results) if (r.note) console.log(`  ${r.note}`);

// ── 2a. Matching (case, description) + Priced From wording + newer-than-catalog ──
console.log('\nMatching and wording');
const mCatalog: CatalogProduct[] = [
  // Biamp SKU row: model/part are Biamp's SKU, the description is the model name.
  { id: 'b-a460', manufacturer: 'Biamp Systems', model_number: '920-00438-00001', part_number: '920-00438-00001', description: 'AMP-A460H', cost: 577.5 },
  { id: 'b-ms1e', manufacturer: 'Biamp Systems', model_number: '920-00423-00001', part_number: '920-00423-00001', description: 'Vocia MS-1e', cost: 4489 },
  { id: 'x-desc', manufacturer: 'Acme', model_number: 'ACME-1', description: 'HUB-8', cost: 100 },        // other mfr's description
  { id: 'c-tsw', manufacturer: 'Crestron Electronics', model_number: 'TSW-1070-B-S', cost: 1180 },
  { id: 'c-own', manufacturer: 'Chief', model_number: 'XSM1U', cost: 295.83, preferred_vendor: 'Chief', priced_from: 'Chief 09/01/2026', price_date: '2026-09-01' },
];
const mVendors: VendorPrice[] = [
  { product_id: 'b-a460', vendor: 'Biamp Systems', dealer_cost: 577.5, promo_cost: null, priced_from: 'Biamp Systems 06/30/2026', price_date: '2026-06-30' },
  { product_id: 'b-ms1e', vendor: 'Biamp Systems', dealer_cost: 4489, promo_cost: null, priced_from: 'Biamp Systems 06/30/2026', price_date: '2026-06-30' },
  { product_id: 'c-tsw', vendor: 'Synnex', dealer_cost: 1129, promo_cost: null, price_date: '2026-11-30' },   // no priced_from: built from vendor + date
];
const mRes = runCatalogCheck([
  item({ SIItemId: 'm1', Manufacturer: 'Biamp Systems', Model: 'AMP-A460H', UnitCost: 545, CustomField1: 'Biamp 10 20 26' }),
  item({ SIItemId: 'm2', Manufacturer: 'Biamp Systems', Model: 'VOCIA MS-1E', UnitCost: 4489, CustomField1: 'Biamp 10 20 26' }),
  item({ SIItemId: 'm3', Manufacturer: 'Netgear', Model: 'HUB-8', UnitCost: 90 }),
  item({ SIItemId: 'm4', Manufacturer: 'Crestron Electronics', Model: 'tsw-1070-b-s', UnitCost: 1180, CustomField1: 'Synnex 3/1/26' }),
  item({ SIItemId: 'm5', Manufacturer: 'Chief', Model: 'XSM1U', UnitCost: 325, CustomField1: 'Chief 11 15 26' }),
  item({ SIItemId: 'm6', Manufacturer: 'Biamp Systems', Model: 'AMP-A460H', UnitCost: 600, CustomField1: 'Biamp 1 5 26' }),
], mCatalog, mVendors, cfg);
const mBy = (id: string) => mRes.find((r) => r.siItemId === id);
check('Biamp model matches its SKU row by description', mBy('m1')?.catalogProductId === 'b-a460', JSON.stringify(mBy('m1')));
check('…and the cost note names the catalog source',
  mBy('m1')?.note === '[AR 12/01] Cost $545.00 vs Biamp Systems catalog $577.50 (-$32.50 / -5.6%) - Priced From: Biamp Systems 06/30/2026. Line priced 10/20/2026, newer than this catalog price.',
  JSON.stringify(mBy('m1')?.note));
check('…and flags the line as newer than the catalog', mBy('m1')?.newerThanCatalog === true);
check('description match ignores case ("VOCIA MS-1E" = "Vocia MS-1e") and a correct cost has no note',
  mBy('m2')?.catalogProductId === 'b-ms1e' && mBy('m2')?.note === null, JSON.stringify(mBy('m2')));
check('description match needs the same manufacturer', mBy('m3')?.catalogProductId === null);
check('model match ignores case', mBy('m4')?.catalogProductId === 'c-tsw');
check('vendor source built from vendor + date when priced_from is empty',
  !!mBy('m4')?.note?.includes('vs Synnex catalog $1,129.00 (+$51.00 / +4.5%) - Priced From: Synnex 11/30/2026.'), JSON.stringify(mBy('m4')?.note));
check('older line date is not flagged newer', mBy('m4')?.newerThanCatalog === undefined && !mBy('m4')?.note?.includes('newer'));
check('COST_VS_CATALOG names the catalog source and the newer line date',
  mBy('m5')?.rule === 'COST_VS_CATALOG' && mBy('m5')?.note === '[AR 12/01] Cost $325.00 vs catalog $295.83 (+$29.17 / +9.9%) - Priced From: Chief 09/01/2026. Line priced 11/15/2026, newer than this catalog price.',
  JSON.stringify(mBy('m5')?.note));
check('line dated before the catalog price is not flagged newer', mBy('m6')?.rule === 'COST_MISMATCH' && !mBy('m6')?.newerThanCatalog);
for (const r of mRes) if (r.note) console.log(`    ${r.note}`);

// ── 2b. Reviewer inputs (reviewed price / please confirm) ───────────────────
console.log('\nReviewer inputs');
const inp = (o: Partial<ReviewerInput>): ReviewerInput => ({
  si_item_id: '', reviewed_cost: null, reviewed_source: null, reviewed_on: null,
  confirm_requested: false, confirm_reason: null, reviewer_name: 'Seth Powell', ...o,
});
const rvItems = [
  item({ SIItemId: 'r1', Manufacturer: 'Absen', Model: 'DVLED-CUSTOM', UnitCost: 48000 }),   // not in catalog, cost matches review
  item({ SIItemId: 'r2', Manufacturer: 'Absen', Model: 'DVLED-OTHER', UnitCost: 52000 }),    // not in catalog, cost differs
  item({ SIItemId: 'r3', UnitCost: 703, CustomField1: 'Almo 11/30/26' }),                    // CHEAPER_SOURCE + confirm
  item({ SIItemId: 'r4', Manufacturer: 'Absen', Model: 'DVLED-X', UnitCost: 30000 }),        // not in catalog + confirm only
  item({ SIItemId: 'r5', Manufacturer: 'Absen', Model: 'DVLED-Y', UnitCost: 1000 }),         // not in catalog, no input → untouched
  item({ SIItemId: 'r6', Manufacturer: 'Absen', Model: 'DVLED-Z', UnitCost: 0 }),            // skipped (no cost) + confirm
];
const rv = applyReviewerInputs(runCatalogCheck(rvItems, catalog, vendors, { ...cfg, noteNotInCatalog: false }), [
  inp({ si_item_id: 'r1', reviewed_cost: 48000, reviewed_source: 'Absen quote Q-1182', reviewed_on: '2026-12-02' }),
  inp({ si_item_id: 'r2', reviewed_cost: '50000', reviewed_source: 'ADI', reviewed_on: '2026-11-15' }),
  inp({ si_item_id: 'r3', confirm_requested: true, confirm_reason: 'Almo pricing looks registered.' }),
  inp({ si_item_id: 'r4', confirm_requested: true }),
  inp({ si_item_id: 'r6', confirm_requested: true, confirm_reason: 'Custom wall, no cost entered' }),
], cfg);
const rvBy = (id: string) => rv.find((r) => r.siItemId === id);
check('reviewed price on a non-catalog line → REVIEWED_PRICE note',
  rvBy('r1')?.rule === 'REVIEWED_PRICE' && rvBy('r1')?.note === '[AR 12/01] Catalog price not found. Seth Powell priced at $48,000.00 from Absen quote Q-1182 on 12/02/26.',
  JSON.stringify(rvBy('r1')?.note));
check('reviewed price ≠ line cost → shows the difference',
  !!rvBy('r2')?.note?.includes('priced at $50,000.00 from ADI on 11/15/26. Line cost $52,000.00 (+$2,000.00 / +4.0%).'),
  JSON.stringify(rvBy('r2')?.note));
check('confirm request goes in front of the catalog note',
  rvBy('r3')?.rule === 'CONFIRM_PRICE' && !!rvBy('r3')?.note?.startsWith('[AR 12/01] Please confirm price: Almo pricing looks registered. Send the quote or vendor registration to Seth Powell. Almo $703.00 matches catalog.'),
  JSON.stringify(rvBy('r3')?.note));
check('confirm request alone on a non-catalog line',
  rvBy('r4')?.note === '[AR 12/01] Please confirm price. Send the quote or vendor registration to Seth Powell.', JSON.stringify(rvBy('r4')?.note));
check('reason ending in "?" keeps its question mark',
  applyReviewerInputs(runCatalogCheck([item({ SIItemId: 'r7', Manufacturer: 'Absen', Model: 'DVLED-Q', UnitCost: 10 })], catalog, vendors, cfg),
    [inp({ si_item_id: 'r7', confirm_requested: true, confirm_reason: 'Registered price?' })], cfg)[0]?.note
    === '[AR 12/01] Please confirm price: Registered price? Send the quote or vendor registration to Seth Powell. Not in the Project Tools catalog. Cost not verified.');
check('line with no input is untouched', rvBy('r5')?.note === null && rvBy('r5')?.rule === null);
check('confirm on a skipped line un-skips it', rvBy('r6')?.rule === 'CONFIRM_PRICE' && rvBy('r6')?.skipped === undefined, JSON.stringify(rvBy('r6')));
for (const r of rv) if (r.note) console.log(`    ${r.note}`);

console.log('\nApprovals');
const apItems = [
  item({ SIItemId: 'a1', UnitCost: 730, CustomField1: 'Almo 2/2026' }),                       // COST_MISMATCH, approved at 730
  item({ SIItemId: 'a2', UnitCost: 740, CustomField1: 'Almo 2/2026' }),                       // approved at 730, cost now 740
  item({ SIItemId: 'a3', Manufacturer: 'Absen', Model: 'ADI-ONLY', UnitCost: 1200 }),         // not in catalog, approved (ADI pricing)
  item({ SIItemId: 'a4', UnitCost: 730, CustomField1: 'Almo 2/2026' }),                       // approved + confirm → approval wins
];
const ap = applyReviewerInputs(runCatalogCheck(apItems, catalog, vendors, { ...cfg, noteNotInCatalog: false }), [
  inp({ si_item_id: 'a1', approved: true, approved_cost: 730 }),
  inp({ si_item_id: 'a2', approved: true, approved_cost: '730.00' }),
  inp({ si_item_id: 'a3', approved: true, approved_cost: 1200 }),
  inp({ si_item_id: 'a4', approved: true, approved_cost: 730, confirm_requested: true }),
], cfg);
const apBy = (id: string) => ap.find((r) => r.siItemId === id);
check('approved at the current cost → APPROVED, no note', apBy('a1')?.rule === 'APPROVED' && apBy('a1')?.note === null, JSON.stringify(apBy('a1')));
check('cost changed since approval → checked again, marked stale',
  apBy('a2')?.rule === 'COST_MISMATCH' && apBy('a2')?.approvalStale === true && !!apBy('a2')?.note, JSON.stringify(apBy('a2')));
check('not-in-catalog line can be approved', apBy('a3')?.rule === 'APPROVED' && apBy('a3')?.note === null);
check('approval wins over a confirm request', apBy('a4')?.rule === 'APPROVED' && apBy('a4')?.note === null);
check('approved line has no push target', apBy('a1')?.target === undefined);

console.log('\nNote prefix date (Eastern)');
check('7:30 pm Eastern on 12/02 (00:30 UTC 12/03) → [AR 12/02]', notePrefixFor(new Date('2026-12-03T00:30:00Z')) === '[AR 12/02]', notePrefixFor(new Date('2026-12-03T00:30:00Z')));
check('9 am Eastern on 12/03 → [AR 12/03]', notePrefixFor(new Date('2026-12-03T14:00:00Z')) === '[AR 12/03]');

console.log('\nPrice push targets');
const tBy = (id: string) => results.find((x) => x.siItemId === id);
check('CHEAPER_SOURCE → cheapest vendor cost + Priced From',
  tBy('b')?.target?.cost === 681.5 && tBy('b')?.target?.pricedFrom === 'Synnex', JSON.stringify(tBy('b')?.target));
check('COST_MISMATCH → own vendor catalog cost', tBy('c')?.target?.cost === 703 && tBy('c')?.target?.pricedFrom === 'Almo', JSON.stringify(tBy('c')?.target));
check('UNLISTED_VENDOR → cheapest vendor', tBy('e')?.target?.cost === 681.5, JSON.stringify(tBy('e')?.target));
check('blank Priced From, cost matches Almo, Synnex cheaper → push Synnex',
  tBy('g')?.target?.cost === 681.5 && tBy('g')?.target?.pricedFrom === 'Synnex', JSON.stringify(tBy('g')?.target));
check('COST_VS_CATALOG → catalog cost', tBy('k')?.target?.cost === 295.83, JSON.stringify(tBy('k')?.target));
check('correct line → no target', tBy('a')?.target === undefined);
check('not in catalog → no target', tBy('l')?.target === undefined);
check('priced after catalog → no target (line may be right)', mBy('m1')?.newerThanCatalog === true && mBy('m1')?.target === undefined);
check('vendor-row source is used for Priced From',
  mBy('m4')?.target?.pricedFrom === 'Synnex 11/30/2026' && mBy('m4')?.target?.cost === 1129, JSON.stringify(mBy('m4')?.target));
check('reviewed price → target is the reviewed cost + source/date',
  rvBy('r2')?.target?.cost === 50000 && rvBy('r2')?.target?.pricedFrom === 'ADI 11/15/26', JSON.stringify(rvBy('r2')?.target));
check('confirm request → no target', rvBy('r3')?.target === undefined && rvBy('r4')?.target === undefined);

// ── 3. Real-data smoke: /Pricing catalog export × saved D-Tools payloads ─────
const CAT = 'Pricing/DTools-Catalog-Update_Catalog_v1.csv';
const VEN = 'Pricing/DTools-Catalog-Update_Vendor-Pricing_v1.csv';
const PAYLOADS = ['Reference/ChathamCounty.json', 'Reference/ArizonaCountryClub.json', 'Reference/TestProject.json'];
if (existsSync(CAT) && existsSync(VEN)) {
  console.log('\nReal-data smoke (catalog export vs saved project payloads — prices are months apart, so expect notes)');
  const num = (s: string) => (s === '' || s == null ? null : Number(s));
  const keyOf = (m: string, mo: string) => `${m.trim().toLowerCase()}||${mo.trim().toLowerCase()}`;
  const realCatalog: CatalogProduct[] = [];
  const idByKey = new Map<string, string>();
  for (const r of parseCsv(readFileSync(CAT, 'utf8').replace(/^﻿/, ''))) {
    const id = `c${realCatalog.length}`;
    realCatalog.push({ id, manufacturer: r['manufacturer'], model_number: r['model'], part_number: r['part number'], aliases: r['aliases'], cost: num(r['unit cost']) });
    idByKey.set(keyOf(r['manufacturer'], r['model']), id);
  }
  const realVendors: VendorPrice[] = [];
  for (const r of parseCsv(readFileSync(VEN, 'utf8').replace(/^﻿/, ''))) {
    const id = idByKey.get(keyOf(r['manufacturer'], r['model']));
    if (id) realVendors.push({ product_id: id, vendor: r['vendor'], dealer_cost: num(r['dealer cost']), promo_cost: num(r['promo cost']), uom: r['uom'] });
  }
  console.log(`  catalog ${realCatalog.length} products, ${realVendors.length} vendor prices`);
  for (const path of PAYLOADS) {
    if (!existsSync(path)) continue;
    const d = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
    const items: DtoolsItem[] = (d.Project ?? d).Items ?? [];
    const res = runCatalogCheck(items, realCatalog, realVendors, { ...cfg, noteNotInCatalog: false });
    const tally = new Map<string, number>();
    for (const r of res) { const k = r.skipped ? `skipped: ${r.skipped}` : (r.rule ?? 'OK (no note)'); tally.set(k, (tally.get(k) ?? 0) + 1); }
    console.log(`  ${path}: ${res.length} product lines → ${[...tally.entries()].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    check(`  ${path}: every note fits a cell (< 400 chars)`, res.every((r) => !r.note || r.note.length < 400));
    if (process.argv.includes('--notes')) for (const r of res) if (r.note) console.log(`     ${r.model.padEnd(24)} ${r.note}`);
  }
} else {
  console.log('\n(Real-data smoke skipped — /Pricing exports not present.)');
}

console.log(failures ? `\n✖ ${failures} check(s) failed\n` : '\n✓ all checks passed\n');
process.exit(failures ? 1 : 0);

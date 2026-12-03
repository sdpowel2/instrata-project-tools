// Auto-Review: per-line catalog cost check for a D-Tools SI project.
//
// Pure module — no Deno / Supabase APIs — so the edge function and
// scripts/verify-catalog-check.mts run the exact same code.
//
// Input:  the un-aggregated D-Tools project items (every row carries SIItemId,
//         UnitCost, Model and Priced From in CustomField1) plus the matching
//         product_catalog rows and their product_vendor_pricing rows.
// Output: one result per product line. `note` is null when the line is correct
//         per the catalog — those lines get NO note, so the SI "Review" layout
//         only shows what needs attention.
//
// Outcomes (rule ids):
//   CHEAPER_SOURCE      Cost matches the Priced From vendor's catalog price, but
//                       another catalog vendor is cheaper.
//   COST_MISMATCH       Cost doesn't match the Priced From vendor's catalog price.
//   UNLISTED_VENDOR     Priced From is a vendor the catalog has no price from for
//                       this item (ADI, CDW, …), and a catalog vendor is cheaper.
//   MISSING_PRICED_FROM Priced From is blank (Purchasing relies on it).
//   COST_VS_CATALOG     Item has no vendor pricing rows; cost differs from the
//                       catalog's own cost.
//   NOT_IN_CATALOG      Model isn't in the Project Tools catalog.
//
// Every cost note ends with what Priced From should read, from the catalog
// price it was compared with: "... (-$32.50 / -5.6%) - Priced From: Biamp
// Systems 06/30/2026." When the line's own Priced From is the same vendor with
// a newer date than that catalog price, the note says so (`newerThanCatalog`).
//
// Matching a line to the catalog (in order): model = catalog model, line part
// number = catalog part / model, model = catalog part number, then model =
// catalog description for the same manufacturer (Biamp's SKU-numbered rows
// carry the model name in the description). Case and spacing are ignored.
//
// Reviewer inputs (applyReviewerInputs, from dtools_review_line_inputs):
//   REVIEWED_PRICE      Reviewer priced the line by hand; replaces the catalog note.
//   CONFIRM_PRICE       Reviewer asked the IC to confirm the price; goes in front
//                       of any other note on the line.
//   APPROVED            Reviewer approved the line as priced: no note (an earlier
//                       note is cleared). Lapses if the line's cost changes.

// ── Types ───────────────────────────────────────────────────────────────────

export interface DtoolsItem {
  SIItemId?: string | null;
  TypeId?: number | string;
  Manufacturer?: string | null;
  Model?: string | null;
  PartNumber?: string | null;
  Description?: string | null;
  UnitCost?: number | string | null;
  Quantity?: number | string | null;
  OrderUom?: string | null;
  IsOfe?: boolean | null;
  IsNonBillable?: boolean | null;
  LocationId?: string | null;
  CustomField1?: string | null;          // Priced From, e.g. "Almo 2-12-26"
  [key: string]: unknown;                // other CustomFieldN values
}

export interface CatalogProduct {
  id: string;
  manufacturer: string;
  model_number: string;
  part_number?: string | null;
  aliases?: string | null;               // manufacturer aliases, "; "-separated
  cost: number | null;
  unit_of_measure?: string | null;
  description?: string | null;           // Biamp SKU rows: the model name
  priced_from?: string | null;           // catalog's own price source, e.g. "Biamp Systems 06/30/2026"
  preferred_vendor?: string | null;
  price_date?: string | null;            // YYYY-MM-DD
}

export interface VendorPrice {
  product_id: string;
  vendor: string;                        // 'Almo', 'Synnex', 'Crestron Electronics', …
  dealer_cost: number | null;
  promo_cost: number | null;
  effective_cost?: number | null;        // least(dealer, promo) — recomputed if absent
  uom?: string | null;
  priced_from?: string | null;           // e.g. "Synnex 11/30/2026"
  price_date?: string | null;            // YYYY-MM-DD
}

export interface CheckConfig {
  /** A cost "matches" a catalog price within max(matchToleranceDollars, pct of that price). */
  matchTolerancePct: number;             // default 0.25 (%)
  matchToleranceDollars: number;         // default 0.01
  /** A cheaper vendor is only worth a note when it saves at least BOTH of these per unit. */
  cheaperMinPct: number;                 // default 1 (%)
  cheaperMinDollars: number;             // default 1.00
  /** Off by default: catalog coverage has gaps (QSC, JBL, …), and these notes would bury the actionable ones. */
  noteNotInCatalog: boolean;             // default false
  noteMissingPricedFrom: boolean;        // default true
  /** Extra vendor name equivalences, normalized both ways: { "exertis almo": "almo" }. */
  vendorAliases: Record<string, string>;
  /** Models skipped entirely (S&H, MISC, free items). Case-insensitive. */
  skipModels: string[];
  /** Manufacturers skipped entirely — internal line items (misc hardware, tariffs, services). */
  skipManufacturers: string[];
  /** Note prefix, e.g. "[AR 12/01]". Lets the writer recognise (and clear) its own notes. */
  notePrefix: string;
}

export const DEFAULT_CHECK_CONFIG: CheckConfig = {
  matchTolerancePct: 0.25,
  matchToleranceDollars: 0.01,
  cheaperMinPct: 1,
  cheaperMinDollars: 1,
  noteNotInCatalog: false,
  noteMissingPricedFrom: true,
  vendorAliases: {},
  skipModels: ['S&H', 'MISC', 'MHCC', 'MISCELLANEOUS'],
  skipManufacturers: ['Premiere'],
  notePrefix: '[AR]',
};

export type RuleId =
  | 'CHEAPER_SOURCE'
  | 'COST_MISMATCH'
  | 'UNLISTED_VENDOR'
  | 'MISSING_PRICED_FROM'
  | 'COST_VS_CATALOG'
  | 'NOT_IN_CATALOG'
  | 'REVIEWED_PRICE'     // reviewer entered a price + source (item not in catalog)
  | 'CONFIRM_PRICE'      // reviewer asked the IC to confirm the price
  | 'APPROVED';          // reviewer approved the line as priced (no note)

export interface LineResult {
  siItemId: string;
  model: string;
  manufacturer: string;
  unitCost: number | null;
  pricedFromRaw: string;
  pricedFromVendor: string | null;       // vendor part of Priced From, date stripped
  matchedVendor: string | null;          // catalog vendor it resolved to
  catalogProductId: string | null;
  cheapest: { vendor: string; cost: number; promo: boolean } | null;
  rule: RuleId | null;                   // null = correct, no note
  note: string | null;                   // full note text incl. prefix, or null
  skipped?: string;                      // why the line wasn't checked
  newerThanCatalog?: boolean;            // Priced From is the compared vendor, dated after its catalog price
  approvalStale?: boolean;               // approved earlier, but the cost has changed since
  target?: PriceTarget;                  // what a price push would set (absent = not pushable)
}

/**
 * What a price push would write for a flagged line: the catalog (or reviewed)
 * cost it was compared with, and the Priced From that goes with it. Lines with
 * no clear target get none: correct, approved, confirm-requested, not in the
 * catalog, or priced after the catalog (the line may be right and the catalog old).
 */
export interface PriceTarget {
  cost: number;
  pricedFrom: string | null;             // null = leave Priced From as it is
  reason: string;                        // shown in the confirm dialog
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'string' ? parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : null;
};

const money = (n: number) =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const signedMoney = (n: number) => `${n < 0 ? '-' : '+'}${money(Math.abs(n))}`;
const signedPct = (n: number) => `${n < 0 ? '-' : '+'}${Math.abs(n).toFixed(1)}%`;

/** Lowercase, keep letters/digits, collapse to space-separated words. */
export function normalizeVendor(s: string): string {
  return s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

// A price date anywhere in Priced From: M/D[/Y] or M/YYYY, separated by / - . or
// spaces ("Biamp 10 20 26", "Synnex 10 20 26 Per Pair"). It must stand alone
// (end of text, or a space / punctuation after it), so "2/2026" isn't read as 2/20.
const PF_MDY = /\(?\b(\d{1,2})[\/\-. ](\d{1,2})(?:[\/\-. ](\d{2,4}))?\)?(?=$|[\s,;:])/;
const PF_MY = /\(?\b(\d{1,2})[\/\-. ](\d{4})\)?(?=$|[\s,;:])/;

/** The first date in a Priced From value (full dates before month/year). */
const firstDate = (s: string) => PF_MDY.exec(s) ?? PF_MY.exec(s);

/**
 * The vendor in a Priced From value: the text before its date (or after it, if
 * the date comes first). No date: the whole value.
 *   "Almo 2-12-26" → "Almo", "Crestron 3/11/26" → "Crestron", "Biamp 10 20 26" → "Biamp",
 *   "Synnex 10 20 26 Per Pair" → "Synnex", "Legrand 2/2026" → "Legrand", "LEGRAND" → "LEGRAND"
 */
export function vendorFromPricedFrom(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const m = firstDate(s);
  if (!m) return s;
  const before = s.slice(0, m.index).trim();
  const after = s.slice(m.index + m[0].length).trim();
  return before || after || null;
}

/** The date in a Priced From value, as YYYY-MM-DD ("Biamp 10 20 26" → "2026-10-20"). */
export function dateFromPricedFrom(raw: string | null | undefined): string | null {
  const m = PF_MDY.exec(String(raw ?? '').trim());
  if (!m || !m[3]) return null;                       // month/day with no year can't be compared
  const [mo, d] = [Number(m[1]), Number(m[2])];
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "2026-06-30" → "06/30/2026" (string math, no timezone shifts). */
const isoToMdY = (iso: string | null | undefined) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? `${m[2]}/${m[3]}/${m[1]}` : null;
};

/** What Priced From should read for a catalog vendor price. */
function vendorSource(v: VendorPrice): string {
  const pf = (v.priced_from ?? '').trim();
  if (pf) return pf;
  const d = isoToMdY(v.price_date);
  return d ? `${v.vendor} ${d}` : v.vendor;
}

/** What Priced From should read for the catalog's own cost (no vendor rows), or null. */
function catalogSource(p: CatalogProduct): string | null {
  const pf = (p.priced_from ?? '').trim();
  if (pf) return pf;
  const vendor = (p.preferred_vendor ?? '').trim();
  if (!vendor) return null;
  const d = isoToMdY(p.price_date);
  return d ? `${vendor} ${d}` : vendor;
}

/** Case- and spacing-insensitive key for matching models, part numbers and descriptions. */
export const matchKey = (s: string | null | undefined) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Does the Priced From vendor name refer to this catalog vendor? */
export function vendorMatches(pricedFrom: string, catalogVendor: string, aliases: Record<string, string>): boolean {
  const resolve = (v: string) => {
    const n = normalizeVendor(v);
    return aliases[n] ?? n;
  };
  const a = resolve(pricedFrom);
  const b = resolve(catalogVendor);
  if (!a || !b) return false;
  if (a === b) return true;
  // Word-subset match: "crestron" ⊂ "crestron electronics", "almo" ⊂ "exertis almo",
  // "legrand" ⊂ "legrand av". Require the shorter side to be a whole word set.
  const wa = a.split(' ');
  const wb = b.split(' ');
  const [short, long] = wa.length <= wb.length ? [wa, new Set(wb)] : [wb, new Set(wa)];
  return short.every((w) => long.has(w));
}

function effective(v: VendorPrice): number | null {
  const e = toNum(v.effective_cost);
  if (e !== null) return e;
  const d = toNum(v.dealer_cost);
  const p = toNum(v.promo_cost);
  if (d === null) return p;
  if (p === null) return d;
  return Math.min(d, p);
}

// ── Main ────────────────────────────────────────────────────────────────────

export function runCatalogCheck(
  items: DtoolsItem[],
  catalog: CatalogProduct[],
  vendorPricing: VendorPrice[],
  cfg: CheckConfig = DEFAULT_CHECK_CONFIG,
): LineResult[] {
  const aliases = Object.fromEntries(
    Object.entries(cfg.vendorAliases).map(([k, v]) => [normalizeVendor(k), normalizeVendor(v)]),
  );
  const skip = new Set(cfg.skipModels.map((m) => m.trim().toLowerCase()));
  const skipMfr = new Set(cfg.skipManufacturers.map((m) => normalizeVendor(m)));
  // Same misc detection as reviewEngine.isMiscItem (model or description).
  const isMisc = (model: string, desc: string) =>
    /\bmisc(ellaneous)?\b.*\b(hardware|cables?|connectors?)\b/i.test(`${model} ${desc}`);

  // Catalog index: model / part / description → products (several manufacturers can share a model).
  const byModel = new Map<string, CatalogProduct[]>();
  const byPart = new Map<string, CatalogProduct[]>();
  const byDesc = new Map<string, CatalogProduct[]>();
  const add = (map: Map<string, CatalogProduct[]>, key: string, p: CatalogProduct) => {
    if (key) map.set(key, [...(map.get(key) ?? []), p]);
  };
  for (const p of catalog) {
    add(byModel, matchKey(p.model_number), p);
    add(byPart, matchKey(p.part_number), p);
    add(byDesc, matchKey(p.description), p);
  }
  const sameMfr = (c: CatalogProduct, manufacturer: string) => {
    const mfr = normalizeVendor(manufacturer);
    return normalizeVendor(c.manufacturer) === mfr ||
      (c.aliases ?? '').split(';').some((a) => normalizeVendor(a) === mfr);
  };
  const vendorsByProduct = new Map<string, VendorPrice[]>();
  for (const v of vendorPricing) {
    vendorsByProduct.set(v.product_id, [...(vendorsByProduct.get(v.product_id) ?? []), v]);
  }

  const within = (a: number, b: number) =>
    Math.abs(a - b) <= Math.max(cfg.matchToleranceDollars, Math.abs(b) * (cfg.matchTolerancePct / 100));
  const worthIt = (cost: number, cheaper: number) => {
    const save = cost - cheaper;
    return save >= cfg.cheaperMinDollars && cost > 0 && (save / cost) * 100 >= cfg.cheaperMinPct;
  };
  const note = (text: string) => `${cfg.notePrefix} ${text}`.trim();

  const results: LineResult[] = [];

  for (const it of items) {
    if (Number(it.TypeId) !== 1) continue;            // products only
    const siItemId = String(it.SIItemId ?? '').trim();
    if (!siItemId) continue;                          // calculated rows can't take notes
    const model = String(it.Model ?? '').trim();
    const manufacturer = String(it.Manufacturer ?? '').trim();
    const unitCost = toNum(it.UnitCost);
    const pricedFromRaw = String(it.CustomField1 ?? '').trim();
    const pricedFromVendor = vendorFromPricedFrom(pricedFromRaw);

    const base: LineResult = {
      siItemId, model, manufacturer, unitCost, pricedFromRaw, pricedFromVendor,
      matchedVendor: null, catalogProductId: null, cheapest: null, rule: null, note: null,
    };

    if (it.IsOfe) { results.push({ ...base, skipped: 'owner furnished' }); continue; }
    if (it.IsNonBillable) { results.push({ ...base, skipped: 'non-billable' }); continue; }
    if (skip.has(model.toLowerCase())) { results.push({ ...base, skipped: 'skip list' }); continue; }
    if (skipMfr.has(normalizeVendor(manufacturer))) { results.push({ ...base, skipped: 'internal manufacturer' }); continue; }
    if (isMisc(model, String(it.Description ?? ''))) { results.push({ ...base, skipped: 'misc item' }); continue; }
    if (unitCost === null || unitCost <= 0) { results.push({ ...base, skipped: 'no unit cost' }); continue; }

    // ── Resolve the catalog product (case and spacing ignored) ──
    const mk = matchKey(model);
    const pk = matchKey(it.PartNumber);
    let candidates = byModel.get(mk) ?? [];
    if (candidates.length === 0 && pk) candidates = byPart.get(pk) ?? byModel.get(pk) ?? [];
    if (candidates.length === 0 && mk) candidates = byPart.get(mk) ?? [];
    // Last resort: the catalog row's description is the model name (Biamp's SKU-numbered
    // rows, e.g. 920-00438-00001 "AMP-A460H"). Only trusted for the same manufacturer.
    if (candidates.length === 0 && mk) candidates = (byDesc.get(mk) ?? []).filter((c) => sameMfr(c, manufacturer));
    if (candidates.length > 1) {
      const narrowed = candidates.filter((c) => sameMfr(c, manufacturer));
      if (narrowed.length > 0) candidates = narrowed;
    }
    const product = candidates[0];

    if (!product) {
      results.push({
        ...base,
        rule: cfg.noteNotInCatalog ? 'NOT_IN_CATALOG' : null,
        note: cfg.noteNotInCatalog ? note('Not in the Project Tools catalog. Cost not verified.') : null,
      });
      continue;
    }
    base.catalogProductId = product.id;

    // ── Vendor prices for this product (same UOM when both sides state one) ──
    const lineUom = String(it.OrderUom ?? '').trim().toLowerCase();
    const vendors = (vendorsByProduct.get(product.id) ?? [])
      .map((v) => ({ v, cost: effective(v) }))
      .filter((x): x is { v: VendorPrice; cost: number } => x.cost !== null && x.cost > 0)
      .filter(({ v }) => !lineUom || !v.uom || v.uom.trim().toLowerCase() === lineUom);

    // The line's own Priced From date, for "newer than the catalog" (null when it has no year).
    const pfDate = dateFromPricedFrom(pricedFromRaw);
    const newerThan = (catalogDate: string | null | undefined) =>
      !!pfDate && !!catalogDate && pfDate > String(catalogDate).slice(0, 10);
    const newerText = ` Line priced ${isoToMdY(pfDate)}, newer than this catalog price.`;
    const variance = (cost: number, ref: number) => {
      const d = cost - ref;
      return `${signedMoney(d)} / ${signedPct((d / ref) * 100)}`;
    };

    if (vendors.length === 0) {
      // No per-vendor pricing — fall back to the catalog's own cost.
      const catCost = toNum(product.cost);
      if (catCost !== null && catCost > 0 && !within(unitCost, catCost)) {
        const src = catalogSource(product);
        const sameVendor = !!pricedFromVendor && !!product.preferred_vendor &&
          vendorMatches(pricedFromVendor, product.preferred_vendor, aliases);
        const newer = sameVendor && newerThan(product.price_date);
        let text = `Cost ${money(unitCost)} vs catalog ${money(catCost)} (${variance(unitCost, catCost)})` +
          `${src ? ` - Priced From: ${src}` : ''}.`;
        if (newer) text += newerText;
        results.push({
          ...base, rule: 'COST_VS_CATALOG', note: note(text), newerThanCatalog: newer || undefined,
          target: newer ? undefined : { cost: catCost, pricedFrom: src, reason: 'Catalog cost' },
        });
      } else {
        results.push(base);
      }
      continue;
    }

    vendors.sort((a, b) => a.cost - b.cost);
    const best = vendors[0];
    const cheapest = {
      vendor: best.v.vendor,
      cost: best.cost,
      promo: toNum(best.v.promo_cost) !== null && best.cost === toNum(best.v.promo_cost),
    };
    base.cheapest = cheapest;
    const cheapestLabel = `${cheapest.vendor} ${money(cheapest.cost)}${cheapest.promo ? ' (promo)' : ''}`;
    const bestSource = ` - Priced From: ${vendorSource(best.v)}`;
    const savings = (from: number) => {
      const d = cheapest.cost - from;
      return `${signedMoney(d)} / ${signedPct((d / from) * 100)}`;
    };

    // ── Blank Priced From ──
    if (!pricedFromVendor) {
      const matchesSome = vendors.find(({ v }) => {
        const d = toNum(v.dealer_cost); const p = toNum(v.promo_cost);
        return (d !== null && within(unitCost, d)) || (p !== null && within(unitCost, p));
      });
      const cheaper = worthIt(unitCost, cheapest.cost);
      if (!cfg.noteMissingPricedFrom && !cheaper) { results.push(base); continue; }
      let text = 'Priced From is blank.';
      if (matchesSome) {
        text += ` Cost ${money(unitCost)} matches ${matchesSome.v.vendor} - Priced From: ${vendorSource(matchesSome.v)}.`;
        if (cheaper) text += ` Cheapest: ${cheapestLabel} (${savings(unitCost)})${bestSource}.`;
      } else {
        // Matches no vendor: always show the catalog price, whether the line is above or below it.
        text += ` Cost ${money(unitCost)} vs catalog ${cheapestLabel} (${variance(unitCost, cheapest.cost)})${bestSource}.`;
      }
      // Push: the cheapest vendor when it's worth it, otherwise just fill in the matching vendor.
      const pick = cheaper || !matchesSome ? best : matchesSome;
      results.push({
        ...base,
        matchedVendor: matchesSome?.v.vendor ?? null,
        rule: cfg.noteMissingPricedFrom ? 'MISSING_PRICED_FROM' : 'CHEAPER_SOURCE',
        note: note(text),
        target: {
          cost: pick === matchesSome ? unitCost : pick.cost,
          pricedFrom: vendorSource(pick.v),
          reason: pick === matchesSome ? `Fill in Priced From (${pick.v.vendor})` : `Cheapest catalog vendor (${pick.v.vendor})`,
        },
      });
      continue;
    }

    // ── Priced From names a vendor ──
    const own = vendors.find(({ v }) => vendorMatches(pricedFromVendor, v.vendor, aliases));

    if (!own) {
      // Bought from a vendor the catalog has no price from for this item.
      if (worthIt(unitCost, cheapest.cost)) {
        results.push({
          ...base, rule: 'UNLISTED_VENDOR',
          note: note(`Priced from ${pricedFromVendor} at ${money(unitCost)}. Cheaper in catalog: ${cheapestLabel} (${savings(unitCost)})${bestSource}.`),
          target: { cost: cheapest.cost, pricedFrom: vendorSource(best.v), reason: `Cheapest catalog vendor (${cheapest.vendor})` },
        });
      } else {
        results.push(base);
      }
      continue;
    }

    base.matchedVendor = own.v.vendor;
    const ownDealer = toNum(own.v.dealer_cost);
    const ownPromo = toNum(own.v.promo_cost);
    const matchesOwn =
      (ownDealer !== null && within(unitCost, ownDealer)) || (ownPromo !== null && within(unitCost, ownPromo));
    const cheaperElsewhere = cheapest.vendor !== own.v.vendor && worthIt(unitCost, cheapest.cost);

    if (matchesOwn) {
      if (cheaperElsewhere) {
        results.push({
          ...base, rule: 'CHEAPER_SOURCE',
          note: note(`${own.v.vendor} ${money(unitCost)} matches catalog. Cheaper: ${cheapestLabel} (${savings(unitCost)})${bestSource}.`),
          target: { cost: cheapest.cost, pricedFrom: vendorSource(best.v), reason: `Cheapest catalog vendor (${cheapest.vendor})` },
        });
      } else {
        results.push(base);                               // correct — no note
      }
      continue;
    }

    // Cost doesn't match the Priced From vendor's catalog price.
    const newer = newerThan(own.v.price_date);
    let text = `Cost ${money(unitCost)} vs ${own.v.vendor} catalog ${money(own.cost)} (${variance(unitCost, own.cost)})` +
      ` - Priced From: ${vendorSource(own.v)}.`;
    if (newer) text += newerText;
    if (cheapest.vendor !== own.v.vendor && worthIt(Math.min(unitCost, own.cost), cheapest.cost)) {
      text += ` Cheapest: ${cheapestLabel}${bestSource}.`;
    }
    results.push({
      ...base, rule: 'COST_MISMATCH', note: note(text), newerThanCatalog: newer || undefined,
      // Push the Priced From vendor's own catalog price (same vendor, corrected cost).
      target: newer ? undefined : { cost: own.cost, pricedFrom: vendorSource(own.v), reason: `${own.v.vendor} catalog price` },
    });
  }

  return results;
}

/** Note prefix for a review run on a given date, e.g. "[AR 12/01]". */
export function notePrefixFor(date: Date, timeZone = 'America/New_York'): string {
  // Eastern date, not the server's (UTC): an evening run must not be dated tomorrow.
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit' }).formatToParts(date);
  const mm = parts.find((p) => p.type === 'month')?.value ?? '';
  const dd = parts.find((p) => p.type === 'day')?.value ?? '';
  return `[AR ${mm}/${dd}]`;
}

/** True when a custom-field value was written by Auto-Review (safe to overwrite or clear). */
export function isAutoReviewNote(value: unknown): boolean {
  return typeof value === 'string' && /^\[AR\b/.test(value.trim());
}

// ── Reviewer inputs ─────────────────────────────────────────────────────────

export interface ReviewerInput {
  si_item_id: string;
  reviewed_cost: number | string | null;
  reviewed_source: string | null;
  reviewed_on: string | null;            // YYYY-MM-DD
  confirm_requested: boolean | null;
  confirm_reason: string | null;
  reviewer_name: string | null;
  approved?: boolean | null;             // reviewer approved the line as priced
  approved_cost?: number | string | null; // the line's unit cost when approved
}

/** "2026-12-02" → "12/02/26" (string math, no timezone shifts). */
function shortDate(iso: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? `${m[2]}/${m[3]}/${m[1].slice(2)}` : null;
}

/**
 * Merge reviewer inputs into check results. An approval (at the line's current
 * cost) means "priced correctly": no note, and any earlier note is cleared. If
 * the cost has changed since, the approval lapses and the line is checked as
 * usual (`approvalStale`). Otherwise a reviewed price replaces the catalog
 * note, and a confirm request goes in front of whatever note the line has.
 * Applies to skipped lines too (e.g. a custom item with no cost), which then
 * count as checked.
 */
export function applyReviewerInputs(
  results: LineResult[],
  inputs: ReviewerInput[],
  cfg: CheckConfig = DEFAULT_CHECK_CONFIG,
): LineResult[] {
  const byId = new Map(inputs.map((i) => [String(i.si_item_id), i]));
  const within = (a: number, b: number) =>
    Math.abs(a - b) <= Math.max(cfg.matchToleranceDollars, Math.abs(b) * (cfg.matchTolerancePct / 100));
  const strip = (n: string | null) => (n ?? '').replace(/^\[AR[^\]]*\]\s*/, '').trim();

  return results.map((r) => {
    const input = byId.get(r.siItemId);
    if (!input) return r;

    let approvalStale: true | undefined;
    if (input.approved) {
      const at = toNum(input.approved_cost);
      const sameCost = at === null ? r.unitCost === null : r.unitCost !== null && within(r.unitCost, at);
      if (sameCost) return { ...r, skipped: undefined, rule: 'APPROVED', note: null, target: undefined };
      approvalStale = true;                            // cost changed since approval: check it again
    }

    const name = (input.reviewer_name ?? '').trim() || 'Reviewer';
    const reviewed = toNum(input.reviewed_cost);
    let body = strip(r.note);
    let rule = r.rule;
    let target = r.target;

    if (reviewed !== null) {
      const source = (input.reviewed_source ?? '').trim();
      const date = shortDate(input.reviewed_on);
      body = `${r.catalogProductId ? 'Reviewed price:' : 'Catalog price not found.'} ${name} priced at ${money(reviewed)}` +
        `${source ? ` from ${source}` : ''}${date ? ` on ${date}` : ''}.`;
      if (r.unitCost !== null && r.unitCost > 0 && !within(r.unitCost, reviewed)) {
        const d = r.unitCost - reviewed;
        body += ` Line cost ${money(r.unitCost)} (${signedMoney(d)}` +
          `${reviewed > 0 ? ` / ${signedPct((d / reviewed) * 100)}` : ''}).`;
      }
      rule = 'REVIEWED_PRICE';
      target = {
        cost: reviewed,
        pricedFrom: [source, date].filter(Boolean).join(' ') || null,
        reason: `Reviewed price (${name})`,
      };
    }

    if (input.confirm_requested) {
      const reason = (input.confirm_reason ?? '').trim().replace(/[.\s]+$/, '');
      const end = /[?!]$/.test(reason) ? '' : '.';     // "registered?" stays a question
      const ask = `Please confirm price${reason ? `: ${reason}` : ''}${end} Send the quote or vendor registration to ${name}.`;
      body = body ? `${ask} ${body}` : ask;
      rule = 'CONFIRM_PRICE';
      target = undefined;                              // waiting on the IC: nothing to push
    }

    if (rule === r.rule && body === strip(r.note)) return approvalStale ? { ...r, approvalStale } : r;
    return { ...r, skipped: undefined, rule, note: `${cfg.notePrefix} ${body}`.trim(), approvalStale, target };
  });
}

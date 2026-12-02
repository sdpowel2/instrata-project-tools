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
// Reviewer inputs (applyReviewerInputs, from dtools_review_line_inputs):
//   REVIEWED_PRICE      Reviewer priced the line by hand; replaces the catalog note.
//   CONFIRM_PRICE       Reviewer asked the IC to confirm the price; goes in front
//                       of any other note on the line.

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
}

export interface VendorPrice {
  product_id: string;
  vendor: string;                        // 'Almo', 'Synnex', 'Crestron Electronics', …
  dealer_cost: number | null;
  promo_cost: number | null;
  effective_cost?: number | null;        // least(dealer, promo) — recomputed if absent
  uom?: string | null;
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
  | 'CONFIRM_PRICE';     // reviewer asked the IC to confirm the price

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

/**
 * Strip a trailing price date from a Priced From value.
 *   "Almo 2-12-26" → "Almo", "Crestron 3/11/26" → "Crestron",
 *   "Legrand 2/2026" → "Legrand", "Almo 11/30/2026" → "Almo", "LEGRAND" → "LEGRAND"
 */
export function vendorFromPricedFrom(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const stripped = s
    .replace(/\s*\(?\b\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?\)?\s*$/, '') // M/D[/Y]
    .replace(/\s*\(?\b\d{1,2}[\/\-.]\d{4}\)?\s*$/, '')                    // M/YYYY
    .trim();
  return stripped || null;
}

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

  // Catalog index: model → products (several manufacturers can share a model).
  const byModel = new Map<string, CatalogProduct[]>();
  const byPart = new Map<string, CatalogProduct[]>();
  for (const p of catalog) {
    const m = p.model_number.trim().toLowerCase();
    byModel.set(m, [...(byModel.get(m) ?? []), p]);
    const pn = (p.part_number ?? '').trim().toLowerCase();
    if (pn) byPart.set(pn, [...(byPart.get(pn) ?? []), p]);
  }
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

    // ── Resolve the catalog product ──
    let candidates = byModel.get(model.toLowerCase()) ?? [];
    if (candidates.length === 0) {
      const pn = String(it.PartNumber ?? '').trim().toLowerCase();
      if (pn) candidates = byPart.get(pn) ?? byModel.get(pn) ?? [];
    }
    if (candidates.length > 1) {
      const mfr = normalizeVendor(manufacturer);
      const narrowed = candidates.filter((c) =>
        normalizeVendor(c.manufacturer) === mfr ||
        (c.aliases ?? '').split(';').some((a) => normalizeVendor(a) === mfr),
      );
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

    if (vendors.length === 0) {
      // No per-vendor pricing — fall back to the catalog's own cost.
      const catCost = toNum(product.cost);
      if (catCost !== null && catCost > 0 && !within(unitCost, catCost)) {
        const d = unitCost - catCost;
        results.push({
          ...base, rule: 'COST_VS_CATALOG',
          note: note(`Cost ${money(unitCost)} vs catalog ${money(catCost)} (${signedMoney(d)} / ${signedPct((d / catCost) * 100)}).`),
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
        text += ` Cost ${money(unitCost)} matches ${matchesSome.v.vendor}.`;
        if (cheaper) text += ` Cheapest: ${cheapestLabel} (${savings(unitCost)}).`;
      } else {
        // Matches no vendor: always show the catalog price, whether the line is above or below it.
        const d = unitCost - cheapest.cost;
        text += ` Cost ${money(unitCost)} vs catalog ${cheapestLabel} (${signedMoney(d)} / ${signedPct((d / cheapest.cost) * 100)}).`;
      }
      results.push({
        ...base,
        matchedVendor: matchesSome?.v.vendor ?? null,
        rule: cfg.noteMissingPricedFrom ? 'MISSING_PRICED_FROM' : 'CHEAPER_SOURCE',
        note: note(text),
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
          note: note(`Priced from ${pricedFromVendor} at ${money(unitCost)}. Cheaper in catalog: ${cheapestLabel} (${savings(unitCost)}).`),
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
          note: note(`${own.v.vendor} ${money(unitCost)} matches catalog. Cheaper: ${cheapestLabel} (${savings(unitCost)}).`),
        });
      } else {
        results.push(base);                               // correct — no note
      }
      continue;
    }

    // Cost doesn't match the Priced From vendor's catalog price.
    const d = unitCost - own.cost;
    let text = `Cost ${money(unitCost)} vs ${own.v.vendor} catalog ${money(own.cost)} (${signedMoney(d)} / ${signedPct((d / own.cost) * 100)}).`;
    if (cheapest.vendor !== own.v.vendor && worthIt(Math.min(unitCost, own.cost), cheapest.cost)) {
      text += ` Cheapest: ${cheapestLabel}.`;
    }
    results.push({ ...base, rule: 'COST_MISMATCH', note: note(text) });
  }

  return results;
}

/** Note prefix for a review run on a given date, e.g. "[AR 12/01]". */
export function notePrefixFor(date: Date): string {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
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
}

/** "2026-12-02" → "12/02/26" (string math, no timezone shifts). */
function shortDate(iso: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? `${m[2]}/${m[3]}/${m[1].slice(2)}` : null;
}

/**
 * Merge reviewer inputs into check results. A reviewed price replaces the
 * catalog note; a confirm request goes in front of whatever note the line has.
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
    const name = (input.reviewer_name ?? '').trim() || 'Reviewer';
    const reviewed = toNum(input.reviewed_cost);
    let body = strip(r.note);
    let rule = r.rule;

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
    }

    if (input.confirm_requested) {
      const reason = (input.confirm_reason ?? '').trim().replace(/[.\s]+$/, '');
      const end = /[?!]$/.test(reason) ? '' : '.';     // "registered?" stays a question
      const ask = `Please confirm price${reason ? `: ${reason}` : ''}${end} Send the quote or vendor registration to ${name}.`;
      body = body ? `${ask} ${body}` : ask;
      rule = 'CONFIRM_PRICE';
    }

    if (rule === r.rule && body === strip(r.note)) return r;
    return { ...r, skipped: undefined, rule, note: `${cfg.notePrefix} ${body}`.trim() };
  });
}

// Pure matching + batching logic for vendor-price-sync (no I/O, no Deno).
// Verified by scripts/verify-vendor-matching.mts.

import type { LookupItem, VendorQuote } from './connectors/types.ts';

/** One row from public.vendor_next_work(). */
export interface WorkItem {
  product_id: string;
  manufacturer: string;
  model_number: string;
  part_number: string | null;
  vendor_part_number: string | null;
  map_status: string | null;
  vendor_sku: string | null;
  mfg_code: string | null;
  match_method: string | null;
  skip: boolean;
}

/** Vendor mfg code → catalog manufacturer keys it is known to belong to. */
export type MfgCodeIndex = Map<string, Set<string>>;

export type StatusClass = 'active' | 'not_found' | 'not_authorized' | 'discontinued' | 'inactive';

export type MatchResult =
  | { kind: 'matched'; quote: VendorQuote; learn: boolean }
  | { kind: 'ambiguous'; candidates: VendorQuote[] }
  | { kind: 'not_found' };

export const normMfr = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export const normPn = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Part number to look a product up by: the vendor's part number, else model, else part number. */
export function lookupPn(w: WorkItem): string {
  return (w.vendor_part_number || w.model_number || w.part_number || '').trim();
}

export function classifyStatus(status: string): StatusClass {
  const s = status.trim().toLowerCase();
  if (s === 'active' || s.startsWith('active-')) return 'active';
  if (s.startsWith('not found')) return 'not_found';
  if (s.startsWith('not authorized')) return 'not_authorized';
  if (s.startsWith('discontinued')) return 'discontinued';
  return 'inactive';
}

/** Items that already have a vendor SKU are priced by SKU; the rest are looked up by part number. */
export function splitWork(items: WorkItem[]) {
  const bySku: WorkItem[] = [];
  const byPn: WorkItem[] = [];
  const skipped: WorkItem[] = [];
  for (const w of items) {
    if (w.skip) skipped.push(w);
    else if (w.vendor_sku) bySku.push(w);
    else if (lookupPn(w)) byPn.push(w);
    else skipped.push(w);
  }
  return { bySku, byPn, skipped };
}

export function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Part-number batches with no repeated part number inside a batch: the vendor
 * de-duplicates repeats, so two catalog products sharing a part number
 * (different manufacturers) must go in different requests.
 */
/**
 * Part numbers likely to be rejected by a vendor API (spaces, odd characters:
 * often a description typed into the part-number field). They are batched
 * apart, in small batches, so one bad value can't fail a batch of good ones.
 */
export const SUSPECT_BATCH_SIZE = 5;
export const isSuspectPn = (pn: string) => /\s/.test(pn) || /[^A-Za-z0-9._\-/#+]/.test(pn);

/** PN lookup batches: clean part numbers first, then suspect ones in small batches. */
export function planPnBatches(items: WorkItem[], size: number): WorkItem[][] {
  const clean = items.filter((w) => !isSuspectPn(lookupPn(w)));
  const suspect = items.filter((w) => isSuspectPn(lookupPn(w)));
  return [...packPnBatches(clean, size), ...packPnBatches(suspect, Math.min(size, SUSPECT_BATCH_SIZE))];
}

/**
 * Look items up; when the vendor rejects the whole request because of a bad
 * item, split the batch in half and retry each half, down to single items.
 * A single rejected item comes back as a "Not found" quote, so the run carries on.
 */
export async function lookupIsolatingRejects(
  items: LookupItem[],
  call: (items: LookupItem[]) => Promise<VendorQuote[]>,
  isRejection: (e: unknown) => boolean,
): Promise<VendorQuote[]> {
  try {
    return await call(items);
  } catch (e) {
    if (!isRejection(e) || items.length === 0) throw e;
    if (items.length === 1) {
      const i = items[0];
      return [{
        line: i.line, sku: null, mfgPN: i.mfgPN ?? null, mfgCode: null,
        status: 'Not found (rejected by vendor)', description: (e as Error).message,
        price: null, msrp: null, qty: null,
      }];
    }
    const mid = Math.ceil(items.length / 2);
    const left = await lookupIsolatingRejects(items.slice(0, mid), call, isRejection);
    const right = await lookupIsolatingRejects(items.slice(mid), call, isRejection);
    return [...left, ...right];
  }
}

function packPnBatches(items: WorkItem[], size: number): WorkItem[][] {
  const batches: { items: WorkItem[]; pns: Set<string> }[] = [];
  for (const w of items) {
    const pn = normPn(lookupPn(w));
    let target = batches.find((b) => b.items.length < size && !b.pns.has(pn));
    if (!target) { target = { items: [], pns: new Set() }; batches.push(target); }
    target.items.push(w);
    target.pns.add(pn);
  }
  return batches.map((b) => b.items);
}

export function toLookupItems(batch: WorkItem[], by: 'sku' | 'pn'): LookupItem[] {
  return batch.map((w, i) => (by === 'sku' ? { line: i + 1, sku: w.vendor_sku! } : { line: i + 1, mfgPN: lookupPn(w) }));
}

/**
 * Group result lines back onto request lines. A part number can expand into
 * several result lines; any line number we didn't send is attached by part number.
 */
export function groupByLine(items: LookupItem[], quotes: VendorQuote[]): Map<number, VendorQuote[]> {
  const out = new Map<number, VendorQuote[]>(items.map((i) => [i.line, []]));
  const byPn = new Map<string, number>();
  const bySku = new Map<string, number>();
  for (const i of items) {
    if (i.mfgPN) byPn.set(normPn(i.mfgPN), i.line);
    if (i.sku) bySku.set(i.sku, i.line);
  }
  for (const q of quotes) {
    let line = out.has(q.line) ? q.line : undefined;
    if (line === undefined && q.sku && bySku.has(q.sku)) line = bySku.get(q.sku);
    if (line === undefined && q.mfgPN) line = byPn.get(normPn(q.mfgPN));
    if (line !== undefined) out.get(line)!.push(q);
  }
  return out;
}

/**
 * Pick the vendor SKU for a catalog product from a part-number lookup.
 *
 *  - Codes already known to belong to this manufacturer win.
 *  - Codes known to belong to a *different* manufacturer are never picked
 *    automatically (part-number collisions, e.g. "560").
 *  - Otherwise a single candidate whose part number matches exactly is picked
 *    and its code learned.
 *  - Anything else is ambiguous and goes to an admin.
 */
export function resolveMatch(w: WorkItem, quotes: VendorQuote[], codes: MfgCodeIndex): MatchResult {
  const real = quotes.filter((q) => q.sku && classifyStatus(q.status) !== 'not_found');
  if (real.length === 0) return { kind: 'not_found' };

  const mfr = normMfr(w.manufacturer);
  const pn = normPn(lookupPn(w));
  const exact = (q: VendorQuote) => normPn(q.mfgPN) === pn;
  const known = (q: VendorQuote) => (q.mfgCode ? codes.get(q.mfgCode) : undefined);

  const ours = real.filter((q) => known(q)?.has(mfr));
  if (ours.length === 1) return { kind: 'matched', quote: ours[0], learn: false };
  if (ours.length > 1) {
    const ex = ours.filter(exact);
    return ex.length === 1 ? { kind: 'matched', quote: ex[0], learn: false } : { kind: 'ambiguous', candidates: ours };
  }

  const unknown = real.filter((q) => !known(q));
  const exactUnknown = unknown.filter(exact);
  if (exactUnknown.length === 1) return { kind: 'matched', quote: exactUnknown[0], learn: true };
  return { kind: 'ambiguous', candidates: real };
}

/** Map-row status for a matched/priced quote. */
export function mapStatusFor(q: VendorQuote): 'matched' | 'not_authorized' | 'discontinued' | 'inactive' | 'not_found' {
  const c = classifyStatus(q.status);
  return c === 'active' ? 'matched' : c;
}

/** Trim a candidate list for storage (ambiguous rows). */
export function candidateSummary(qs: VendorQuote[]) {
  return qs.slice(0, 10).map((q) => ({
    sku: q.sku, mfgPN: q.mfgPN, mfgCode: q.mfgCode, description: q.description, status: q.status, price: q.price,
  }));
}

// Auto-Review → D-Tools review notes.
//
// Runs the per-line catalog cost check (catalogCheck.ts) against the LIVE
// D-Tools project and writes each line's finding into a dedicated line-item
// custom field in SI (the "Review Notes" column in the SI Review layout).
// Lines that are correct per the catalog get no note; notes Auto-Review wrote
// earlier are cleared once the line is fixed.
//
// Only the custom field is sent (UpdateProjectItemFieldIds [100 + N]); cost,
// price and quantity are never touched. SI applies the update the next time
// someone checks the project out (findings in
// Product Spec/dtools-price-pushback-feasibility.md).
//
// POST body:
//   { projectId, action?: 'run' | 'status', send?: boolean, stream?: boolean }
//   run (default): check + compute writes. send=true publishes them (admin only);
//                  otherwise it's a dry run that returns what would be written.
//                  stream=true answers with NDJSON instead of one JSON body:
//                  {type:'stage', stage, status:'start'|'done', detail?, ms?} lines
//                  as each step runs, then {type:'result', data} or {type:'error', error}.
//                  Every run response carries `timings` (ms per stage). Each line
//                  carries `change` (what a send does to its field) and
//                  `previousNote`; a send stores the whole review in the push's
//                  `snapshot` column, which the page's review history reads.
//   status:        refresh the D-Tools message status of every pending push
//                  (most recent 10) and return the latest push.
//   push_prices:   { siItemIds } — set those lines' UnitCost (field 13) and Priced
//                  From (CF1, field 101) to the check's target, with a trace note
//                  in the notes field. Only users on the `dtools_price_push_users`
//                  allow-list (review_config) who are also admins. The target is
//                  recomputed here from the live project; the client only picks lines.
//   undo_price_push: { pushId } — send a price push's "before" cost and Priced
//                  From back, with a note saying it was undone.
// Sell price (UnitPrice) is never sent. Lines with a price push still pending in
// D-Tools are left out of note sends and new pushes until SI applies it.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  runCatalogCheck, applyReviewerInputs, notePrefixFor, isAutoReviewNote, DEFAULT_CHECK_CONFIG,
  type CatalogProduct, type CheckConfig, type DtoolsItem, type ReviewerInput, type VendorPrice, type LineResult,
} from './catalogCheck.ts';

const DTOOLS_BASE = 'https://api.d-tools.com/SI';
// SI Review layout's "Review Notes" column: Custom Field 14 (long text), API field id 114.
const DEFAULT_NOTES_FIELD = 14;
// Writable text custom fields for notes. CF1 is deliberately absent: it holds
// Priced From (read by this check and by Purchasing). Only an allow-listed price
// push writes CF1, always together with the cost it describes.
const TEXT_FIELDS = new Set<number>([
  2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18,
  ...Array.from({ length: 27 }, (_, i) => 23 + i), // 23–49
  ...Array.from({ length: 9 }, (_, i) => 59 + i),  // 59–67
]);
const MESSAGE_STATUS: Record<number, string> = { 1: 'pending', 2: 'imported', 3: 'failed' };
const FIELD_UNIT_COST = 13;          // UpdateProjectItemFieldIds: UnitCost
const FIELD_PRICED_FROM = 101;       // Custom Field 1 (Priced From)
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const PUSH_COLS = 'id, project_id, message_id, custom_field, status, notes_set, notes_cleared, lines_checked, summary, error_message, imported_on, created_by, created_at, kind, undo_of, undone_at';

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(), 'Content-Type': 'application/json' } });

async function dtools(apiKey: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${DTOOLS_BASE}${path}`, {
    method,
    headers: { 'X-DTSI-ApiKey': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`DTools API ${res.status}: ${text}`);
  }
  return res.json();
}

// ── Config (review_config rows, with code defaults) ─────────────────────────

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const yes = (v: string | undefined, dflt: boolean) => (v === undefined || v === '' ? dflt : /^(y|yes|true|1)$/i.test(v.trim()));
const numOr = (v: string | undefined, dflt: number) => {
  const n = parseFloat(v ?? '');
  return Number.isFinite(n) ? n : dflt;
};

async function loadConfig(supabase: SupabaseClient): Promise<{ check: CheckConfig; field: number | null }> {
  const { data } = await supabase.from('review_config').select('key, value');
  const c = new Map<string, string>((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
  const aliases: Record<string, string> = {};
  for (const pair of list(c.get('review_vendor_aliases'))) {
    const [from, to] = pair.split('=').map((s) => s.trim());
    if (from && to) aliases[from] = to;
  }
  const rawField = (c.get('dtools_review_notes_field') ?? '').trim();
  const field = rawField === '' ? DEFAULT_NOTES_FIELD : parseInt(rawField, 10);
  return {
    // An invalid setting (e.g. 1 = Priced From, or a number/date field) disables sending.
    field: TEXT_FIELDS.has(field) ? field : null,
    check: {
      ...DEFAULT_CHECK_CONFIG,
      matchTolerancePct: numOr(c.get('review_cost_match_tolerance_pct'), DEFAULT_CHECK_CONFIG.matchTolerancePct),
      cheaperMinPct: numOr(c.get('review_cheaper_min_pct'), DEFAULT_CHECK_CONFIG.cheaperMinPct),
      cheaperMinDollars: numOr(c.get('review_cheaper_min_dollars'), DEFAULT_CHECK_CONFIG.cheaperMinDollars),
      noteNotInCatalog: yes(c.get('review_note_not_in_catalog'), DEFAULT_CHECK_CONFIG.noteNotInCatalog),
      noteMissingPricedFrom: yes(c.get('review_note_missing_priced_from'), DEFAULT_CHECK_CONFIG.noteMissingPricedFrom),
      vendorAliases: aliases,
      skipModels: [...DEFAULT_CHECK_CONFIG.skipModels, ...list(c.get('free_item_models'))],
      skipManufacturers: c.has('review_skip_manufacturers')
        ? list(c.get('review_skip_manufacturers'))
        : DEFAULT_CHECK_CONFIG.skipManufacturers,
      notePrefix: notePrefixFor(new Date()),
    },
  };
}

// ── Catalog lookup — only the products on this project (keeps egress small) ─

async function chunked<T>(values: string[], size: number, fn: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += size) out.push(...(await fn(values.slice(i, i + size))));
  return out;
}

async function loadCatalog(supabase: SupabaseClient, items: DtoolsItem[]) {
  const keys = new Set<string>();
  for (const it of items) {
    if (Number(it.TypeId) !== 1) continue;
    for (const v of [it.Model, it.PartNumber]) {
      const s = String(v ?? '').trim();
      if (s) { keys.add(s); keys.add(s.toUpperCase()); }
    }
  }
  const keyList = [...keys];

  // Case-insensitive lookup on model, part number and short description (catalog_match).
  let catalog: CatalogProduct[];
  const upperKeys = [...new Set(keyList.map((k) => k.toUpperCase()))];
  try {
    const found = await chunked(upperKeys, 200, async (chunk) => {
      const { data, error } = await supabase.rpc('catalog_match', { keys: chunk });
      if (error) throw new Error(error.message);
      return (data ?? []) as CatalogProduct[];
    });
    catalog = [...new Map(found.map((p) => [p.id, p])).values()];
  } catch (e) {
    // catalog_match not migrated yet: exact-case lookups, as before.
    console.warn('[review-notes] catalog_match unavailable, using exact lookups:', e);
    const cols = 'id, manufacturer, model_number, part_number, aliases, cost, unit_of_measure, description, priced_from, preferred_vendor, price_date';
    const byModel = await chunked(keyList, 150, async (chunk) => {
      const { data, error } = await supabase.from('product_catalog').select(cols).in('model_number', chunk);
      if (error) throw new Error(`product_catalog: ${error.message}`);
      return (data ?? []) as CatalogProduct[];
    });
    const byPart = await chunked(keyList, 150, async (chunk) => {
      const { data, error } = await supabase.from('product_catalog').select(cols).in('part_number', chunk);
      if (error) throw new Error(`product_catalog: ${error.message}`);
      return (data ?? []) as CatalogProduct[];
    });
    catalog = [...new Map([...byModel, ...byPart].map((p) => [p.id, p])).values()];
  }

  const vendorPricing = await chunked(catalog.map((p) => p.id), 150, async (chunk) => {
    const { data, error } = await supabase
      .from('product_vendor_pricing')
      .select('product_id, vendor, dealer_cost, promo_cost, effective_cost, uom, priced_from, price_date')
      .in('product_id', chunk);
    if (error) throw new Error(`product_vendor_pricing: ${error.message}`);
    return (data ?? []) as VendorPrice[];
  });
  return { catalog, vendorPricing };
}

// ── Run: check the live project, compute writes, optionally send ────────────

/** What a send does to a line's Review Notes field (kept in the review history). */
type LineChange = 'new' | 'updated' | 'still_open' | 'cleared' | 'manual' | 'none';
type Stage = 'dtools' | 'catalog' | 'check' | 'send';
type StageEvent = { stage: Stage; status: 'start' | 'done'; detail?: string; ms?: number };
interface RunContext {
  supabase: SupabaseClient;
  apiKey: string;
  projectId: string;
  send: boolean;
  userId: string;
  ranBy: string;
  canPushPrices: boolean;            // allow-listed admin (server decides)
  pushSiItemIds?: string[];          // push_prices: the lines to reprice
}

/** A price change on one line, as logged for history and undo. */
interface PriceChange {
  siItemId: string;
  manufacturer: string;
  model: string;
  location: string;
  quantity: number | null;
  beforeCost: number | null;
  afterCost: number;
  beforePricedFrom: string;
  afterPricedFrom: string;
  reason: string;
}

/** Can this line be pushed: it has a target that changes its cost or Priced From. */
function pushable(r: LineResult, tolerance: (a: number, b: number) => boolean): boolean {
  if (!r.target) return false;
  const costChanges = r.unitCost === null || !tolerance(r.unitCost, r.target.cost);
  const pfChanges = r.target.pricedFrom !== null && r.target.pricedFrom.trim() !== r.pricedFromRaw.trim();
  return costChanges || pfChanges;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function runCheck(
  { supabase, apiKey, projectId, send, userId, ranBy, canPushPrices, pushSiItemIds }: RunContext,
  emit: (e: StageEvent) => void,
): Promise<{ status: number; body: unknown }> {
  const reply = (body: unknown, status = 200) => ({ status, body });
  const timings: Record<string, number> = {};
  const t0 = Date.now();
  let mark = t0;
  const begin = (stage: Stage, detail?: string) => { mark = Date.now(); emit({ stage, status: 'start', detail }); };
  const finish = (stage: Stage, detail?: string) => {
    const ms = Date.now() - mark;
    timings[stage] = ms;
    emit({ stage, status: 'done', detail, ms });
  };

  const { data: project } = await supabase
    .from('projects').select('id, number, name, dtools_project_id').eq('id', projectId).maybeSingle();
  if (!project?.dtools_project_id) {
    return reply({ error: 'Project is not linked to D-Tools yet — run a D-Tools sync first.' }, 400);
  }

  const { check: cfg, field } = await loadConfig(supabase);
  if (send && field === null) {
    return reply({ error: '"dtools_review_notes_field" in Settings must be a text custom field other than 1 (Priced From). The SI Review layout uses 14.' }, 400);
  }
  timings.setup = Date.now() - t0;

  // Un-aggregated payload: the only shape where every row has its SIItemId.
  begin('dtools', 'Pulling the project from D-Tools');
  const raw = await dtools(apiKey, 'GET', `/Subscribe/Projects?id=${encodeURIComponent(project.dtools_project_id)}`);
  const dtProject = raw?.Project ?? raw;
  const items: DtoolsItem[] = dtProject?.Items ?? [];
  const locations = new Map<string, string>();
  for (const l of dtProject?.Locations ?? []) locations.set(l.Id, l.FullName || l.Name);
  const productCount = items.filter((it) => Number(it.TypeId) === 1).length;
  finish('dtools', `${plural(productCount, 'product line')} across ${plural(locations.size, 'location')}`);

  begin('catalog', `Matching ${plural(productCount, 'product line')} to the catalog`);
  const { catalog, vendorPricing } = await loadCatalog(supabase, items);
  // Reviewer inputs from the Auto-Review page (reviewed prices, confirm requests).
  const { data: inputRows, error: inputErr } = await supabase
    .from('dtools_review_line_inputs')
    .select('*')   // incl. approved / approved_cost / approved_at / approved_by_name once migrated
    .eq('project_id', projectId);
  if (inputErr) throw new Error(`Reviewer inputs: ${inputErr.message}`);
  const inputs = (inputRows ?? []) as ReviewerInput[];
  finish('catalog', `${plural(catalog.length, 'catalog match', 'catalog matches')}, ${plural(vendorPricing.length, 'vendor price')}`);

  begin('check', 'Checking each line');
  const results = applyReviewerInputs(runCatalogCheck(items, catalog, vendorPricing, cfg), inputs, cfg);
  const itemById = new Map(items.map((it) => [String(it.SIItemId ?? ''), it]));
  const tolerance = (a: number, b: number) =>
    Math.abs(a - b) <= Math.max(cfg.matchToleranceDollars, Math.abs(b) * (cfg.matchTolerancePct / 100));

  // ── Price pushes still waiting for SI (applied on the next check-out) ──
  // A line whose cost hasn't reached the pushed value yet is left alone: no note
  // over the push's trace note, and no second push.
  const pendingById = new Map<string, { cost: number; pricedFrom: string; at: string; kind: string }>();
  {
    const { data: pend } = await supabase
      .from('dtools_review_note_pushes')
      .select('kind, price_changes, created_at')
      .eq('project_id', projectId).eq('status', 'pending').in('kind', ['prices', 'undo'])
      .order('created_at', { ascending: true });
    for (const p of pend ?? []) {
      for (const c of ((p.price_changes ?? []) as PriceChange[])) {
        const target = p.kind === 'undo' ? c.beforeCost : c.afterCost;
        if (target === null || target === undefined) continue;
        pendingById.set(c.siItemId, {
          cost: target, pricedFrom: p.kind === 'undo' ? c.beforePricedFrom : c.afterPricedFrom, at: p.created_at, kind: p.kind,
        });
      }
    }
    // Pending follows the D-Tools message status (refreshed on every page load),
    // not the line's cost: Subscribe data only updates when SI publishes the
    // project (check-in), so a cost can look "already there" while the push or
    // undo is still waiting, e.g. an undo back to the cost Subscribe still shows.
    for (const id of [...pendingById.keys()]) {
      if (!itemById.has(id)) pendingById.delete(id);                 // line gone from the project
    }
  }

  // ── Writes: diff against what's in the field now ──
  const key = field !== null ? `CustomField${field}` : null;
  const body_ = (s: string) => s.replace(/^\[AR[^\]]*\]\s*/, '').trim();
  const writes: { SIItemId: string; value: string; kind: 'set' | 'clear' }[] = [];
  let unchanged = 0;
  const conflicts: string[] = [];
  // What a send does to each line's field, for the review history.
  const changeById = new Map<string, { change: LineChange; previousNote: string | null }>();
  if (key) {
    for (const r of results) {
      const current = String(itemById.get(r.siItemId)?.[key] ?? '').trim();
      const desired = r.note ?? '';
      const track = (change: LineChange) => changeById.set(r.siItemId, { change, previousNote: current || null });
      if (pendingById.has(r.siItemId)) { track('none'); continue; }   // price push on its way: leave its note
      if (current && !isAutoReviewNote(current)) {
        if (desired) conflicts.push(r.siItemId); // someone typed their own text — leave it
        track(desired ? 'manual' : 'none'); // only worth showing when we wanted to write there
        continue;
      }
      if (!desired && !current) { track('none'); continue; }
      if (desired && current && body_(desired) === body_(current)) { unchanged++; track('still_open'); continue; }
      track(!desired ? 'cleared' : current ? 'updated' : 'new');
      writes.push({ SIItemId: r.siItemId, value: desired, kind: desired ? 'set' : 'clear' });
    }
  }
  const changes: Record<LineChange, number> = { new: 0, updated: 0, still_open: 0, cleared: 0, manual: 0, none: 0 };
  for (const c of changeById.values()) changes[c.change]++;

  const counts: Record<string, number> = {};
  for (const r of results) {
    const k = r.skipped ? 'skipped' : (r.rule ?? (r.catalogProductId ? 'ok' : 'not_in_catalog_unnoted'));
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const summary = {
    linesChecked: results.filter((r) => !r.skipped).length,
    counts,
    notesToSet: writes.filter((w) => w.kind === 'set').length,
    notesToClear: writes.filter((w) => w.kind === 'clear').length,
    unchanged,
    conflicts: conflicts.length,
    changes,
  };
  const notes = results
    .filter((r) => r.note)
    .map((r) => ({
      siItemId: r.siItemId, model: r.model, manufacturer: r.manufacturer, rule: r.rule, note: r.note,
      location: locations.get(String(itemById.get(r.siItemId)?.LocationId ?? '')) ?? '',
    }));

  // Every product line, for the Auto-Review page (it offers inputs on lines with no note).
  const inputById = new Map(inputs.map((i) => [String(i.si_item_id), i]));
  const lines = results.map((r) => {
    const it = itemById.get(r.siItemId);
    return {
      siItemId: r.siItemId, model: r.model, manufacturer: r.manufacturer,
      location: locations.get(String(it?.LocationId ?? '')) ?? '',
      description: String(it?.Description ?? ''),
      quantity: Number(it?.Quantity ?? 0) || null,
      unitCost: r.unitCost, pricedFrom: r.pricedFromRaw,
      inCatalog: !!r.catalogProductId, cheapest: r.cheapest,
      rule: r.rule, note: r.note, skipped: r.skipped ?? null,
      input: inputById.get(r.siItemId) ?? null,
      change: changeById.get(r.siItemId)?.change ?? null,
      previousNote: changeById.get(r.siItemId)?.previousNote ?? null,
      newerThanCatalog: r.newerThanCatalog ?? false,
      approvalStale: r.approvalStale ?? false,
      // Price push (only meaningful to allow-listed users; harmless to show).
      target: r.target ?? null,
      pushable: !pendingById.has(r.siItemId) && pushable(r, tolerance),
      pendingPush: pendingById.get(r.siItemId) ?? null,
    };
  });
  finish('check', `${summary.linesChecked} checked, ${plural(notes.length, 'note')}`);

  // Who/what/when, for the page and the PDF export.
  const meta = {
    projectNumber: project.number ?? '',
    projectName: project.name ?? '',
    dtoolsProjectName: String(dtProject?.Name ?? ''),
    ranAt: new Date().toISOString(),
    ranBy,
  };
  const base = () => ({ field, summary, notes, lines, meta, canPushPrices, timings: { ...timings, total: Date.now() - t0 } });

  // ── Price push (allow-listed admins only; checked again here) ──
  if (pushSiItemIds) {
    if (!canPushPrices) return reply({ error: 'Price push is not enabled for your account' }, 403);
    if (field === null) return reply({ error: 'Set a notes field (dtools_review_notes_field) before pushing prices: the push leaves a note on each line.' }, 400);
    const wanted = new Set(pushSiItemIds);
    const picks = results.filter((r) => wanted.has(r.siItemId) && !pendingById.has(r.siItemId) && pushable(r, tolerance));
    if (picks.length === 0) return reply({ error: 'None of the selected lines can be pushed (no target, already correct, or a push is still pending).' }, 400);

    const priceChanges: PriceChange[] = picks.map((r) => {
      const it = itemById.get(r.siItemId);
      return {
        siItemId: r.siItemId, manufacturer: r.manufacturer, model: r.model,
        location: locations.get(String(it?.LocationId ?? '')) ?? '',
        quantity: Number(it?.Quantity ?? 0) || null,
        beforeCost: r.unitCost, afterCost: r.target!.cost,
        beforePricedFrom: r.pricedFromRaw, afterPricedFrom: r.target!.pricedFrom ?? r.pricedFromRaw,
        reason: r.target!.reason,
      };
    });
    begin('send', `Pushing ${plural(priceChanges.length, 'cost')} to D-Tools`);
    const payload = {
      ProjectId: project.dtools_project_id,
      MessageId: crypto.randomUUID(),
      Date: new Date().toISOString(),
      // Every listed field is written on every line, so each line carries all three values.
      UpdateProjectItems: priceChanges.map((c) => ({
        SIItemId: c.siItemId,
        UnitCost: c.afterCost,
        CustomField1: c.afterPricedFrom,
        [key!]: `${cfg.notePrefix} Cost updated from ${c.beforeCost !== null ? money(c.beforeCost) : 'blank'} to ${money(c.afterCost)}` +
          ` by ${ranBy}${c.afterPricedFrom ? ` (${c.afterPricedFrom})` : ''}.` +
          `${c.beforePricedFrom !== c.afterPricedFrom ? ` Priced From was: ${c.beforePricedFrom || 'blank'}.` : ''}`,
      })),
      UpdateProjectItemFieldIds: [FIELD_UNIT_COST, FIELD_PRICED_FROM, 100 + field],
    };
    const res = await dtools(apiKey, 'POST', '/Publish/Projects/Update', payload);
    const messageId = res?.MessageId ?? payload.MessageId;
    const costDelta = priceChanges.reduce((s, c) => s + (c.afterCost - (c.beforeCost ?? 0)) * (c.quantity || 1), 0);
    const pushSummary = { ...summary, pricesPushed: priceChanges.length, costDelta: Math.round(costDelta * 100) / 100 };
    const { data: push, error: pushErr } = await supabase.from('dtools_review_note_pushes').insert({
      project_id: projectId, dtools_project_id: project.dtools_project_id, message_id: messageId,
      custom_field: field, kind: 'prices', notes_set: priceChanges.length, notes_cleared: 0,
      lines_checked: summary.linesChecked, summary: pushSummary, price_changes: priceChanges,
      snapshot: { meta, field, summary: pushSummary, lines }, created_by: userId,
    }).select(PUSH_COLS).single();
    // The costs are already queued in D-Tools: a failed log row must not hide that.
    if (pushErr) console.error('[review-notes] price push log failed:', pushErr.message, JSON.stringify(priceChanges));
    finish('send', 'Pushed');
    return reply({ dryRun: false, pricePush: true, messageId, push, priceChanges, logError: pushErr?.message ?? null, ...base() });
  }

  if (!send) return reply({ dryRun: true, conflicts, ...base() });
  if (writes.length === 0) return reply({ dryRun: false, sent: false, reason: 'Nothing to change', ...base() });

  begin('send', `Sending ${plural(writes.length, 'change')} to D-Tools`);
  const payload = {
    ProjectId: project.dtools_project_id,
    MessageId: crypto.randomUUID(),
    Date: new Date().toISOString(),
    UpdateProjectItems: writes.map((w) => ({ SIItemId: w.SIItemId, [key!]: w.value })),
    UpdateProjectItemFieldIds: [100 + field!], // the review-notes field only
  };
  const res = await dtools(apiKey, 'POST', '/Publish/Projects/Update', payload);
  // D-Tools assigns its own MessageId — track the one it returns.
  const messageId = res?.MessageId ?? payload.MessageId;

  const pushRow = {
    project_id: projectId,
    dtools_project_id: project.dtools_project_id,
    message_id: messageId,
    custom_field: field,
    notes_set: summary.notesToSet,
    notes_cleared: summary.notesToClear,
    lines_checked: summary.linesChecked,
    summary,
    created_by: userId,
  };
  // The whole review goes in `snapshot`, for the history on the Auto-Review page.
  let { data: push, error: pushErr } = await supabase.from('dtools_review_note_pushes')
    .insert({ ...pushRow, snapshot: { meta, field, summary, lines } }).select(PUSH_COLS).single();
  if (pushErr) {
    // The notes are already in D-Tools; never lose the log row. (e.g. snapshot column not migrated yet)
    console.error('[review-notes] push log with snapshot failed, retrying without it:', pushErr.message);
    ({ data: push, error: pushErr } = await supabase.from('dtools_review_note_pushes')
      .insert(pushRow).select(PUSH_COLS).single());
    if (pushErr) console.error('[review-notes] push log failed:', pushErr.message);
  }
  finish('send', 'Sent');

  return reply({ dryRun: false, sent: true, messageId, push, ...base() });
}

// ── Undo a price push: send each line's "before" cost and Priced From back ───

async function undoPricePush({ supabase, apiKey, projectId, userId, ranBy, pushId }: {
  supabase: SupabaseClient; apiKey: string; projectId: string; userId: string; ranBy: string; pushId: string;
}): Promise<{ status: number; body: unknown }> {
  const { data: orig } = await supabase
    .from('dtools_review_note_pushes')
    .select('id, project_id, dtools_project_id, kind, custom_field, price_changes, undone_at, created_at')
    .eq('id', pushId).maybeSingle();
  if (!orig || orig.project_id !== projectId) return { status: 404, body: { error: 'Price push not found on this project' } };
  if (orig.kind !== 'prices') return { status: 400, body: { error: 'Only a price push can be undone' } };
  if (orig.undone_at) return { status: 400, body: { error: 'This price push was already undone' } };

  // Only lines still on the project (a deleted line would fail the whole message).
  const raw = await dtools(apiKey, 'GET', `/Subscribe/Projects?id=${encodeURIComponent(orig.dtools_project_id)}`);
  const present = new Set(((raw?.Project ?? raw)?.Items ?? []).map((it: DtoolsItem) => String(it.SIItemId ?? '')));
  const changes = ((orig.price_changes ?? []) as PriceChange[]).filter((c) => present.has(c.siItemId) && c.beforeCost !== null);
  if (changes.length === 0) return { status: 400, body: { error: 'None of the pushed lines are still on the project' } };

  const field = Number(orig.custom_field);
  const prefix = notePrefixFor(new Date());
  const pushedOn = new Date(orig.created_at).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', timeZone: 'America/New_York' });
  const payload = {
    ProjectId: orig.dtools_project_id,
    MessageId: crypto.randomUUID(),
    Date: new Date().toISOString(),
    UpdateProjectItems: changes.map((c) => ({
      SIItemId: c.siItemId,
      UnitCost: c.beforeCost,
      CustomField1: c.beforePricedFrom,
      [`CustomField${field}`]: `${prefix} Cost push of ${pushedOn} undone by ${ranBy}: cost back to ${money(c.beforeCost!)}` +
        `${c.beforePricedFrom ? ` (${c.beforePricedFrom})` : ''}.`,
    })),
    UpdateProjectItemFieldIds: [FIELD_UNIT_COST, FIELD_PRICED_FROM, 100 + field],
  };
  const res = await dtools(apiKey, 'POST', '/Publish/Projects/Update', payload);
  const messageId = res?.MessageId ?? payload.MessageId;
  const costDelta = changes.reduce((s, c) => s + ((c.beforeCost ?? 0) - c.afterCost) * (c.quantity || 1), 0);

  const { data: push, error: logErr } = await supabase.from('dtools_review_note_pushes').insert({
    project_id: projectId, dtools_project_id: orig.dtools_project_id, message_id: messageId,
    custom_field: field, kind: 'undo', undo_of: orig.id, notes_set: changes.length, notes_cleared: 0,
    lines_checked: changes.length, summary: { pricesUndone: changes.length, costDelta: Math.round(costDelta * 100) / 100 },
    price_changes: changes, created_by: userId,
  }).select(PUSH_COLS).single();
  if (logErr) console.error('[review-notes] undo log failed:', logErr.message);
  await supabase.from('dtools_review_note_pushes').update({ undone_at: new Date().toISOString(), undone_by: userId }).eq('id', orig.id);
  return { status: 200, body: { undone: changes.length, messageId, push } };
}

// ── Handler ─────────────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders() });

  let body: {
    projectId?: string; action?: 'run' | 'status' | 'push_prices' | 'undo_price_push';
    send?: boolean; stream?: boolean; siItemIds?: string[]; pushId?: string;
  };
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const { projectId, action = 'run', send = false, stream = false, siItemIds, pushId } = body;
  if (!projectId) return json({ error: 'projectId required' }, 400);

  const apiKey = Deno.env.get('DTOOLS_API_KEY');
  if (!apiKey) return json({ error: 'DTOOLS_API_KEY not set' }, 500);
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // Auth: real user JWT. Admins can run and send; project members can dry-run.
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
  if (!jwt) return json({ error: 'Missing Authorization header' }, 401);
  const { data: { user }, error: authErr } = await supabase.auth.getUser(jwt);
  if (authErr || !user) return json({ error: 'Invalid or anonymous token' }, 401);
  const { data: profile } = await supabase.from('profiles').select('role, full_name, email').eq('id', user.id).maybeSingle();
  const isAdmin = profile?.role === 'admin';
  const ranBy = (profile?.full_name || '').trim() || profile?.email || user.email || '';
  if (!isAdmin) {
    const { data: membership } = await supabase
      .from('project_members').select('project_id').eq('project_id', projectId).eq('user_id', user.id).maybeSingle();
    if (!membership) return json({ error: 'Not a member of this project' }, 403);
  }
  if (send && !isAdmin) return json({ error: 'Only admins can write review notes to D-Tools' }, 403);

  // Price push: admins on the allow-list only (review_config `dtools_price_push_users`:
  // user ids or emails, comma-separated). Empty list = nobody.
  const { data: allowRow } = await supabase.from('review_config').select('value').eq('key', 'dtools_price_push_users').maybeSingle();
  const allow = list(allowRow?.value).map((v) => v.toLowerCase());
  const canPushPrices = isAdmin && allow.length > 0 &&
    (allow.includes(user.id.toLowerCase()) || allow.includes(String(profile?.email ?? user.email ?? '').toLowerCase()));
  if ((action === 'push_prices' || action === 'undo_price_push') && !canPushPrices) {
    return json({ error: 'Price push is not enabled for your account' }, 403);
  }

  try {
    // ── undo_price_push: send a push's "before" values back ──
    if (action === 'undo_price_push') {
      if (!pushId) return json({ error: 'pushId required' }, 400);
      const out = await undoPricePush({ supabase, apiKey, projectId, userId: user.id, ranBy, pushId });
      return json(out.body, out.status);
    }
    if (action === 'push_prices' && (!Array.isArray(siItemIds) || siItemIds.length === 0)) {
      return json({ error: 'siItemIds required' }, 400);
    }

    // ── status: refresh the latest push ──
    if (action === 'status') {
      // Never the snapshot here: it can be large and the status line doesn't need it.
      const { data: recent } = await supabase
        .from('dtools_review_note_pushes')
        .select(PUSH_COLS)
        .eq('project_id', projectId)
        .order('created_at', { ascending: false }).limit(10);
      const pushes = recent ?? [];
      if (!pushes.length) return json({ push: null });
      // Refresh every pending push, so older reviews in the history show their real status too.
      await Promise.all(pushes.filter((p) => p.status === 'pending').map(async (p) => {
        try {
          const s = await dtools(apiKey, 'GET', `/Message/PublishedMessageStatus?messageId=${encodeURIComponent(p.message_id)}`);
          const status = MESSAGE_STATUS[Number(s?.StatusId)] ?? 'pending';
          if (status !== p.status) {
            const patch = { status, imported_on: s?.ImportedOn ?? null, error_message: s?.ErrorMessage ?? null };
            await supabase.from('dtools_review_note_pushes').update(patch).eq('id', p.id);
            Object.assign(p, patch);
          }
        } catch (e) {
          console.warn(`[review-notes] status refresh failed for push ${p.id}:`, e);
        }
      }));
      return json({ push: pushes[0] });
    }

    // ── run (dry run, notes send, or price push) ──
    const ctx: RunContext = {
      supabase, apiKey, projectId, send: send && action === 'run', userId: user.id, ranBy, canPushPrices,
      pushSiItemIds: action === 'push_prices' ? siItemIds!.map(String) : undefined,
    };
    if (!stream) {
      const out = await runCheck(ctx, () => {});
      return json(out.body, out.status);
    }
    // Streamed: one NDJSON line per stage so the page can show real progress.
    const enc = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        const write = (obj: unknown) => controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
        try {
          const out = await runCheck(ctx, (e) => write({ type: 'stage', ...e }));
          write(out.status === 200
            ? { type: 'result', data: out.body }
            : { type: 'error', error: (out.body as { error?: string }).error ?? 'Check failed' });
        } catch (err) {
          console.error('[dtools-review-notes]', err);
          write({ type: 'error', error: err instanceof Error ? err.message : String(err) });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(readable, {
      headers: { ...corsHeaders(), 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[dtools-review-notes]', err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

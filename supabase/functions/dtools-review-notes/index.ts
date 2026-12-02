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

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  runCatalogCheck, applyReviewerInputs, notePrefixFor, isAutoReviewNote, DEFAULT_CHECK_CONFIG,
  type CatalogProduct, type CheckConfig, type DtoolsItem, type ReviewerInput, type VendorPrice,
} from './catalogCheck.ts';

const DTOOLS_BASE = 'https://api.d-tools.com/SI';
// SI Review layout's "Review Notes" column: Custom Field 14 (long text), API field id 114.
const DEFAULT_NOTES_FIELD = 14;
// Writable text custom fields. CF1 is deliberately absent: it holds Priced From
// (read by this check and by Purchasing) and must never be written.
const TEXT_FIELDS = new Set<number>([
  2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18,
  ...Array.from({ length: 27 }, (_, i) => 23 + i), // 23–49
  ...Array.from({ length: 9 }, (_, i) => 59 + i),  // 59–67
]);
const MESSAGE_STATUS: Record<number, string> = { 1: 'pending', 2: 'imported', 3: 'failed' };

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
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function runCheck(
  { supabase, apiKey, projectId, send, userId, ranBy }: RunContext,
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

  // ── Writes: diff against what's in the field now ──
  const key = field !== null ? `CustomField${field}` : null;
  const itemById = new Map(items.map((it) => [String(it.SIItemId ?? ''), it]));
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
  const base = () => ({ field, summary, notes, lines, meta, timings: { ...timings, total: Date.now() - t0 } });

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
  const PUSH_COLS = 'id, project_id, message_id, custom_field, status, notes_set, notes_cleared, lines_checked, summary, error_message, imported_on, created_by, created_at';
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

// ── Handler ─────────────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders() });

  let body: { projectId?: string; action?: 'run' | 'status'; send?: boolean; stream?: boolean };
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const { projectId, action = 'run', send = false, stream = false } = body;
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

  try {
    // ── status: refresh the latest push ──
    if (action === 'status') {
      // Never the snapshot here: it can be large and the status line doesn't need it.
      const { data: recent } = await supabase
        .from('dtools_review_note_pushes')
        .select('id, project_id, message_id, custom_field, status, notes_set, notes_cleared, lines_checked, summary, error_message, imported_on, created_by, created_at')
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

    // ── run ──
    const ctx: RunContext = { supabase, apiKey, projectId, send, userId: user.id, ranBy };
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

// Vendor Connections — refresh catalog pricing from partner APIs.
// Plan: Product Spec/vendor-connections-plan.md. Schema: add_vendor_connections.sql.
//
// POST body { op, ... }:
//   status                          (admin) which connectors have secrets per environment
//   test   { connectionId, mfgPNs?, skus? }
//                                   (admin) token + one lookup (regular + promo); writes nothing.
//                                   With no inputs it samples 5 catalog products.
//   run    { connectionId, mode? }  (admin) start a run now ('apply' | 'dry_run'; default = the
//                                   connection's apply mode). Sandbox runs are always dry runs
//                                   on a 500-product sample and never write the SKU map.
//   cancel { connectionId }         (admin) cancel the active run
//   tick                            (cron, x-vendor-sync-secret) start due scheduled runs and
//                                   keep active runs moving
//
// A run works through the catalog in chunks with a keyset cursor. Each call
// processes for up to RUN_BUDGET_MS, then saves its place; the next tick (every
// 5 minutes while a run is active) carries on. A lease (heartbeat_at) keeps two
// ticks from processing the same run.
//
// verify_jwt is off for this function (the cron sends no JWT): every op other
// than tick checks the caller's JWT and admin role itself.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { tdsynnex } from './connectors/tdsynnex.ts';
import { VendorApiError, type EnvGetter, type VendorConnector, type VendorEnvironment, type VendorQuote } from './connectors/types.ts';
import {
  candidateSummary, chunk, classifyStatus, groupByLine, lookupIsolatingRejects, lookupPn, mapStatusFor, normMfr,
  planPnBatches, resolveMatch, splitWork, toLookupItems, type MfgCodeIndex, type WorkItem,
} from './matching.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const CONNECTORS: Record<string, VendorConnector> = { tdsynnex };
const RUN_BUDGET_MS = 150_000;
const CHUNK_SIZE = 500;
const LEASE_MS = 180_000;
const SANDBOX_LIMIT = 500;
const MAX_ERRORS = 10;

const env: EnvGetter = (k) => Deno.env.get(k);

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(), 'Content-Type': 'application/json' } });

const background = (p: Promise<unknown>) => {
  const guarded = p.catch((e) => console.error('[vendor-price-sync] background error:', e));
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(guarded);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Types mirrored from the tables ──────────────────────────────────────────

interface Connection {
  id: string; key: string; kind: 'api' | 'file'; display_name: string; vendor_name: string; environment: VendorEnvironment;
  enabled: boolean; apply_mode: 'auto' | 'dry_run'; price_type: string; capture_promo: boolean;
}

interface Run {
  id: string; connection_id: string; mode: 'apply' | 'dry_run'; environment: VendorEnvironment;
  status: string; item_limit: number | null; total_items: number | null; processed: number; cursor: string | null;
  matched: number; priced: number; changed: number; unchanged: number; held: number; not_found: number;
  ambiguous: number; not_authorized: number; inactive: number; skipped: number; errors: number; api_calls: number;
  error: string | null;
}

type Counters = Pick<Run, 'matched' | 'priced' | 'changed' | 'unchanged' | 'held' | 'not_found' | 'ambiguous'
  | 'not_authorized' | 'inactive' | 'skipped' | 'errors' | 'api_calls'>;
const COUNTER_KEYS: (keyof Counters)[] = ['matched', 'priced', 'changed', 'unchanged', 'held', 'not_found',
  'ambiguous', 'not_authorized', 'inactive', 'skipped', 'errors', 'api_calls'];

// ── Rate-limited lookups ────────────────────────────────────────────────────

class Caller {
  private last = 0;
  constructor(private connector: VendorConnector, private environment: VendorEnvironment, private counters?: Counters) {}
  /** Lookup that isolates items the vendor rejects (bad part numbers) instead of failing the run. */
  lookup(items: Parameters<VendorConnector['lookup']>[2], priceType: string): Promise<VendorQuote[]> {
    return lookupIsolatingRejects(items, (part) => this.lookupOnce(part, priceType),
      (e) => e instanceof VendorApiError && e.itemRejected);
  }
  private async lookupOnce(items: Parameters<VendorConnector['lookup']>[2], priceType: string): Promise<VendorQuote[]> {
    const wait = this.last + this.connector.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
    if (this.counters) this.counters.api_calls++;
    return this.connector.lookup(env, this.environment, items, priceType);
  }
}

// ── One chunk of work ───────────────────────────────────────────────────────

interface PricedRow { product_id: string; vendor_sku: string; dealer_cost: number; promo_cost: number | null; msrp: number | null }

async function processChunk(
  supabase: SupabaseClient, conn: Connection, connector: VendorConnector, run: Run,
  work: WorkItem[], codes: MfgCodeIndex, counters: Counters,
) {
  const caller = new Caller(connector, run.environment, counters);
  const writeMap = run.environment === 'production';
  const now = new Date().toISOString();
  const { bySku, byPn, skipped } = splitWork(work);
  counters.skipped += skipped.length;

  const mapRows: Record<string, unknown>[] = [];
  const learned: Record<string, unknown>[] = [];
  const priced = new Map<string, PricedRow>();   // product_id → row

  const recordQuote = (w: WorkItem, q: VendorQuote, isNewMatch: boolean) => {
    const status = mapStatusFor(q);
    if (status === 'matched' && q.price !== null) {
      priced.set(w.product_id, { product_id: w.product_id, vendor_sku: q.sku!, dealer_cost: q.price, promo_cost: null, msrp: q.msrp });
      counters.priced++;
    } else if (status === 'not_authorized') counters.not_authorized++;
    else if (status === 'discontinued' || status === 'inactive') counters.inactive++;
    if (isNewMatch) counters.matched++;
    mapRows.push({
      connection_id: conn.id, product_id: w.product_id,
      vendor_sku: q.sku, mfg_pn: q.mfgPN, mfg_code: q.mfgCode, vendor_description: q.description,
      match_method: w.match_method === 'manual' ? 'manual' : 'auto', status, candidates: null,
      last_price: q.price, last_msrp: q.msrp, last_qty: q.qty, last_checked_at: now,
      ...(isNewMatch ? { matched_at: now } : {}),
    });
  };

  // 1. Products without a SKU yet: look up by part number and pick the SKU.
  for (const batch of planPnBatches(byPn, connector.batchSize)) {
    const items = toLookupItems(batch, 'pn');
    const lines = groupByLine(items, await caller.lookup(items, conn.price_type || connector.priceTypes.regular));
    batch.forEach((w, i) => {
      const result = resolveMatch(w, lines.get(items[i].line) ?? [], codes);
      if (result.kind === 'matched') {
        recordQuote(w, result.quote, true);
        if (result.learn && result.quote.mfgCode) {
          const key = normMfr(w.manufacturer);
          if (!codes.get(result.quote.mfgCode)?.has(key)) {
            if (!codes.has(result.quote.mfgCode)) codes.set(result.quote.mfgCode, new Set());
            codes.get(result.quote.mfgCode)!.add(key);
            learned.push({ connection_id: conn.id, mfg_code: result.quote.mfgCode, manufacturer_key: key, manufacturer: w.manufacturer, source: 'learned' });
          }
        }
      } else {
        if (result.kind === 'ambiguous') counters.ambiguous++; else counters.not_found++;
        mapRows.push({
          connection_id: conn.id, product_id: w.product_id, vendor_sku: null, mfg_pn: lookupPn(w), mfg_code: null,
          vendor_description: null, match_method: 'auto', status: result.kind,
          candidates: result.kind === 'ambiguous' ? candidateSummary(result.candidates) : null,
          last_checked_at: now,
        });
      }
    });
  }

  // 2. Products with a SKU: price by SKU.
  for (const batch of chunk(bySku, connector.batchSize)) {
    const items = toLookupItems(batch, 'sku');
    const lines = groupByLine(items, await caller.lookup(items, conn.price_type || connector.priceTypes.regular));
    batch.forEach((w, i) => {
      const q = (lines.get(items[i].line) ?? [])[0];
      if (!q || classifyStatus(q.status) === 'not_found') {
        // The SKU is gone: forget it so the product is re-matched by part number later.
        counters.not_found++;
        mapRows.push({
          connection_id: conn.id, product_id: w.product_id, vendor_sku: null, mfg_pn: lookupPn(w), mfg_code: w.mfg_code,
          vendor_description: null, match_method: 'auto', status: 'not_found', candidates: null, last_checked_at: now,
        });
      } else {
        recordQuote(w, q, false);
      }
    });
  }

  // 3. Promo prices for everything that priced.
  const promoType = connector.priceTypes.promo;
  if (conn.capture_promo && promoType && priced.size > 0) {
    for (const batch of chunk([...priced.values()], connector.batchSize)) {
      const items = batch.map((r, i) => ({ line: i + 1, sku: r.vendor_sku }));
      const lines = groupByLine(items, await caller.lookup(items, promoType));
      batch.forEach((r, i) => {
        const q = (lines.get(items[i].line) ?? [])[0];
        if (q?.price !== null && q?.price !== undefined && q.price < r.dealer_cost) r.promo_cost = q.price;
      });
    }
    for (const m of mapRows) {
      const r = priced.get(m.product_id as string);
      if (r) m.last_promo = r.promo_cost;
    }
  }

  // 4. Save matches (production only) and apply prices.
  if (writeMap) {
    for (const rows of chunk(mapRows, 500)) {
      const { error } = await supabase.from('vendor_sku_map').upsert(rows, { onConflict: 'connection_id,product_id' });
      if (error) throw new Error(`vendor_sku_map upsert: ${error.message}`);
    }
    if (learned.length) {
      const { error } = await supabase.from('vendor_mfg_codes')
        .upsert(learned, { onConflict: 'connection_id,mfg_code,manufacturer_key', ignoreDuplicates: true });
      if (error) throw new Error(`vendor_mfg_codes upsert: ${error.message}`);
    }
  }
  for (const rows of chunk([...priced.values()], 250)) {
    const { data, error } = await supabase.rpc('vendor_apply_prices', { p_run_id: run.id, p_rows: rows });
    if (error) throw new Error(`vendor_apply_prices: ${error.message}`);
    counters.changed += data?.changed ?? 0;
    counters.unchanged += data?.unchanged ?? 0;
    counters.held += data?.held ?? 0;
  }
}

// ── Run driver ──────────────────────────────────────────────────────────────

async function loadCodes(supabase: SupabaseClient, connectionId: string): Promise<MfgCodeIndex> {
  const codes: MfgCodeIndex = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('vendor_mfg_codes')
      .select('mfg_code, manufacturer_key').eq('connection_id', connectionId).range(from, from + 999);
    if (error) throw new Error(`vendor_mfg_codes: ${error.message}`);
    for (const r of data ?? []) {
      if (!codes.has(r.mfg_code)) codes.set(r.mfg_code, new Set());
      codes.get(r.mfg_code)!.add(r.manufacturer_key);
    }
    if (!data || data.length < 1000) break;
  }
  return codes;
}

async function finishRun(supabase: SupabaseClient, run: Run, status: 'completed' | 'failed' | 'canceled', error: string | null) {
  const finished = new Date().toISOString();
  await supabase.from('vendor_sync_runs').update({ status, error, finished_at: finished, heartbeat_at: null }).eq('id', run.id);
  await supabase.from('vendor_connections')
    .update({ last_run_id: run.id, last_run_at: finished, last_status: status })
    .eq('id', run.connection_id);
}

async function processRun(supabase: SupabaseClient, runId: string, budgetMs = RUN_BUDGET_MS) {
  const started = Date.now();

  // Take the lease (skip if another call is working on this run).
  const staleBefore = new Date(Date.now() - LEASE_MS).toISOString();
  const { data: claimed } = await supabase.from('vendor_sync_runs')
    .update({ heartbeat_at: new Date().toISOString() })
    .eq('id', runId).in('status', ['queued', 'running'])
    .or(`heartbeat_at.is.null,heartbeat_at.lt.${staleBefore}`)
    .select('*').maybeSingle();
  if (!claimed) return;
  let run = claimed as Run;

  const { data: connRow } = await supabase.from('vendor_connections').select('*').eq('id', run.connection_id).single();
  const conn = connRow as Connection;
  // Price-list (file) runs are driven by the page through SQL, not by this function.
  if (conn.kind === 'file') return;
  const connector = CONNECTORS[conn.key];
  if (!connector) return finishRun(supabase, run, 'failed', `No connector module for "${conn.key}"`);
  const missing = connector.missingSecrets(env, run.environment);
  if (missing.length) return finishRun(supabase, run, 'failed', `Missing secrets: ${missing.join(', ')}`);

  if (run.status === 'queued') {
    const { data: total } = await supabase.rpc('vendor_count_work', { p_connection_id: conn.id });
    const totalItems = run.item_limit ? Math.min(run.item_limit, Number(total) || 0) : Number(total) || 0;
    await supabase.from('vendor_sync_runs')
      .update({ status: 'running', started_at: new Date().toISOString(), total_items: totalItems })
      .eq('id', run.id);
    run = { ...run, status: 'running', total_items: totalItems };
  }

  const codes = await loadCodes(supabase, conn.id);
  const counters: Counters = Object.fromEntries(COUNTER_KEYS.map((k) => [k, run[k] ?? 0])) as Counters;

  while (Date.now() - started < budgetMs) {
    const { data: fresh } = await supabase.from('vendor_sync_runs').select('status').eq('id', run.id).single();
    if (fresh?.status !== 'running') return;   // canceled

    const remaining = run.item_limit ? run.item_limit - run.processed : CHUNK_SIZE;
    const limit = Math.min(CHUNK_SIZE, remaining);
    if (limit <= 0) return finishRun(supabase, run, 'completed', null);

    const { data: work, error: workErr } = await supabase.rpc('vendor_next_work', { p_run_id: run.id, p_limit: limit });
    if (workErr) return finishRun(supabase, run, 'failed', `vendor_next_work: ${workErr.message}`);
    const items = (work ?? []) as WorkItem[];
    if (items.length === 0) return finishRun(supabase, run, 'completed', null);

    try {
      await processChunk(supabase, conn, connector, run, items, codes, counters);
    } catch (e) {
      counters.errors++;
      const message = (e as Error).message;
      console.error('[vendor-price-sync] chunk failed:', message);
      const transient = e instanceof VendorApiError && e.transient;
      await supabase.from('vendor_sync_runs')
        .update({ ...counters, error: message, heartbeat_at: null }).eq('id', run.id);
      if (counters.errors >= MAX_ERRORS || !transient) {
        return finishRun(supabase, { ...run, ...counters }, 'failed', message);
      }
      return;   // the next tick retries the same chunk (cursor not advanced)
    }

    run = { ...run, ...counters, processed: run.processed + items.length, cursor: items[items.length - 1].product_id };
    await supabase.from('vendor_sync_runs').update({
      ...counters, processed: run.processed, cursor: run.cursor, error: null,
      heartbeat_at: new Date().toISOString(),
    }).eq('id', run.id);
  }

  // Out of time: release the lease so the next tick picks it straight up.
  await supabase.from('vendor_sync_runs').update({ heartbeat_at: null }).eq('id', run.id);
}

async function createRun(
  supabase: SupabaseClient, conn: Connection, trigger: 'manual' | 'scheduled',
  mode: 'apply' | 'dry_run', requestedBy: string | null,
): Promise<{ run?: Run; error?: string }> {
  const sandbox = conn.environment === 'sandbox';
  const { data, error } = await supabase.from('vendor_sync_runs').insert({
    connection_id: conn.id, trigger, environment: conn.environment,
    mode: sandbox ? 'dry_run' : mode,
    item_limit: sandbox ? SANDBOX_LIMIT : null,
    requested_by: requestedBy,
  }).select('*').single();
  if (error) {
    return { error: error.code === '23505' ? 'A run is already in progress for this connection' : error.message };
  }
  return { run: data as Run };
}

// ── Ops ─────────────────────────────────────────────────────────────────────

async function opTest(supabase: SupabaseClient, conn: Connection, body: any) {
  const connector = CONNECTORS[conn.key];
  if (!connector) return json({ error: `No connector module for "${conn.key}"` }, 400);
  const missing = connector.missingSecrets(env, conn.environment);
  if (missing.length) return json({ ok: false, environment: conn.environment, error: `Missing secrets: ${missing.join(', ')}` });

  const skus: string[] = (body.skus ?? []).map(String).filter(Boolean).slice(0, 20);
  let pns: string[] = (body.mfgPNs ?? []).map(String).filter(Boolean).slice(0, 20);
  let sample: { manufacturer: string; model_number: string; vendor_part_number: string | null }[] = [];
  if (skus.length === 0 && pns.length === 0) {
    const { data } = await supabase.from('product_vendor_pricing')
      .select('vendor_part_number, product_catalog!inner(manufacturer, model_number)')
      .eq('vendor', conn.vendor_name).not('vendor_part_number', 'is', null).limit(5);
    sample = (data ?? []).map((r: any) => ({
      manufacturer: r.product_catalog.manufacturer, model_number: r.product_catalog.model_number, vendor_part_number: r.vendor_part_number,
    }));
    pns = sample.map((s) => s.vendor_part_number || s.model_number);
  }
  const items = [
    ...skus.map((sku, i) => ({ line: i + 1, sku })),
    ...pns.map((mfgPN, i) => ({ line: skus.length + i + 1, mfgPN })),
  ];

  const caller = new Caller(connector, conn.environment);
  const t0 = Date.now();
  try {
    const regular = await caller.lookup(items, conn.price_type || connector.priceTypes.regular);
    const regularMs = Date.now() - t0;
    const promo = connector.priceTypes.promo ? await caller.lookup(items, connector.priceTypes.promo) : [];
    return json({
      ok: true, environment: conn.environment, regularMs, totalMs: Date.now() - t0,
      requested: items, sample, regular, promo,
    });
  } catch (e) {
    return json({ ok: false, environment: conn.environment, error: (e as Error).message, totalMs: Date.now() - t0 });
  }
}

async function opTick(supabase: SupabaseClient) {
  const nowIso = new Date().toISOString();
  const { data: due } = await supabase.from('vendor_connections').select('*')
    .eq('enabled', true).eq('kind', 'api').lte('next_run_at', nowIso);
  const started: string[] = [];
  for (const conn of (due ?? []) as Connection[]) {
    const { run } = await createRun(supabase, conn, 'scheduled', conn.apply_mode === 'auto' ? 'apply' : 'dry_run', null);
    await supabase.rpc('vendor_schedule_next', { p_connection_id: conn.id });
    if (run) started.push(run.id);
  }
  const { data: active } = await supabase.from('vendor_sync_runs')
    .select('id, vendor_connections!inner(kind)').in('status', ['queued', 'running']).eq('vendor_connections.kind', 'api');
  const ids = (active ?? []).map((r: { id: string }) => r.id);
  background((async () => { for (const id of ids) await processRun(supabase, id); })());
  return json({ ok: true, started, active: ids.length });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders() });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }
  const op = String(body.op ?? '');

  if (op === 'tick') {
    const secret = Deno.env.get('VENDOR_SYNC_CRON_SECRET');
    if (!secret || req.headers.get('x-vendor-sync-secret') !== secret) return json({ error: 'Forbidden' }, 403);
    return opTick(supabase);
  }

  // Everything else: signed-in admins only.
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
  if (!jwt) return json({ error: 'Missing Authorization header' }, 401);
  const { data: { user }, error: authErr } = await supabase.auth.getUser(jwt);
  if (authErr || !user) return json({ error: 'Invalid session' }, 401);
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle();
  if (profile?.role !== 'admin') return json({ error: 'Admins only' }, 403);

  if (op === 'status') {
    const connectors = Object.fromEntries(Object.values(CONNECTORS).map((c) => [c.key, {
      sandbox: c.missingSecrets(env, 'sandbox'),
      production: c.missingSecrets(env, 'production'),
    }]));
    return json({ connectors, cronSecretSet: !!Deno.env.get('VENDOR_SYNC_CRON_SECRET') });
  }

  const { data: connRow } = await supabase.from('vendor_connections').select('*').eq('id', body.connectionId ?? '').maybeSingle();
  if (!connRow) return json({ error: 'Unknown connection' }, 404);
  const conn = connRow as Connection;
  if (conn.kind === 'file' && op !== 'cancel') return json({ error: `${conn.display_name} is updated from uploaded price lists` }, 400);

  switch (op) {
    case 'test':
      return opTest(supabase, conn, body);
    case 'run': {
      const mode = body.mode === 'apply' || body.mode === 'dry_run' ? body.mode : (conn.apply_mode === 'auto' ? 'apply' : 'dry_run');
      const { run, error } = await createRun(supabase, conn, 'manual', mode, user.id);
      if (!run) return json({ error }, 409);
      background(processRun(supabase, run.id));
      return json({ run });
    }
    case 'cancel': {
      const { data } = await supabase.from('vendor_sync_runs')
        .update({ status: 'canceled', finished_at: new Date().toISOString(), heartbeat_at: null })
        .eq('connection_id', conn.id).in('status', ['queued', 'running']).select('id');
      if (data?.length) {
        await supabase.from('vendor_connections').update({ last_status: 'canceled', last_run_at: new Date().toISOString() }).eq('id', conn.id);
      }
      return json({ canceled: data?.length ?? 0 });
    }
    default:
      return json({ error: `Unknown op "${op}"` }, 400);
  }
});

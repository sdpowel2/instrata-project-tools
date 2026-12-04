// Vendor Connections — data layer.
//
// Tables are read directly under RLS (admins; people on the price-list
// allow-list can read the price-list screens). Anything that talks to a
// partner API goes through the `vendor-price-sync` edge function, which holds
// the credentials. Price-list (file) connections go through SQL RPCs.
// Plans: Product Spec/vendor-connections-plan.md, vendor-price-lists-plan.md.

import { supabase } from './supabase';

export type VendorEnvironment = 'sandbox' | 'production';
export type VendorFrequency = 'manual' | 'every_6h' | 'every_12h' | 'daily' | 'weekly' | 'monthly';

export interface VendorConnection {
  id: string;
  key: string;
  kind: 'api' | 'file';
  expected_every_days: number | null;
  display_name: string;
  vendor_name: string;
  environment: VendorEnvironment;
  enabled: boolean;
  frequency: VendorFrequency;
  run_time: string;          // 'HH:MM:SS', America/New_York
  run_weekday: number;       // 0 = Sunday
  run_monthday: number;
  apply_mode: 'auto' | 'dry_run';
  change_threshold_pct: number;
  price_type: string;
  capture_promo: boolean;
  recompute_sell_price: boolean;
  remap_days: number;
  next_run_at: string | null;
  last_run_id: string | null;
  last_run_at: string | null;
  last_status: string | null;
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';

export interface VendorSyncRun {
  id: string;
  connection_id: string;
  trigger: 'scheduled' | 'manual' | 'upload';
  price_list_id: string | null;
  added: number;
  heartbeat_at: string | null;
  mode: 'apply' | 'dry_run';
  environment: VendorEnvironment;
  status: RunStatus;
  item_limit: number | null;
  total_items: number | null;
  processed: number;
  matched: number;
  priced: number;
  changed: number;
  unchanged: number;
  held: number;
  not_found: number;
  ambiguous: number;
  not_authorized: number;
  inactive: number;
  skipped: number;
  errors: number;
  api_calls: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export type ChangeState = 'applied' | 'held' | 'approved' | 'rejected' | 'superseded' | 'dry_run';

export interface VendorPriceChange {
  id: string;
  run_id: string;
  product_id: string;
  vendor_sku: string | null;
  old_dealer_cost: number | null;
  new_dealer_cost: number | null;
  old_promo_cost: number | null;
  new_promo_cost: number | null;
  old_msrp: number | null;
  new_msrp: number | null;
  old_map_price: number | null;
  new_map_price: number | null;
  pct_change: number | null;
  old_preferred_vendor: string | null;
  new_preferred_vendor: string | null;
  preferred_changed: boolean | null;
  old_unit_price: number | null;
  new_unit_price: number | null;
  state: ChangeState;
  created_at: string;
  product?: { manufacturer: string; model_number: string; description: string | null } | null;
}

export type MapStatus = 'matched' | 'ambiguous' | 'not_found' | 'not_authorized' | 'inactive' | 'discontinued' | 'ignored' | 'missing';

export interface SkuCandidate {
  sku: string | null;
  mfgPN: string | null;
  mfgCode: string | null;
  description: string | null;
  status: string;
  price: number | null;
}

export interface VendorSkuMapRow {
  id: string;
  product_id: string;
  vendor_sku: string | null;
  mfg_pn: string | null;
  vendor_description: string | null;
  status: MapStatus;
  match_method: 'auto' | 'manual' | null;
  candidates: SkuCandidate[] | null;
  last_checked_at: string | null;
  product?: { manufacturer: string; model_number: string; description: string | null; discontinued: boolean | null } | null;
}

// ── Labels ──────────────────────────────────────────────────────────────────

export const FREQUENCY_LABELS: Record<VendorFrequency, string> = {
  manual: 'Manual only',
  every_6h: 'Every 6 hours',
  every_12h: 'Every 12 hours',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
};

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const MAP_STATUS_LABELS: Record<MapStatus, string> = {
  matched: 'Matched',
  ambiguous: 'Needs a SKU picked',
  not_found: 'Not found at vendor',
  not_authorized: 'Not authorized',
  inactive: 'Inactive',
  discontinued: 'Discontinued',
  ignored: 'Ignored',
  missing: 'Missing from latest list',
};

/** "2:00 AM" from 'HH:MM[:SS]'. */
export function formatRunTime(t: string): string {
  const [h, m] = t.split(':').map(Number);
  const hour12 = ((h + 11) % 12) + 1;
  return `${hour12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export function describeSchedule(c: Pick<VendorConnection, 'enabled' | 'frequency' | 'run_time' | 'run_weekday' | 'run_monthday'>): string {
  if (!c.enabled || c.frequency === 'manual') return 'Manual runs only';
  const at = `${formatRunTime(c.run_time)} ET`;
  switch (c.frequency) {
    case 'every_6h': return `Every 6 hours from ${at}`;
    case 'every_12h': return `Every 12 hours from ${at}`;
    case 'daily': return `Daily at ${at}`;
    case 'weekly': return `${WEEKDAYS[c.run_weekday]}s at ${at}`;
    case 'monthly': return `Monthly on day ${c.run_monthday} at ${at}`;
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────

const CONNECTION_COLS = '*';
const RUN_COLS = '*';

export async function fetchConnections(): Promise<VendorConnection[]> {
  const { data, error } = await supabase.from('vendor_connections').select(CONNECTION_COLS).order('display_name');
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorConnection[];
}

export async function fetchRuns(connectionId: string, limit = 20): Promise<VendorSyncRun[]> {
  const { data, error } = await supabase.from('vendor_sync_runs').select(RUN_COLS)
    .eq('connection_id', connectionId).order('created_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorSyncRun[];
}

const PRODUCT_JOIN = 'product:product_catalog(manufacturer, model_number, description)';

export type RunChangeFilter = 'all' | 'up' | 'down' | 'flip' | 'held' | 'linked';

/**
 * A run's changes, filtered on the server so each filter sees its own first
 * `limit` rows. 'held' = over the threshold (held in an apply run, would be
 * held in a dry run).
 */
export async function fetchRunChanges(
  runId: string, filter: RunChangeFilter = 'all', threshold = 40, limit = 1000,
): Promise<VendorPriceChange[]> {
  let q = supabase.from('vendor_price_changes').select(`*, ${PRODUCT_JOIN}`).eq('run_id', runId);
  if (filter === 'up') q = q.gt('pct_change', 0);
  if (filter === 'down') q = q.lt('pct_change', 0);
  if (filter === 'flip') q = q.eq('preferred_changed', true);
  if (filter === 'held') q = q.or(`pct_change.gt.${threshold},pct_change.lt.${-threshold}`);
  if (filter === 'linked') q = q.is('old_dealer_cost', null);
  const { data, error } = await q.order('pct_change', { ascending: filter === 'down', nullsFirst: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorPriceChange[];
}

export async function fetchHeldChanges(connectionId: string): Promise<VendorPriceChange[]> {
  const { data, error } = await supabase.from('vendor_price_changes').select(`*, ${PRODUCT_JOIN}`)
    .eq('connection_id', connectionId).eq('state', 'held').order('created_at', { ascending: false }).limit(1000);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorPriceChange[];
}

const MAP_PRODUCT_JOIN = 'product:product_catalog(manufacturer, model_number, description, discontinued)';

export async function fetchMapByStatus(connectionId: string, status: MapStatus, limit = 500): Promise<VendorSkuMapRow[]> {
  const { data, error } = await supabase.from('vendor_sku_map').select(`*, ${MAP_PRODUCT_JOIN}`)
    .eq('connection_id', connectionId).eq('status', status).order('updated_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorSkuMapRow[];
}

/** Counts per map status, for the Needs Attention tabs. */
export async function fetchMapCounts(connectionId: string): Promise<Partial<Record<MapStatus, number>>> {
  const statuses: MapStatus[] = ['matched', 'ambiguous', 'not_found', 'not_authorized', 'inactive', 'discontinued', 'ignored', 'missing'];
  const entries = await Promise.all(statuses.map(async (s) => {
    const { count } = await supabase.from('vendor_sku_map').select('id', { count: 'exact', head: true })
      .eq('connection_id', connectionId).eq('status', s);
    return [s, count ?? 0] as const;
  }));
  return Object.fromEntries(entries);
}

export async function countHeld(connectionId: string): Promise<number> {
  const { count } = await supabase.from('vendor_price_changes').select('id', { count: 'exact', head: true })
    .eq('connection_id', connectionId).eq('state', 'held');
  return count ?? 0;
}

// ── Writes ──────────────────────────────────────────────────────────────────

export type ConnectionSettings = Pick<VendorConnection,
  'enabled' | 'environment' | 'frequency' | 'run_time' | 'run_weekday' | 'run_monthday' | 'apply_mode'
  | 'change_threshold_pct' | 'capture_promo' | 'recompute_sell_price' | 'expected_every_days'>;

export async function saveConnectionSettings(id: string, settings: Partial<ConnectionSettings>): Promise<VendorConnection> {
  const { data, error } = await supabase.from('vendor_connections').update(settings).eq('id', id).select(CONNECTION_COLS).single();
  if (error) throw new Error(error.message);
  return data as VendorConnection;
}

export async function decideChanges(ids: string[], approve: boolean): Promise<{ decided: number; superseded: number }> {
  const { data, error } = await supabase.rpc('vendor_decide_changes', { p_ids: ids, p_approve: approve });
  if (error) throw new Error(error.message);
  return data as { decided: number; superseded: number };
}

/** Pick the vendor SKU for an ambiguous product (or enter one by hand). */
export async function setManualSku(mapId: string, candidate: Pick<SkuCandidate, 'sku' | 'mfgPN' | 'mfgCode' | 'description'>) {
  const { error } = await supabase.from('vendor_sku_map').update({
    vendor_sku: candidate.sku, mfg_pn: candidate.mfgPN, mfg_code: candidate.mfgCode,
    vendor_description: candidate.description, status: 'matched', match_method: 'manual',
    candidates: null, matched_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).eq('id', mapId);
  if (error) throw new Error(error.message);
}

/** Stop (or resume) checking a product against this vendor. */
export async function setIgnored(mapId: string, ignored: boolean) {
  const { error } = await supabase.from('vendor_sku_map').update({
    status: ignored ? 'ignored' : 'not_found', last_checked_at: null, updated_at: new Date().toISOString(),
  }).eq('id', mapId);
  if (error) throw new Error(error.message);
}

// ── Edge function ───────────────────────────────────────────────────────────

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('vendor-price-sync', { body });
  if (error) {
    const ctx = (error as { context?: Response }).context;
    const detail = ctx ? await ctx.json().catch(() => null) : null;
    throw new Error(detail?.error ?? error.message);
  }
  return data as T;
}

export interface ConnectorStatus {
  connectors: Record<string, { sandbox: string[]; production: string[] }>;  // missing secret names
  cronSecretSet: boolean;
}

export interface TestQuote {
  line: number; sku: string | null; mfgPN: string | null; mfgCode: string | null;
  status: string; description: string | null; price: number | null; msrp: number | null; qty: number | null;
}

export interface TestResult {
  ok: boolean;
  environment: VendorEnvironment;
  error?: string;
  regularMs?: number;
  totalMs?: number;
  requested?: { line: number; sku?: string; mfgPN?: string }[];
  regular?: TestQuote[];
  promo?: TestQuote[];
}

export const fetchConnectorStatus = () => invoke<ConnectorStatus>({ op: 'status' });
export const testConnection = (connectionId: string, input: { mfgPNs?: string[]; skus?: string[] } = {}) =>
  invoke<TestResult>({ op: 'test', connectionId, ...input });
export const startRun = (connectionId: string, mode?: 'apply' | 'dry_run') =>
  invoke<{ run: VendorSyncRun }>({ op: 'run', connectionId, mode });
export const cancelRun = (connectionId: string) => invoke<{ canceled: number }>({ op: 'cancel', connectionId });

// ── Price lists (file connections) ──────────────────────────────────────────

export interface VendorPriceList {
  id: string;
  connection_id: string;
  file_name: string;
  storage_path: string | null;
  price_date: string;            // YYYY-MM-DD
  row_count: number;
  rows_loaded: number;
  status: 'loading' | 'matching' | 'ready';
  sku_rows: number | null;
  part_rows: number | null;
  new_rows: number | null;
  ambiguous_rows: number | null;
  matched_at: string | null;
  created_at: string;
}

/** One staged row, as the browser sends it (numbers already parsed). */
export interface PriceListRowInput {
  row_no: number;
  brand: string | null;
  sku: string | null;
  model: string | null;
  name: string | null;
  vendor_part: string | null;
  product_category: string | null;
  main_category: string | null;
  description: string | null;
  short_description: string | null;
  list_price: number | null;
  map_price: number | null;
  dealer: number | null;
  qty: number | null;
  unit_width: number | null;
  unit_height: number | null;
  unit_length: number | null;
  unit_weight: number | null;
  upc: string | null;
  image_url: string | null;
  date_added: string | null;
  date_discontinued: string | null;
}

export interface PriceListRow extends PriceListRowInput {
  id: number;
  list_id: string;
  brand_key: string;
  match: 'sku' | 'part' | 'new' | 'ambiguous' | 'removed' | 'skip' | null;
  candidates: { product_id: string; manufacturer: string; model_number: string }[] | null;
}

export interface BrandQueueRow {
  brand_key: string;
  brand: string;
  total: number;
  in_catalog: number;
  new_count: number;
  ambiguous: number;
  skipped: number;
  manufacturer: string | null;
  keep_updated: boolean;
  source: 'learned' | 'manual' | null;
  categories: Record<string, number>;
}

export type CatalogActionKind = 'add' | 'discontinue' | 'remove' | 'remove_vendor_price' | 'link';

export interface CatalogAction {
  id: string;
  batch_id: string;
  action: CatalogActionKind;
  connection_id: string | null;
  list_id: string | null;
  product_id: string | null;
  manufacturer: string;
  model_number: string;
  brand: string | null;
  done_at: string;
  undone_at: string | null;
}

export const CATALOG_ACTION_LABELS: Record<CatalogActionKind, string> = {
  add: 'Added to catalog',
  discontinue: 'Marked discontinued',
  remove: 'Removed from catalog',
  remove_vendor_price: 'Vendor price removed',
  link: 'Linked from price list',
};

async function rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

/** Admins, or people on the Settings allow-list `vendor_price_list_users`. */
export const canUploadPriceLists = () => rpc<boolean>('vendor_can_upload');

export async function fetchPriceLists(connectionId: string, limit = 12): Promise<VendorPriceList[]> {
  const { data, error } = await supabase.from('vendor_price_lists').select('*')
    .eq('connection_id', connectionId).order('created_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorPriceList[];
}

export type UploadStage = 'saving' | 'staging' | 'matching' | 'done';

const ROW_BATCH = 1000;
const MATCH_RANGE = 3000;

/**
 * Stage a parsed price list and match it to the catalog. Each step is a short
 * RPC so none hits the API statement timeout. Returns the ready list.
 */
export async function uploadPriceList(
  connection: VendorConnection, file: File, priceDate: string, rows: PriceListRowInput[],
  onProgress: (stage: UploadStage, done: number, total: number) => void,
): Promise<VendorPriceList> {
  onProgress('saving', 0, 1);
  const path = `${connection.key}/${priceDate}-${Date.now()}-${file.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  // The original file is kept for audit; a failed copy doesn't stop the upload.
  const { error: upErr } = await supabase.storage.from('vendor-price-lists').upload(path, file, { upsert: false });
  const listId = await rpc<string>('vendor_price_list_create', {
    p_connection_id: connection.id, p_file_name: file.name, p_storage_path: upErr ? null : path,
    p_price_date: priceDate, p_row_count: rows.length,
  });

  for (let i = 0; i < rows.length; i += ROW_BATCH) {
    onProgress('staging', i, rows.length);
    await rpc('vendor_price_list_add_rows', { p_list_id: listId, p_rows: rows.slice(i, i + ROW_BATCH) });
  }

  await matchPriceList(listId, rows.reduce((m, r) => Math.max(m, r.row_no), 0), (done, total) => onProgress('matching', done, total));
  onProgress('done', 1, 1);
  const { data, error } = await supabase.from('vendor_price_lists').select('*').eq('id', listId).single();
  if (error) throw new Error(error.message);
  return data as VendorPriceList;
}

/**
 * Match a staged list to the catalog: SKUs, then brand manufacturers, then part
 * numbers. Also used to re-check an existing list after brand changes.
 */
export async function matchPriceList(listId: string, maxRow: number, onProgress: (done: number, total: number) => void = () => {}) {
  const ranges: [number, number][] = [];
  for (let from = 1; from <= maxRow; from += MATCH_RANGE) ranges.push([from, Math.min(maxRow, from + MATCH_RANGE - 1)]);
  const steps = ranges.length * 2 + 1;
  let step = 0;
  for (const [from, to] of ranges) {
    onProgress(step++, steps);
    await rpc('vendor_price_list_match', { p_list_id: listId, p_pass: 1, p_from: from, p_to: to });
  }
  onProgress(step++, steps);
  await rpc('vendor_price_list_learn_brands', { p_list_id: listId });
  for (const [from, to] of ranges) {
    onProgress(step++, steps);
    await rpc('vendor_price_list_match', { p_list_id: listId, p_pass: 2, p_from: from, p_to: to });
  }
  await rpc('vendor_price_list_finish_match', { p_list_id: listId });
}

export const startPriceListRun = (listId: string, mode: 'dry_run' | 'apply') =>
  rpc<string>('vendor_price_list_start_run', { p_list_id: listId, p_mode: mode });

/** Work through a price-list run until it's done (or `shouldStop` says so). */
export async function drivePriceListRun(
  runId: string, onProgress: (processed: number, total: number) => void, shouldStop: () => boolean = () => false,
): Promise<{ done: boolean; missing?: number; added?: number }> {
  for (;;) {
    if (shouldStop()) return { done: false };
    const r = await rpc<{ done: boolean; processed: number; total: number; missing?: number; added?: number }>(
      'vendor_price_list_step', { p_run_id: runId, p_limit: 250 });
    onProgress(r.processed, r.total);
    if (r.done) return r;
  }
}

export const cancelPriceListRun = (runId: string) => rpc<void>('vendor_price_list_cancel', { p_run_id: runId });

export const fetchBrandQueue = (listId: string) => rpc<BrandQueueRow[]>('vendor_price_list_brands', { p_list_id: listId });

export async function fetchListRows(
  listId: string, opts: { brandKey?: string; match?: PriceListRow['match'] } = {}, limit = 2000,
): Promise<PriceListRow[]> {
  let q = supabase.from('vendor_price_list_rows').select('*').eq('list_id', listId);
  if (opts.brandKey) q = q.eq('brand_key', opts.brandKey);
  if (opts.match) q = q.eq('match', opts.match);
  const { data, error } = await q.order('row_no').limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as PriceListRow[];
}

export const fetchCatalogManufacturers = () =>
  rpc<{ manufacturer: string; products: number }[]>('vendor_catalog_manufacturers');

export const addBrandProducts = (
  listId: string, brandKey: string, manufacturer: string, rowNos: number[] | null, keepUpdated: boolean | null,
) => rpc<{ added: number; skipped: number; batch_id: string }>('vendor_add_brand_products', {
  p_list_id: listId, p_brand_key: brandKey, p_manufacturer: manufacturer, p_row_nos: rowNos, p_keep_updated: keepUpdated,
});

export const setBrand = (connectionId: string, brandKey: string, brand: string, manufacturer: string | null, keepUpdated: boolean) =>
  rpc<void>('vendor_set_brand', {
    p_connection_id: connectionId, p_brand_key: brandKey, p_brand: brand, p_manufacturer: manufacturer, p_keep_updated: keepUpdated,
  });

export const linkListRow = (listId: string, rowNo: number, productId: string) =>
  rpc<void>('vendor_price_list_link', { p_list_id: listId, p_row_no: rowNo, p_product_id: productId });

// ── Catalog actions (any connection) ────────────────────────────────────────

export type CatalogActKind = 'discontinue' | 'remove' | 'remove_vendor_price';

export const catalogAct = (action: CatalogActKind, productIds: string[], connectionId: string) =>
  rpc<{ done: number; batch_id: string }>('vendor_catalog_act', {
    p_action: action, p_product_ids: productIds, p_connection_id: connectionId,
  });

export const undoCatalogActions = (ids: string[]) =>
  rpc<{ undone: number; failed: number }>('vendor_catalog_undo', { p_action_ids: ids });

export async function fetchCatalogActions(connectionId: string, limit = 500): Promise<CatalogAction[]> {
  const { data, error } = await supabase.from('vendor_catalog_actions')
    .select('id, batch_id, action, connection_id, list_id, product_id, manufacturer, model_number, brand, done_at, undone_at')
    .eq('connection_id', connectionId).is('undone_at', null).order('done_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as CatalogAction[];
}

export async function countCatalogActions(connectionId: string): Promise<number> {
  const { count } = await supabase.from('vendor_catalog_actions').select('id', { count: 'exact', head: true })
    .eq('connection_id', connectionId).is('undone_at', null);
  return count ?? 0;
}

/** Days since a file connection's last price list, and whether it's overdue. */
export function priceListAge(latest: VendorPriceList | null | undefined, expectedEveryDays: number | null) {
  if (!latest) return { days: null as number | null, overdue: true };
  const days = Math.floor((Date.now() - new Date(latest.created_at).getTime()) / 86_400_000);
  return { days, overdue: expectedEveryDays !== null && days > expectedEveryDays };
}

// ── Price-list uploaders (Settings) ─────────────────────────────────────────

export async function fetchPriceListUploaders(): Promise<string> {
  const { data, error } = await supabase.from('review_config').select('value').eq('key', 'vendor_price_list_users').maybeSingle();
  if (error) throw new Error(error.message);
  return (data?.value as string | undefined) ?? '';
}

export async function savePriceListUploaders(value: string): Promise<void> {
  const { error } = await supabase.from('review_config').update({ value }).eq('key', 'vendor_price_list_users');
  if (error) throw new Error(error.message);
}

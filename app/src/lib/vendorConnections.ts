// Vendor Connections — data layer (admin-only feature).
//
// Tables are read directly under RLS (admins only); anything that talks to a
// partner API goes through the `vendor-price-sync` edge function, which holds
// the credentials. Plan: Product Spec/vendor-connections-plan.md.

import { supabase } from './supabase';

export type VendorEnvironment = 'sandbox' | 'production';
export type VendorFrequency = 'manual' | 'every_6h' | 'every_12h' | 'daily' | 'weekly' | 'monthly';

export interface VendorConnection {
  id: string;
  key: string;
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
  trigger: 'scheduled' | 'manual';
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

export type MapStatus = 'matched' | 'ambiguous' | 'not_found' | 'not_authorized' | 'inactive' | 'discontinued' | 'ignored';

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
  product?: { manufacturer: string; model_number: string; description: string | null } | null;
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

export type RunChangeFilter = 'all' | 'up' | 'down' | 'flip' | 'held';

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

export async function fetchMapByStatus(connectionId: string, status: MapStatus, limit = 500): Promise<VendorSkuMapRow[]> {
  const { data, error } = await supabase.from('vendor_sku_map').select(`*, ${PRODUCT_JOIN}`)
    .eq('connection_id', connectionId).eq('status', status).order('updated_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as VendorSkuMapRow[];
}

/** Counts per map status, for the Needs Attention tabs. */
export async function fetchMapCounts(connectionId: string): Promise<Partial<Record<MapStatus, number>>> {
  const statuses: MapStatus[] = ['matched', 'ambiguous', 'not_found', 'not_authorized', 'inactive', 'discontinued', 'ignored'];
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
  | 'change_threshold_pct' | 'capture_promo' | 'recompute_sell_price'>;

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

// Products → Vendor Connections (admin only).
// One card per partner-API connection: status, test, run now / dry run, live
// progress, run history with price changes, and a Needs Attention area (held
// big changes, products needing a SKU picked, not found / not authorized).
// Schedules are edited under Settings → Vendor Connections.

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, CheckCircle2, Download, FlaskConical, Loader2, Play, PlugZap, RefreshCw,
  Settings as SettingsIcon, Square, XCircle,
} from 'lucide-react';
import {
  cancelRun, countHeld, decideChanges, describeSchedule, fetchConnections, fetchConnectorStatus, fetchHeldChanges,
  fetchMapByStatus, fetchMapCounts, fetchRunChanges, fetchRuns, setIgnored, setManualSku, startRun, testConnection,
  MAP_STATUS_LABELS,
  type ConnectorStatus, type MapStatus, type RunChangeFilter, type TestResult, type VendorConnection, type VendorPriceChange,
  type VendorSkuMapRow, type VendorSyncRun,
} from '../../lib/vendorConnections';

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${Number(n).toFixed(1)}%`;
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
const th = 'px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-text-secondary text-left';
const td = 'px-3 py-2';

function Badge({ tone, children }: { tone: 'green' | 'amber' | 'navy' | 'gray' | 'red'; children: React.ReactNode }) {
  const tones = {
    green: 'bg-green-50 text-green-700 border-green-200',
    amber: 'bg-amber-50 text-amber-700 border-amber-200',
    navy: 'bg-navy/10 text-navy border-navy/20',
    gray: 'bg-gray-50 text-text-secondary border-border',
    red: 'bg-red-50 text-red-700 border-red-200',
  };
  return <span className={`inline-flex items-center gap-1 text-[11px] font-semibold rounded border px-1.5 py-0.5 ${tones[tone]}`}>{children}</span>;
}

const RUN_TONE: Record<string, 'green' | 'amber' | 'navy' | 'gray' | 'red'> = {
  completed: 'green', running: 'navy', queued: 'navy', failed: 'red', canceled: 'gray',
};

export function VendorConnectionsSection() {
  const [connections, setConnections] = useState<VendorConnection[] | null>(null);
  const [status, setStatus] = useState<ConnectorStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setConnections(await fetchConnections());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
    fetchConnectorStatus().then(setStatus).catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchConnections()
      .then((c) => { if (!cancelled) setConnections(c); })
      .catch((e) => { if (!cancelled) setError(e.message); });
    fetchConnectorStatus()
      .then((s) => { if (!cancelled) setStatus(s); })
      .catch(() => { if (!cancelled) setStatus(null); });
    return () => { cancelled = true; };
  }, []);

  if (error) {
    return (
      <div className="bg-white border border-border rounded-xl p-6 text-sm text-red-700">
        Couldn't load vendor connections: {error}
        <p className="text-xs text-text-secondary mt-1">If this is a new install, the <code>add_vendor_connections.sql</code> migration may not have been run yet.</p>
      </div>
    );
  }
  if (!connections) return <div className="py-10 flex justify-center"><Loader2 size={18} className="animate-spin text-navy" /></div>;

  return (
    <div className="space-y-5">
      <div className="bg-white border border-border rounded-xl shadow-sm p-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold text-navy">Vendor Connections</div>
            <p className="text-xs text-fg-2 mt-0.5 max-w-3xl">
              Live pricing from distributor partner APIs. Each connection refreshes its vendor's price on every catalog
              product that carries it (preferred or alternate), re-ranks the vendors and updates the catalog cost and sell price.
              Changes larger than the connection's threshold wait here for approval.
            </p>
          </div>
          <Link to="/settings#vendor-connections" className="btn-secondary flex items-center gap-2 text-sm">
            <SettingsIcon size={14} /> Schedule &amp; settings
          </Link>
        </div>
      </div>

      {connections.map((c) => (
        <ConnectionCard key={c.id} connection={c} status={status} onChanged={load} />
      ))}
    </div>
  );
}

// ── One connection ──────────────────────────────────────────────────────────

type CardTab = 'runs' | 'held' | 'ambiguous' | 'not_found' | 'flagged';

function ConnectionCard({ connection: c, status, onChanged }: {
  connection: VendorConnection; status: ConnectorStatus | null; onChanged: () => void;
}) {
  const [runs, setRuns] = useState<VendorSyncRun[] | null>(null);
  const [counts, setCounts] = useState<Partial<Record<MapStatus, number>>>({});
  const [held, setHeld] = useState(0);
  const [tab, setTab] = useState<CardTab>('runs');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const [testInput, setTestInput] = useState('');
  // Inline confirmation for Run now (window.confirm is suppressed in some embedded browsers).
  const [confirmRun, setConfirmRun] = useState(false);

  const missing = status?.connectors[c.key]?.[c.environment] ?? null;
  const active = runs?.find((r) => r.status === 'queued' || r.status === 'running') ?? null;

  const refresh = useCallback(async () => {
    const [r, m, h] = await Promise.all([fetchRuns(c.id), fetchMapCounts(c.id), countHeld(c.id)]);
    setRuns(r);
    setCounts(m);
    setHeld(h);
  }, [c.id]);

  useEffect(() => { refresh().catch((e) => setMessage({ tone: 'err', text: e.message })); }, [refresh]);

  // Poll while a run is going (and the tab is visible).
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 5000);
    return () => clearInterval(t);
  }, [active, refresh]);

  const act = async (name: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(name);
    setMessage(null);
    try {
      await fn();
      if (ok) setMessage({ tone: 'ok', text: ok });
      await refresh();
      onChanged();
    } catch (e) {
      setMessage({ tone: 'err', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const runTest = () => act('test', async () => {
    const parts = testInput.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    const skus = parts.filter((p) => /^\d+$/.test(p));
    const mfgPNs = parts.filter((p) => !/^\d+$/.test(p));
    const r = await testConnection(c.id, { skus, mfgPNs });
    setTest(r);
    if (!r.ok) throw new Error(r.error ?? 'Test failed');
  });

  const sandbox = c.environment === 'sandbox';
  const tabs: { key: CardTab; label: string; count?: number }[] = [
    { key: 'runs', label: 'Run history' },
    { key: 'held', label: 'Held changes', count: held },
    { key: 'ambiguous', label: 'Needs a SKU', count: counts.ambiguous ?? 0 },
    { key: 'not_found', label: 'Not found', count: counts.not_found ?? 0 },
    { key: 'flagged', label: 'Not authorized / discontinued',
      count: (counts.not_authorized ?? 0) + (counts.discontinued ?? 0) + (counts.inactive ?? 0) },
  ];

  return (
    <div className="bg-white border border-border rounded-xl shadow-sm">
      {/* Header */}
      <div className="p-6 border-b border-border">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-navy/10 flex items-center justify-center flex-shrink-0">
              <PlugZap size={18} className="text-navy" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-base font-semibold text-navy">{c.display_name}</span>
                <Badge tone={sandbox ? 'amber' : 'green'}>{sandbox ? 'Sandbox' : 'Production'}</Badge>
                <Badge tone={c.apply_mode === 'auto' && !sandbox ? 'navy' : 'gray'}>
                  {c.apply_mode === 'auto' && !sandbox ? 'Auto-apply' : 'Dry run'}
                </Badge>
                {missing === null ? null : missing.length === 0
                  ? <Badge tone="green"><CheckCircle2 size={11} /> Credentials set</Badge>
                  : <Badge tone="red"><XCircle size={11} /> Missing {missing.join(', ')}</Badge>}
              </div>
              <div className="text-xs text-text-secondary mt-1">
                Maintains <span className="font-semibold">{c.vendor_name}</span> pricing · {describeSchedule(c)}
                {c.enabled && c.next_run_at && <> · next run {when(c.next_run_at)}</>}
              </div>
              {c.last_run_at && (
                <div className="text-xs text-text-secondary mt-0.5">
                  Last run {when(c.last_run_at)} — <span className="font-medium">{c.last_status ?? '—'}</span>
                </div>
              )}
              {sandbox && (
                <div className="text-xs text-amber-700 mt-1">
                  Sandbox runs are dry runs on a 500-product sample. They never change the catalog or save SKU matches.
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={runTest} disabled={!!busy} className="btn-secondary flex items-center gap-1.5 text-sm disabled:opacity-50">
              {busy === 'test' ? <Loader2 size={14} className="animate-spin" /> : <FlaskConical size={14} />} Test connection
            </button>
            {active ? (
              <button
                onClick={() => act('cancel', () => cancelRun(c.id), 'Run canceled.')}
                disabled={!!busy}
                className="btn-secondary flex items-center gap-1.5 text-sm disabled:opacity-50"
              >
                {busy === 'cancel' ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} />} Cancel run
              </button>
            ) : (
              <>
                <button
                  onClick={() => act('dry', () => startRun(c.id, 'dry_run'), 'Dry run started. Nothing in the catalog will change.')}
                  disabled={!!busy}
                  className="btn-secondary flex items-center gap-1.5 text-sm disabled:opacity-50"
                >
                  {busy === 'dry' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Dry run
                </button>
                <button
                  onClick={() => setConfirmRun(true)}
                  disabled={!!busy || sandbox || confirmRun}
                  title={sandbox ? 'Switch the connection to Production in Settings to update the catalog' : undefined}
                  className="btn-primary flex items-center gap-1.5 text-sm disabled:opacity-50"
                >
                  {busy === 'run' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />} Run now
                </button>
              </>
            )}
          </div>
        </div>

        {confirmRun && !active && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm text-amber-900">
              Refresh {c.vendor_name} pricing in the catalog now? Changes within ±{c.change_threshold_pct}% apply immediately;
              bigger ones are held for approval.
            </p>
            <div className="flex items-center gap-2">
              <button onClick={() => setConfirmRun(false)} className="btn-secondary text-sm">Cancel</button>
              <button
                onClick={() => { setConfirmRun(false); act('run', () => startRun(c.id, 'apply'), 'Run started.'); }}
                className="btn-primary text-sm"
              >
                Update the catalog
              </button>
            </div>
          </div>
        )}

        {/* Test input */}
        <div className="mt-4 flex items-center gap-2 flex-wrap">
          <input
            value={testInput}
            onChange={(e) => setTestInput(e.target.value)}
            placeholder="Optional: part numbers or vendor SKUs to test (comma-separated). Blank = 5 catalog samples."
            className="input flex-1 min-w-[280px] text-sm"
          />
        </div>

        {message && (
          <div className={`mt-3 text-sm rounded-lg px-3 py-2 border ${message.tone === 'ok'
            ? 'text-green-700 bg-green-50 border-green-200' : 'text-red-700 bg-red-50 border-red-200'}`}>
            {message.text}
          </div>
        )}

        {test?.ok && <TestResultTable result={test} onClose={() => setTest(null)} />}

        {active && <RunProgress run={active} />}
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b border-border px-4 overflow-x-auto">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={[
              'flex items-center gap-1.5 px-3 py-2.5 text-sm font-semibold border-b-2 -mb-px whitespace-nowrap',
              tab === t.key ? 'border-orange text-navy' : 'border-transparent text-fg-2 hover:text-navy',
            ].join(' ')}
          >
            {t.label}
            {t.count !== undefined && t.count > 0 && (
              <span className={`text-[10px] rounded-full px-1.5 py-0.5 ${t.key === 'held' || t.key === 'ambiguous' ? 'bg-orange text-white' : 'bg-gray-100 text-text-secondary'}`}>
                {t.count.toLocaleString()}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="p-4">
        {tab === 'runs' && <RunHistory runs={runs} threshold={c.change_threshold_pct} />}
        {tab === 'held' && <HeldChanges connectionId={c.id} threshold={c.change_threshold_pct} onDecided={refresh} />}
        {tab === 'ambiguous' && <MapList connectionId={c.id} statuses={['ambiguous']} onChanged={refresh} />}
        {tab === 'not_found' && <MapList connectionId={c.id} statuses={['not_found', 'ignored']} onChanged={refresh} />}
        {tab === 'flagged' && <MapList connectionId={c.id} statuses={['not_authorized', 'discontinued', 'inactive']} onChanged={refresh} />}
      </div>
    </div>
  );
}

// ── Test result ─────────────────────────────────────────────────────────────

function TestResultTable({ result, onClose }: { result: TestResult; onClose: () => void }) {
  const promoBySku = new Map((result.promo ?? []).filter((q) => q.sku).map((q) => [q.sku!, q.price]));
  return (
    <div className="mt-4 border border-green-200 rounded-lg overflow-hidden">
      <div className="flex items-center justify-between bg-green-50 px-3 py-2 text-sm text-green-800">
        <span className="flex items-center gap-1.5">
          <CheckCircle2 size={14} /> Connected to the {result.environment} API — {result.regular?.length ?? 0} result line(s) in {result.regularMs} ms
        </span>
        <button onClick={onClose} className="text-xs text-green-800 hover:underline">Close</button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            <th className={th}>Line</th><th className={th}>Vendor SKU</th><th className={th}>Mfr part #</th>
            <th className={th}>Mfr code</th><th className={th}>Status</th><th className={th}>Description</th>
            <th className={`${th} text-right`}>Regular</th><th className={`${th} text-right`}>Promo</th>
            <th className={`${th} text-right`}>MSRP</th><th className={`${th} text-right`}>Qty</th>
          </tr></thead>
          <tbody>
            {(result.regular ?? []).map((q, i) => (
              <tr key={i} className="border-t border-border">
                <td className={td}>{q.line}</td>
                <td className={`${td} font-mono`}>{q.sku ?? '—'}</td>
                <td className={`${td} font-mono`}>{q.mfgPN ?? '—'}</td>
                <td className={td}>{q.mfgCode ?? '—'}</td>
                <td className={td}>{q.status}</td>
                <td className={`${td} max-w-[280px] truncate`} title={q.description ?? ''}>{q.description ?? '—'}</td>
                <td className={`${td} text-right`}>{money(q.price)}</td>
                <td className={`${td} text-right`}>{money(q.sku ? promoBySku.get(q.sku) : null)}</td>
                <td className={`${td} text-right`}>{money(q.msrp)}</td>
                <td className={`${td} text-right`}>{q.qty ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Live progress ───────────────────────────────────────────────────────────

function RunProgress({ run }: { run: VendorSyncRun }) {
  const total = run.total_items ?? 0;
  const done = Math.min(run.processed, total || run.processed);
  const pctDone = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="mt-4 border border-navy/20 bg-navy/5 rounded-lg p-3">
      <div className="flex items-center justify-between text-sm text-navy font-medium">
        <span className="flex items-center gap-1.5">
          <Loader2 size={14} className="animate-spin" />
          {run.status === 'queued' ? 'Starting…' : `${run.mode === 'dry_run' ? 'Dry run' : 'Updating prices'} — ${done.toLocaleString()} of ${total.toLocaleString()} products`}
        </span>
        <span>{pctDone}%</span>
      </div>
      <div className="h-2 bg-white rounded-full mt-2 overflow-hidden">
        <div className="h-full bg-orange transition-all" style={{ width: `${pctDone}%` }} />
      </div>
      <div className="text-xs text-text-secondary mt-2">
        {run.changed.toLocaleString()} {run.mode === 'dry_run' ? 'would change' : 'changed'} · {run.unchanged.toLocaleString()} unchanged
        · {run.held.toLocaleString()} held · {run.matched.toLocaleString()} newly matched · {run.ambiguous.toLocaleString()} need a SKU
        · {run.not_found.toLocaleString()} not found · {run.api_calls.toLocaleString()} API calls
        {run.error && <span className="text-red-700"> · last error: {run.error}</span>}
      </div>
      <div className="text-[11px] text-text-secondary mt-1">
        Runs continue in the background every few minutes; you can leave this page.
      </div>
    </div>
  );
}

// ── Run history ─────────────────────────────────────────────────────────────

function RunHistory({ runs, threshold }: { runs: VendorSyncRun[] | null; threshold: number }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!runs) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (runs.length === 0) return <p className="text-sm text-text-secondary">No runs yet. Use Test connection, then Dry run.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-border">
          <th className={th}>Started</th><th className={th}>Trigger</th><th className={th}>Mode</th><th className={th}>Status</th>
          <th className={`${th} text-right`}>Products</th><th className={`${th} text-right`}>Changed</th>
          <th className={`${th} text-right`}>Held</th><th className={`${th} text-right`}>Unchanged</th>
          <th className={`${th} text-right`}>Need SKU</th><th className={`${th} text-right`}>Not found</th>
          <th className={`${th} text-right`}>API calls</th>
        </tr></thead>
        <tbody>
          {runs.map((r) => (
            <Fragment key={r.id}>
              <tr
                className="border-b border-border hover:bg-gray-50 cursor-pointer"
                onClick={() => setOpen(open === r.id ? null : r.id)}
              >
                <td className={`${td} whitespace-nowrap`}>{when(r.started_at ?? r.created_at)}</td>
                <td className={td}>{r.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}</td>
                <td className={td}>{r.mode === 'dry_run' ? 'Dry run' : 'Apply'}{r.environment === 'sandbox' ? ' (sandbox)' : ''}</td>
                <td className={td}>
                  <Badge tone={RUN_TONE[r.status] ?? 'gray'}>{r.status}</Badge>
                  {r.error && <span className="ml-1.5 text-xs text-red-700" title={r.error}><AlertTriangle size={12} className="inline" /></span>}
                </td>
                <td className={`${td} text-right`}>{r.processed.toLocaleString()}{r.total_items ? ` / ${r.total_items.toLocaleString()}` : ''}</td>
                <td className={`${td} text-right font-semibold`}>{r.changed.toLocaleString()}</td>
                <td className={`${td} text-right`}>{r.held.toLocaleString()}</td>
                <td className={`${td} text-right`}>{r.unchanged.toLocaleString()}</td>
                <td className={`${td} text-right`}>{r.ambiguous.toLocaleString()}</td>
                <td className={`${td} text-right`}>{r.not_found.toLocaleString()}</td>
                <td className={`${td} text-right`}>{r.api_calls.toLocaleString()}</td>
              </tr>
              {open === r.id && (
                <tr className="border-b border-border bg-gray-50/60">
                  <td colSpan={11} className="p-3">
                    {r.error && <div className="text-xs text-red-700 mb-2">Error: {r.error}</div>}
                    <RunChanges run={r} threshold={threshold} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type ChangeFilter = RunChangeFilter;

/** Badge text for a change: dry-run rows over the threshold read "would hold". */
function stateLabel(c: VendorPriceChange, threshold?: number) {
  if (c.state === 'dry_run' && threshold !== undefined && c.pct_change !== null && Math.abs(c.pct_change) > threshold) return 'would hold';
  return c.state.replace('_', ' ');
}

function exportCsv(name: string, changes: VendorPriceChange[]) {
  const head = ['Manufacturer', 'Model', 'Vendor SKU', 'Old dealer cost', 'New dealer cost', 'Change %', 'Old promo', 'New promo',
    'Old MSRP', 'New MSRP', 'Old preferred', 'New preferred', 'Old sell price', 'New sell price', 'State'];
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = changes.map((c) => [c.product?.manufacturer, c.product?.model_number, c.vendor_sku, c.old_dealer_cost, c.new_dealer_cost,
    c.pct_change, c.old_promo_cost, c.new_promo_cost, c.old_msrp, c.new_msrp, c.old_preferred_vendor, c.new_preferred_vendor,
    c.old_unit_price, c.new_unit_price, c.state].map(cell).join(','));
  const blob = new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function RunChanges({ run, threshold }: { run: VendorSyncRun; threshold: number }) {
  const [filter, setFilter] = useState<ChangeFilter>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Rows are kept with the query they answer, so a filter switch shows the spinner.
  const key = `${run.id}|${filter}|${threshold}`;
  const [loaded, setLoaded] = useState<{ key: string; rows: VendorPriceChange[] } | null>(null);
  const changes = loaded?.key === key ? loaded.rows : null;

  useEffect(() => {
    let live = true;
    fetchRunChanges(run.id, filter, threshold)
      .then((rows) => { if (live) setLoaded({ key: `${run.id}|${filter}|${threshold}`, rows }); })
      .catch((e) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [run.id, filter, threshold]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (changes ?? []).filter((c) =>
      !term || `${c.product?.manufacturer} ${c.product?.model_number} ${c.vendor_sku}`.toLowerCase().includes(term));
  }, [changes, search]);

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!changes) return <Loader2 size={16} className="animate-spin text-navy" />;
  const empty = changes.length === 0 && filter === 'all';
  if (empty) return <p className="text-xs text-text-secondary">No price changes in this run.</p>;

  return (
    <div>
      <div className="flex items-center gap-2 flex-wrap mb-2">
        {(['all', 'up', 'down', 'flip', 'held'] as ChangeFilter[]).map((f) => (
          <button key={f} onClick={() => setFilter(f)}
            className={`text-xs rounded-full px-2.5 py-1 border ${filter === f ? 'bg-navy text-white border-navy' : 'bg-white border-border text-text-secondary'}`}>
            {{ all: 'All', up: 'Increases', down: 'Decreases', flip: 'Preferred vendor changed', held: run.mode === 'dry_run' ? 'Would hold' : `Over ±${threshold}%` }[f]}
          </button>
        ))}
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search manufacturer / model" className="input text-xs py-1 w-56" />
        <span className="text-xs text-text-secondary">{shown.length.toLocaleString()} of {changes.length.toLocaleString()}{changes.length === 1000 ? ' (first 1,000)' : ''}</span>
        <button onClick={() => exportCsv(`vendor-price-changes-${run.id.slice(0, 8)}.csv`, shown)}
          className="ml-auto text-xs flex items-center gap-1 text-navy hover:underline">
          <Download size={12} /> CSV
        </button>
      </div>
      <ChangeTable changes={shown.slice(0, 300)} threshold={run.mode === 'dry_run' ? threshold : undefined} />
      {shown.length > 300 && <p className="text-xs text-text-secondary mt-1">Showing the first 300 — export CSV for all of them.</p>}
    </div>
  );
}

function ChangeTable({ changes, selected, onToggle, threshold }: {
  changes: VendorPriceChange[]; selected?: Set<string>; onToggle?: (id: string) => void;
  /** Set for dry runs: rows over it are labelled "would hold". */
  threshold?: number;
}) {
  return (
    <div className="overflow-x-auto bg-white border border-border rounded-lg">
      <table className="w-full text-xs">
        <thead className="bg-gray-50"><tr>
          {onToggle && <th className={th} />}
          <th className={th}>Product</th><th className={th}>SKU</th>
          <th className={`${th} text-right`}>Dealer cost</th><th className={`${th} text-right`}>Change</th>
          <th className={`${th} text-right`}>Promo</th><th className={th}>Preferred vendor</th>
          <th className={`${th} text-right`}>Sell price</th><th className={th}>State</th>
        </tr></thead>
        <tbody>
          {changes.map((c) => {
            const up = (c.pct_change ?? 0) > 0;
            return (
              <tr key={c.id} className="border-t border-border">
                {onToggle && (
                  <td className={td}><input type="checkbox" checked={selected?.has(c.id) ?? false} onChange={() => onToggle(c.id)} /></td>
                )}
                <td className={td}>
                  <div className="font-medium text-text-primary">{c.product?.manufacturer} {c.product?.model_number}</div>
                  <div className="text-text-secondary truncate max-w-[280px]" title={c.product?.description ?? ''}>{c.product?.description}</div>
                </td>
                <td className={`${td} font-mono`}>{c.vendor_sku ?? '—'}</td>
                <td className={`${td} text-right whitespace-nowrap`}>{money(c.old_dealer_cost)} → <span className="font-semibold">{money(c.new_dealer_cost)}</span></td>
                <td className={`${td} text-right font-semibold ${up ? 'text-red-700' : 'text-green-700'}`}>{pct(c.pct_change)}</td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  {c.old_promo_cost === c.new_promo_cost ? money(c.new_promo_cost) : <>{money(c.old_promo_cost)} → {money(c.new_promo_cost)}</>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {c.preferred_changed ? <span className="font-semibold text-orange">{c.old_preferred_vendor} → {c.new_preferred_vendor}</span> : (c.new_preferred_vendor ?? c.old_preferred_vendor ?? '—')}
                </td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  {c.new_unit_price !== null && c.new_unit_price !== c.old_unit_price
                    ? <>{money(c.old_unit_price)} → {money(c.new_unit_price)}</> : money(c.old_unit_price)}
                </td>
                <td className={td}>
                  {(() => {
                    const label = stateLabel(c, threshold);
                    const tone = c.state === 'held' || label === 'would hold' ? 'amber' : c.state === 'applied' || c.state === 'approved' ? 'green' : 'gray';
                    return <Badge tone={tone}>{label}</Badge>;
                  })()}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── Held changes ────────────────────────────────────────────────────────────

function HeldChanges({ connectionId, threshold, onDecided }: { connectionId: string; threshold: number; onDecided: () => void }) {
  const [changes, setChanges] = useState<VendorPriceChange[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchHeldChanges(connectionId).then((c) => { setChanges(c); setSelected(new Set()); }).catch((e) => setNote(e.message));
  }, [connectionId]);
  useEffect(() => { load(); }, [load]);

  const decide = async (approve: boolean) => {
    setBusy(true);
    try {
      const r = await decideChanges([...selected], approve);
      setNote(`${approve ? 'Approved' : 'Rejected'} ${r.decided}.${r.superseded ? ` ${r.superseded} had a newer price already and were skipped.` : ''}`);
      load();
      onDecided();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!changes) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (changes.length === 0) return <p className="text-sm text-text-secondary">Nothing held. Changes over ±{threshold}% show up here for approval.</p>;

  const allSelected = selected.size === changes.length;
  return (
    <div>
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <label className="text-xs flex items-center gap-1.5">
          <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(changes.map((c) => c.id)))} />
          Select all ({changes.length.toLocaleString()})
        </label>
        <button onClick={() => decide(true)} disabled={busy || selected.size === 0} className="btn-primary text-xs py-1 disabled:opacity-50">
          Approve {selected.size || ''}
        </button>
        <button onClick={() => decide(false)} disabled={busy || selected.size === 0} className="btn-secondary text-xs py-1 disabled:opacity-50">
          Reject {selected.size || ''}
        </button>
        {busy && <Loader2 size={14} className="animate-spin text-navy" />}
        {note && <span className="text-xs text-text-secondary">{note}</span>}
      </div>
      <ChangeTable
        changes={changes}
        selected={selected}
        onToggle={(id) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; })}
      />
    </div>
  );
}

// ── Mapping lists ───────────────────────────────────────────────────────────

function MapList({ connectionId, statuses, onChanged }: { connectionId: string; statuses: MapStatus[]; onChanged: () => void }) {
  const [rows, setRows] = useState<VendorSkuMapRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const key = statuses.join(',');

  const load = useCallback(() => {
    Promise.all(key.split(',').map((s) => fetchMapByStatus(connectionId, s as MapStatus)))
      .then((lists) => setRows(lists.flat()))
      .catch((e) => setError(e.message));
  }, [connectionId, key]);
  useEffect(() => { load(); }, [load]);

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    try { await fn(); load(); onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!rows) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (rows.length === 0) return <p className="text-sm text-text-secondary">Nothing here.</p>;

  return (
    <div className="space-y-2">
      {statuses.includes('ambiguous') && (
        <p className="text-xs text-text-secondary">
          The vendor returned more than one SKU for these part numbers (or one from a different manufacturer). Pick the right one once;
          after that the product is priced by that SKU.
        </p>
      )}
      <div className="overflow-x-auto bg-white border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            <th className={th}>Product</th><th className={th}>Looked up as</th><th className={th}>Status</th>
            <th className={th}>{statuses.includes('ambiguous') ? 'Candidates' : 'Vendor SKU'}</th>
            <th className={th}>Last checked</th><th className={th} />
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border align-top">
                <td className={td}>
                  <div className="font-medium text-text-primary">{r.product?.manufacturer} {r.product?.model_number}</div>
                  <div className="text-text-secondary truncate max-w-[260px]" title={r.product?.description ?? ''}>{r.product?.description}</div>
                </td>
                <td className={`${td} font-mono`}>{r.mfg_pn ?? '—'}</td>
                <td className={td}>{MAP_STATUS_LABELS[r.status]}</td>
                <td className={td}>
                  {r.status === 'ambiguous' ? (
                    <div className="space-y-1">
                      {(r.candidates ?? []).map((cand, i) => (
                        <div key={i} className="flex items-center gap-2">
                          <button
                            disabled={!!busy || !cand.sku}
                            onClick={() => run(r.id, () => setManualSku(r.id, cand))}
                            className="text-[11px] font-semibold text-navy border border-navy/30 rounded px-1.5 py-0.5 hover:bg-navy/5 disabled:opacity-50"
                          >
                            Use {cand.sku}
                          </button>
                          <span className="text-text-secondary">
                            {cand.mfgPN} · code {cand.mfgCode ?? '?'} · {cand.status} · {money(cand.price)}
                            {cand.description && <> · {cand.description}</>}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span className="font-mono">{r.vendor_sku ?? '—'}</span>
                  )}
                </td>
                <td className={`${td} whitespace-nowrap`}>{when(r.last_checked_at)}</td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  {busy === r.id ? <Loader2 size={12} className="animate-spin inline" /> : r.status === 'ignored' ? (
                    <button onClick={() => run(r.id, () => setIgnored(r.id, false))} className="text-[11px] text-navy hover:underline">Check again</button>
                  ) : (
                    <button onClick={() => run(r.id, () => setIgnored(r.id, true))} className="text-[11px] text-text-secondary hover:underline"
                      title="Stop checking this product against this vendor">Ignore</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length >= 500 && <p className="text-xs text-text-secondary">Showing the most recent 500.</p>}
    </div>
  );
}

// Products → Vendor Connections.
// API connections (TD SYNNEX): status, test, run now / dry run, live progress,
// run history with price changes, and a Needs Attention area (held big
// changes, products needing a SKU picked, not found / not authorized, with
// catalog actions). Schedules are edited under Settings → Vendor Connections.
// File connections (Midwich) render PriceListCard: monthly price-list uploads.
// Admins see everything; people on the price-list allow-list see only the
// price-list cards, without the admin-only actions.

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2, FlaskConical, Loader2, Play, PlugZap, RefreshCw, Settings as SettingsIcon, Square, XCircle,
} from 'lucide-react';
import {
  cancelRun, countHeld, describeSchedule, fetchConnections, fetchConnectorStatus, fetchMapCounts, fetchRuns,
  startRun, testConnection,
  type ConnectorStatus, type MapStatus, type TestResult, type VendorConnection, type VendorSyncRun,
} from '../../lib/vendorConnections';
import { Badge, CatalogChanges, HeldChanges, MapList, RunHistory } from './vendorUi';
import { money, td, th, when } from './vendorFormat';
import { PriceListCard } from './PriceListCard';

export function VendorConnectionsSection({ isAdmin = true }: { isAdmin?: boolean }) {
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
    if (isAdmin) fetchConnectorStatus().then(setStatus).catch(() => setStatus(null));
  }, [isAdmin]);

  useEffect(() => {
    let cancelled = false;
    fetchConnections()
      .then((c) => { if (!cancelled) setConnections(c); })
      .catch((e) => { if (!cancelled) setError(e.message); });
    if (isAdmin) {
      fetchConnectorStatus()
        .then((s) => { if (!cancelled) setStatus(s); })
        .catch(() => { if (!cancelled) setStatus(null); });
    }
    return () => { cancelled = true; };
  }, [isAdmin]);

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
              Distributor pricing for the catalog, from partner APIs (refreshed on a schedule) or monthly price lists
              (uploaded here). Each connection updates its vendor's price on every catalog product that carries it, re-ranks
              the vendors and updates the catalog cost and sell price. Changes larger than the threshold wait for approval.
            </p>
          </div>
          {isAdmin && (
            <Link to="/settings#vendor-connections" className="btn-secondary flex items-center gap-2 text-sm">
              <SettingsIcon size={14} /> Schedule &amp; settings
            </Link>
          )}
        </div>
      </div>

      {connections.filter((c) => isAdmin || c.kind === 'file').map((c) => (c.kind === 'file'
        ? <PriceListCard key={c.id} connection={c} isAdmin={isAdmin} onChanged={load} />
        : <ConnectionCard key={c.id} connection={c} status={status} onChanged={load} />
      ))}
    </div>
  );
}

// ── One connection ──────────────────────────────────────────────────────────

type CardTab = 'runs' | 'held' | 'ambiguous' | 'not_found' | 'flagged' | 'changes';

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
    { key: 'changes', label: 'Catalog changes' },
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
        {tab === 'ambiguous' && <MapList connectionId={c.id} vendorName={c.vendor_name} isAdmin statuses={['ambiguous']} onChanged={refresh} />}
        {tab === 'not_found' && <MapList connectionId={c.id} vendorName={c.vendor_name} isAdmin statuses={['not_found', 'ignored']} onChanged={refresh} />}
        {tab === 'flagged' && <MapList connectionId={c.id} vendorName={c.vendor_name} isAdmin statuses={['not_authorized', 'discontinued', 'inactive']} onChanged={refresh} />}
        {tab === 'changes' && <CatalogChanges connectionId={c.id} onChanged={refresh} />}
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


// Shared pieces of the Vendor Connections screens: formatting helpers, run
// history with price changes, held changes, and the product lists (Needs a
// SKU, Not found, flagged) with catalog actions.

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, Loader2 } from 'lucide-react';
import {
  catalogAct, decideChanges, fetchCatalogActions, fetchHeldChanges, fetchMapByStatus, fetchRunChanges, setIgnored, setManualSku,
  undoCatalogActions, CATALOG_ACTION_LABELS, MAP_STATUS_LABELS,
  type CatalogAction, type CatalogActKind, type MapStatus, type RunChangeFilter, type VendorPriceChange, type VendorSkuMapRow,
  type VendorSyncRun,
} from '../../lib/vendorConnections';
import { RUN_TONE, money, pct, td, th, when } from './vendorFormat';

export function Badge({ tone, children }: { tone: 'green' | 'amber' | 'navy' | 'gray' | 'red'; children: React.ReactNode }) {
  const tones = {
    green: 'bg-green-50 text-green-700 border-green-200',
    amber: 'bg-amber-50 text-amber-700 border-amber-200',
    navy: 'bg-navy/10 text-navy border-navy/20',
    gray: 'bg-gray-50 text-text-secondary border-border',
    red: 'bg-red-50 text-red-700 border-red-200',
  };
  return <span className={`inline-flex items-center gap-1 text-[11px] font-semibold rounded border px-1.5 py-0.5 ${tones[tone]}`}>{children}</span>;
}


// ── Run history ─────────────────────────────────────────────────────────────

export function RunHistory({ runs, threshold, emptyText = 'No runs yet. Use Test connection, then Dry run.' }: {
  runs: VendorSyncRun[] | null; threshold: number; emptyText?: string;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (!runs) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (runs.length === 0) return <p className="text-sm text-text-secondary">{emptyText}</p>;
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
                <td className={td}>{r.trigger === 'scheduled' ? 'Scheduled' : r.trigger === 'upload' ? 'Price list' : 'Manual'}</td>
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

export function RunChanges({ run, threshold }: { run: VendorSyncRun; threshold: number }) {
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
        {((run.trigger === 'upload' ? ['all', 'up', 'down', 'flip', 'held', 'linked'] : ['all', 'up', 'down', 'flip', 'held']) as ChangeFilter[]).map((f) => (
          <button key={f} onClick={() => setFilter(f)}
            className={`text-xs rounded-full px-2.5 py-1 border ${filter === f ? 'bg-navy text-white border-navy' : 'bg-white border-border text-text-secondary'}`}>
            {{ all: 'All', up: 'Increases', down: 'Decreases', flip: 'Preferred vendor changed', held: run.mode === 'dry_run' ? 'Would hold' : `Over ±${threshold}%`, linked: 'Newly linked' }[f]}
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

export function ChangeTable({ changes, selected, onToggle, threshold }: {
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

export function HeldChanges({ connectionId, threshold, onDecided }: { connectionId: string; threshold: number; onDecided: () => void }) {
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

const ACTION_TEXT: Record<CatalogActKind, { button: string; confirm: (n: number, vendor: string) => string; done: string }> = {
  discontinue: {
    button: 'Mark discontinued',
    confirm: (n) => `Mark ${n} product${n === 1 ? '' : 's'} as discontinued? They stay in the catalog with a Discontinued flag, and vendor updates stop checking them.`,
    done: 'marked discontinued',
  },
  remove: {
    button: 'Remove from catalog',
    confirm: (n) => `Remove ${n} product${n === 1 ? '' : 's'} from the catalog? They disappear from search, Catalog Check and vendor updates, and imports won't bring them back. You can restore them under Catalog changes.`,
    done: 'removed from the catalog',
  },
  remove_vendor_price: {
    button: 'Remove vendor price',
    confirm: (n, vendor) => `Remove the ${vendor} price from ${n} product${n === 1 ? '' : 's'}? The products stay, priced by their other vendors, and ${vendor} stops checking them.`,
    done: 'vendor price removed',
  },
};

/**
 * Products in one or more map statuses (Needs a SKU, Not found, flagged,
 * Missing from list). Admins get catalog actions per row and in bulk; each is
 * logged and can be undone under Catalog changes.
 */
export function MapList({ connectionId, vendorName, statuses, onChanged, isAdmin = true, intro }: {
  connectionId: string; vendorName: string; statuses: MapStatus[]; onChanged: () => void; isAdmin?: boolean; intro?: React.ReactNode;
}) {
  const [rows, setRows] = useState<VendorSkuMapRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<{ action: CatalogActKind; ids: string[] } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const key = statuses.join(',');
  const withActions = isAdmin && !statuses.includes('ambiguous');

  const load = useCallback(() => {
    Promise.all(key.split(',').map((s) => fetchMapByStatus(connectionId, s as MapStatus)))
      .then((lists) => { setRows(lists.flat()); setSelected(new Set()); })
      .catch((e) => setError(e.message));
  }, [connectionId, key]);
  useEffect(() => { load(); }, [load]);

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    try { await fn(); load(); onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const doAction = async (action: CatalogActKind, productIds: string[]) => {
    setConfirm(null);
    setBusy('bulk');
    setNote(null);
    try {
      const r = await catalogAct(action, productIds, connectionId);
      setNote(`${r.done.toLocaleString()} ${ACTION_TEXT[action].done}. Undo under Catalog changes.`);
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!rows) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (rows.length === 0) return <div className="space-y-2">{intro}<p className="text-sm text-text-secondary">Nothing here.</p>{note && <p className="text-xs text-green-700">{note}</p>}</div>;

  const productIds = (ids: Set<string>) => rows.filter((r) => ids.has(r.id)).map((r) => r.product_id);
  const allSelected = selected.size === rows.length;
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="space-y-2">
      {intro}
      {statuses.includes('ambiguous') && (
        <p className="text-xs text-text-secondary">
          The vendor returned more than one SKU for these part numbers (or one from a different manufacturer). Pick the right one once;
          after that the product is priced by that SKU.
        </p>
      )}

      {withActions && (
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs flex items-center gap-1.5">
            <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} />
            Select all ({rows.length.toLocaleString()})
          </label>
          {(Object.keys(ACTION_TEXT) as CatalogActKind[]).map((a) => (
            <button key={a} disabled={!!busy || selected.size === 0}
              onClick={() => setConfirm({ action: a, ids: productIds(selected) })}
              className={`${a === 'remove' ? 'btn-secondary text-red-700' : 'btn-secondary'} text-xs py-1 disabled:opacity-50`}>
              {a === 'remove_vendor_price' ? `Remove ${vendorName} price` : ACTION_TEXT[a].button} {selected.size || ''}
            </button>
          ))}
          {busy === 'bulk' && <Loader2 size={14} className="animate-spin text-navy" />}
          {note && <span className="text-xs text-green-700">{note}</span>}
        </div>
      )}

      {confirm && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm text-amber-900">{ACTION_TEXT[confirm.action].confirm(confirm.ids.length, vendorName)}</p>
          <div className="flex items-center gap-2">
            <button onClick={() => setConfirm(null)} className="btn-secondary text-sm">Cancel</button>
            <button onClick={() => doAction(confirm.action, confirm.ids)} className="btn-primary text-sm">
              {confirm.action === 'remove_vendor_price' ? `Remove ${vendorName} price` : ACTION_TEXT[confirm.action].button}
            </button>
          </div>
        </div>
      )}

      <div className="overflow-x-auto bg-white border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            {withActions && <th className={th} />}
            <th className={th}>Product</th><th className={th}>Looked up as</th><th className={th}>Status</th>
            <th className={th}>{statuses.includes('ambiguous') ? 'Candidates' : 'Vendor SKU'}</th>
            <th className={th}>Last checked</th><th className={th} />
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border align-top">
                {withActions && <td className={td}><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>}
                <td className={td}>
                  <div className="font-medium text-text-primary flex items-center gap-1.5">
                    {r.product?.manufacturer} {r.product?.model_number}
                    {r.product?.discontinued && <Badge tone="gray">Discontinued</Badge>}
                  </div>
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
                            disabled={!!busy || !cand.sku || !isAdmin}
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
                  {!isAdmin ? null : busy === r.id ? <Loader2 size={12} className="animate-spin inline" /> : (
                    <div className="flex flex-col items-end gap-0.5">
                      {withActions && (
                        <>
                          {!r.product?.discontinued && (
                            <button onClick={() => setConfirm({ action: 'discontinue', ids: [r.product_id] })} className="text-[11px] text-navy hover:underline">
                              Mark discontinued
                            </button>
                          )}
                          <button onClick={() => setConfirm({ action: 'remove', ids: [r.product_id] })} className="text-[11px] text-red-700 hover:underline">
                            Remove from catalog
                          </button>
                          {r.status !== 'ignored' && (
                            <button onClick={() => setConfirm({ action: 'remove_vendor_price', ids: [r.product_id] })} className="text-[11px] text-text-secondary hover:underline">
                              Remove {vendorName} price
                            </button>
                          )}
                        </>
                      )}
                      {r.status === 'ignored' ? (
                        <button onClick={() => run(r.id, () => setIgnored(r.id, false))} className="text-[11px] text-navy hover:underline">Check again</button>
                      ) : r.status === 'ambiguous' || r.status === 'not_found' ? (
                        <button onClick={() => run(r.id, () => setIgnored(r.id, true))} className="text-[11px] text-text-secondary hover:underline"
                          title="Stop checking this product against this vendor">Ignore</button>
                      ) : null}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length >= 500 && <p className="text-xs text-text-secondary">Showing the most recent 500 per status.</p>}
    </div>
  );
}

/** Logged catalog actions for a connection, newest first, with Undo. */
export function CatalogChanges({ connectionId, onChanged }: { connectionId: string; onChanged: () => void }) {
  const [actions, setActions] = useState<CatalogAction[] | null>(null);
  const [kind, setKind] = useState<CatalogAction['action'] | 'all'>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchCatalogActions(connectionId).then((a) => { setActions(a); setSelected(new Set()); }).catch((e) => setError(e.message));
  }, [connectionId]);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => (actions ?? []).filter((a) => kind === 'all' || a.action === kind), [actions, kind]);

  const undo = async (ids: string[]) => {
    setBusy(true);
    setNote(null);
    try {
      const r = await undoCatalogActions(ids);
      setNote(`Undid ${r.undone}.${r.failed ? ` ${r.failed} couldn't be undone (for example, the product is already back in the catalog).` : ''}`);
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!actions) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (actions.length === 0) {
    return <p className="text-sm text-text-secondary">No catalog changes yet. Products added, discontinued or removed from these screens show up here, with Undo.</p>;
  }
  const allSelected = shown.length > 0 && shown.every((a) => selected.has(a.id));
  const kinds = [...new Set(actions.map((a) => a.action))];

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        {(['all', ...kinds] as (CatalogAction['action'] | 'all')[]).map((k) => (
          <button key={k} onClick={() => setKind(k)}
            className={`text-xs rounded-full px-2.5 py-1 border ${kind === k ? 'bg-navy text-white border-navy' : 'bg-white border-border text-text-secondary'}`}>
            {k === 'all' ? 'All' : CATALOG_ACTION_LABELS[k]} ({(k === 'all' ? actions : actions.filter((a) => a.action === k)).length})
          </button>
        ))}
        <label className="text-xs flex items-center gap-1.5 ml-2">
          <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(shown.map((a) => a.id)))} />
          Select all
        </label>
        <button onClick={() => undo([...selected])} disabled={busy || selected.size === 0} className="btn-secondary text-xs py-1 disabled:opacity-50">
          Undo {selected.size || ''}
        </button>
        {busy && <Loader2 size={14} className="animate-spin text-navy" />}
        {note && <span className="text-xs text-text-secondary">{note}</span>}
      </div>
      <div className="overflow-x-auto bg-white border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            <th className={th} /><th className={th}>When</th><th className={th}>Change</th><th className={th}>Product</th><th className={th}>Brand</th><th className={th} />
          </tr></thead>
          <tbody>
            {shown.slice(0, 500).map((a) => (
              <tr key={a.id} className="border-t border-border">
                <td className={td}>
                  <input type="checkbox" checked={selected.has(a.id)}
                    onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; })} />
                </td>
                <td className={`${td} whitespace-nowrap`}>{when(a.done_at)}</td>
                <td className={td}><Badge tone={a.action === 'remove' ? 'red' : a.action === 'add' ? 'green' : 'gray'}>{CATALOG_ACTION_LABELS[a.action]}</Badge></td>
                <td className={`${td} font-medium text-text-primary`}>{a.manufacturer} {a.model_number}</td>
                <td className={td}>{a.brand ?? '—'}</td>
                <td className={`${td} text-right`}>
                  <button onClick={() => undo([a.id])} disabled={busy} className="text-[11px] text-navy hover:underline disabled:opacity-50">
                    {a.action === 'remove' ? 'Restore' : 'Undo'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

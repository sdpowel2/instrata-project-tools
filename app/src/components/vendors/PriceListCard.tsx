// A price-list (file) vendor connection, e.g. Midwich: no API, so each month
// someone uploads the vendor's price list. The upload is staged and matched to
// the catalog, then runs as a dry run; after review, Apply runs the same rows
// for real (changes over the threshold are held). New products are added by
// brand from the "New in price list" tab. Plan: Product Spec/vendor-price-lists-plan.md.

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, FileSpreadsheet, Loader2, Play, Square, Upload } from 'lucide-react';
import {
  cancelPriceListRun, countCatalogActions, countHeld, drivePriceListRun, fetchListRows, fetchMapCounts, fetchPriceLists,
  fetchRuns, linkListRow, matchPriceList, priceListAge, startPriceListRun, uploadPriceList,
  type MapStatus, type PriceListRow, type UploadStage, type VendorConnection, type VendorPriceList, type VendorSyncRun,
} from '../../lib/vendorConnections';
import { parsePriceListFile, type ParsedPriceList } from '../../lib/priceListFile';
import { Badge, CatalogChanges, HeldChanges, MapList, RunHistory } from './vendorUi';
import { money, td, th, when } from './vendorFormat';
import { BrandQueue } from './BrandQueue';

type Tab = 'runs' | 'held' | 'new' | 'match' | 'missing' | 'discontinued' | 'changes';

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dateLabel = (ymd: string) => { const [y, m, d] = ymd.split('-'); return `${m}/${d}/${y}`; };
const n = (v: number | null | undefined) => (v ?? 0).toLocaleString();

export function PriceListCard({ connection: c, isAdmin, onChanged }: {
  connection: VendorConnection; isAdmin: boolean; onChanged: () => void;
}) {
  const [lists, setLists] = useState<VendorPriceList[] | null>(null);
  const [runs, setRuns] = useState<VendorSyncRun[] | null>(null);
  const [counts, setCounts] = useState<Partial<Record<MapStatus, number>>>({});
  const [held, setHeld] = useState(0);
  const [changes, setChanges] = useState(0);
  const [tab, setTab] = useState<Tab>('runs');
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Upload panel.
  const [uploadOpen, setUploadOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedPriceList | null>(null);
  const [parsing, setParsing] = useState(false);
  const [priceDate, setPriceDate] = useState(today());
  const [stage, setStage] = useState<{ stage: UploadStage; done: number; total: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // A run this tab is driving.
  const [driving, setDriving] = useState<{ runId: string; mode: 'dry_run' | 'apply'; processed: number; total: number } | null>(null);
  const stopRef = useRef(false);
  const [confirmApply, setConfirmApply] = useState(false);

  const refresh = useCallback(async () => {
    const [l, r, m, h, a] = await Promise.all([
      fetchPriceLists(c.id), fetchRuns(c.id), fetchMapCounts(c.id),
      isAdmin ? countHeld(c.id) : Promise.resolve(0), isAdmin ? countCatalogActions(c.id) : Promise.resolve(0),
    ]);
    setLists(l); setRuns(r); setCounts(m); setHeld(h); setChanges(a);
  }, [c.id, isAdmin]);

  useEffect(() => { refresh().catch((e) => setMessage({ tone: 'err', text: e.message })); }, [refresh]);
  useEffect(() => () => { stopRef.current = true; }, []);

  const latest = lists?.[0] ?? null;
  const latestRuns = (runs ?? []).filter((r) => r.price_list_id && r.price_list_id === latest?.id);
  const lastDry = latestRuns.find((r) => r.mode === 'dry_run' && r.status === 'completed') ?? null;
  const dryStale = !!(lastDry && latest?.matched_at && lastDry.finished_at && latest.matched_at > lastDry.finished_at);
  const dryDone = dryStale ? null : lastDry;
  // A list still being read/matched (another tab or just now) isn't a failed upload yet.
  const listStuck = !!latest && latest.status !== 'ready' && Date.now() - new Date(latest.created_at).getTime() > 15 * 60_000;
  const [rematching, setRematching] = useState<string | null>(null);
  const lastApply = latestRuns.find((r) => r.mode === 'apply' && r.status === 'completed') ?? null;
  // Re-checked after it was applied (e.g. new matches): it can be applied again after a fresh dry run.
  const applyStale = !!(lastApply && latest?.matched_at && lastApply.finished_at && latest.matched_at > lastApply.finished_at);
  const applied = applyStale ? null : lastApply;
  const active = (runs ?? []).find((r) => r.status === 'queued' || r.status === 'running') ?? null;
  const age = priceListAge(latest, c.expected_every_days);

  const drive = async (runId: string, mode: 'dry_run' | 'apply') => {
    stopRef.current = false;
    setDriving({ runId, mode, processed: 0, total: 0 });
    try {
      const r = await drivePriceListRun(runId, (processed, total) => setDriving({ runId, mode, processed, total }), () => stopRef.current);
      await refresh();
      onChanged();
      if (r.done) {
        const run = (await fetchRuns(c.id, 5)).find((x) => x.id === runId);
        if (run) setMessage({ tone: 'ok', text: summary(run) });
      }
    } catch (e) {
      setMessage({ tone: 'err', text: (e as Error).message });
    } finally {
      setDriving(null);
    }
  };

  const pickFile = async (f: File | null) => {
    setFile(f);
    setParsed(null);
    setMessage(null);
    if (!f) return;
    setParsing(true);
    try {
      setParsed(await parsePriceListFile(f));
      const m = f.name.match(/(\d{2})(\d{2})(\d{2,4})/);   // e.g. ..._113026.xlsx
      if (m && Number(m[1]) <= 12) setPriceDate(`${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[1]}-${m[2]}`);
    } catch (e) {
      setMessage({ tone: 'err', text: (e as Error).message });
    } finally {
      setParsing(false);
    }
  };

  const startUpload = async () => {
    if (!file || !parsed) return;
    setMessage(null);
    try {
      const list = await uploadPriceList(c, file, priceDate, parsed.rows, (s, done, total) => setStage({ stage: s, done, total }));
      setStage(null);
      setUploadOpen(false);
      setFile(null);
      setParsed(null);
      await refresh();
      const runId = await startPriceListRun(list.id, 'dry_run');
      await drive(runId, 'dry_run');
    } catch (e) {
      setStage(null);
      setMessage({ tone: 'err', text: (e as Error).message });
      await refresh().catch(() => {});
    }
  };

  const startRun = async (mode: 'dry_run' | 'apply') => {
    if (!latest) return;
    setConfirmApply(false);
    setMessage(null);
    try {
      const runId = await startPriceListRun(latest.id, mode);
      await drive(runId, mode);
    } catch (e) {
      setMessage({ tone: 'err', text: (e as Error).message });
    }
  };

  const tabs: { key: Tab; label: string; count?: number; admin?: boolean; alert?: boolean }[] = [
    { key: 'runs', label: 'Run history' },
    { key: 'held', label: 'Held changes', count: held, admin: true, alert: true },
    { key: 'new', label: 'New in price list', count: latest?.new_rows ?? 0, admin: true },
    { key: 'match', label: 'Needs a match', count: latest?.ambiguous_rows ?? 0, admin: true, alert: true },
    { key: 'missing', label: 'Missing from list', count: counts.missing ?? 0 },
    { key: 'discontinued', label: 'Discontinued', count: (counts.discontinued ?? 0) + (counts.inactive ?? 0) },
    { key: 'changes', label: 'Catalog changes', count: changes, admin: true },
  ];
  const visibleTabs = tabs.filter((t) => isAdmin || !t.admin);
  const busy = !!driving || !!stage;

  return (
    <div className="bg-white border border-border rounded-xl shadow-sm">
      <div className="p-6 border-b border-border">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-navy/10 flex items-center justify-center flex-shrink-0">
              <FileSpreadsheet size={18} className="text-navy" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-base font-semibold text-navy">{c.display_name}</span>
                <Badge tone="navy">Price list</Badge>
                {latest && latest.status === 'ready' && !age.overdue && <Badge tone="green"><CheckCircle2 size={11} /> Up to date</Badge>}
                {latest && latest.status !== 'ready' && !listStuck && <Badge tone="navy">Reading the latest list…</Badge>}
                {age.overdue && <Badge tone="red">{latest ? `Overdue: last list ${age.days} days ago` : 'No price list yet'}</Badge>}
              </div>
              <div className="text-xs text-text-secondary mt-1">
                Maintains <span className="font-semibold">{c.vendor_name}</span> pricing from the vendor's monthly price list
                {c.expected_every_days ? <> (expected every {c.expected_every_days} days)</> : null}.
                Changes over ±{c.change_threshold_pct}% are held for approval.
              </div>
              {latest && (
                <div className="text-xs text-text-secondary mt-0.5">
                  Last price list <span className="font-medium">{dateLabel(latest.price_date)}</span> · {latest.file_name} · uploaded {when(latest.created_at)}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {active && !driving ? (
              <>
                <button onClick={() => drive(active.id, active.mode)} className="btn-primary flex items-center gap-1.5 text-sm">
                  <Play size={14} /> Continue {active.mode === 'dry_run' ? 'dry run' : 'update'}
                </button>
                <button
                  onClick={async () => { await cancelPriceListRun(active.id).catch((e) => setMessage({ tone: 'err', text: e.message })); await refresh(); }}
                  className="btn-secondary flex items-center gap-1.5 text-sm"
                >
                  <Square size={14} /> Cancel run
                </button>
              </>
            ) : driving ? (
              <button onClick={() => { stopRef.current = true; }} className="btn-secondary flex items-center gap-1.5 text-sm">
                <Square size={14} /> Pause
              </button>
            ) : (
              <button
                onClick={() => { setUploadOpen(true); fileInput.current?.click(); }}
                disabled={busy}
                className="btn-primary flex items-center gap-1.5 text-sm disabled:opacity-50"
              >
                <Upload size={14} /> Upload price list
              </button>
            )}
          </div>
        </div>

        <input
          ref={fileInput}
          type="file"
          accept=".xlsx,.xls,.csv"
          className="hidden"
          onChange={(e) => { pickFile(e.target.files?.[0] ?? null); e.target.value = ''; }}
        />

        {uploadOpen && !driving && (
          <div className="mt-4 rounded-lg border border-border bg-gray-50 p-4 space-y-3">
            <div
              onDragOver={(e) => { e.preventDefault(); if (!stage) setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); if (!stage) pickFile(e.dataTransfer.files?.[0] ?? null); }}
              onClick={() => { if (!stage) fileInput.current?.click(); }}
              className={`rounded-lg border-2 border-dashed px-4 py-6 text-center cursor-pointer transition-colors ${
                dragging ? 'border-orange bg-orange/5' : 'border-border bg-white hover:border-navy/40'}`}
            >
              <Upload size={20} className="mx-auto text-navy" />
              {file ? (
                <div className="mt-2 text-sm">
                  <span className="font-semibold text-text-primary">{file.name}</span>
                  <span className="text-text-secondary"> · click to choose a different file</span>
                </div>
              ) : (
                <div className="mt-2 text-sm text-text-secondary">
                  <span className="font-semibold text-navy">Choose the price list file</span> or drag it here (.xlsx or .csv)
                </div>
              )}
              {parsing && <Loader2 size={16} className="animate-spin text-navy mx-auto mt-2" />}
            </div>
            <label className="flex items-center gap-2">
              <span className="text-xs font-medium text-text-primary">Price date</span>
              <input type="date" value={priceDate} onChange={(e) => setPriceDate(e.target.value)} disabled={!!stage} className="input text-sm py-1 w-auto" />
            </label>
            {parsed && (
              <div className="text-xs text-text-secondary">
                <span className="font-semibold text-text-primary">{n(parsed.rows.length)} rows</span> from sheet “{parsed.sheetName}” ·
                {' '}{n(parsed.brands)} brands · {n(parsed.withPrice)} with a dealer price
                {parsed.unknownHeaders.length > 0 && <> · columns not used: {parsed.unknownHeaders.slice(0, 8).join(', ')}{parsed.unknownHeaders.length > 8 ? '…' : ''}</>}
              </div>
            )}
            {stage && (
              <div className="text-sm text-navy flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" />
                {stage.stage === 'saving' ? 'Saving the file…'
                  : stage.stage === 'staging' ? `Reading rows… ${n(stage.done)} of ${n(stage.total)}`
                  : stage.stage === 'matching' ? `Matching to the catalog… step ${stage.done + 1} of ${stage.total}` : 'Done'}
              </div>
            )}
            <div className="flex items-center gap-2">
              <button onClick={startUpload} disabled={!parsed || !!stage || !priceDate} className="btn-primary text-sm disabled:opacity-50">
                Upload and run a dry run
              </button>
              <button onClick={() => { setUploadOpen(false); setFile(null); setParsed(null); }} disabled={!!stage} className="btn-secondary text-sm disabled:opacity-50">
                Cancel
              </button>
              <span className="text-xs text-text-secondary">Nothing in the catalog changes until you apply the list.</span>
            </div>
          </div>
        )}

        {message && (
          <div className={`mt-3 text-sm rounded-lg px-3 py-2 border ${message.tone === 'ok'
            ? 'text-green-700 bg-green-50 border-green-200' : 'text-red-700 bg-red-50 border-red-200'}`}>
            {message.text}
          </div>
        )}

        {driving && (
          <div className="mt-4 border border-navy/20 bg-navy/5 rounded-lg p-3">
            <div className="flex items-center justify-between text-sm text-navy font-medium">
              <span className="flex items-center gap-1.5">
                <Loader2 size={14} className="animate-spin" />
                {driving.mode === 'dry_run' ? 'Dry run' : 'Updating prices'} — {n(driving.processed)} of {n(driving.total)} rows
              </span>
              <span>{driving.total ? Math.round((driving.processed / driving.total) * 100) : 0}%</span>
            </div>
            <div className="h-2 bg-white rounded-full mt-2 overflow-hidden">
              <div className="h-full bg-orange transition-all" style={{ width: `${driving.total ? (driving.processed / driving.total) * 100 : 0}%` }} />
            </div>
            <div className="text-[11px] text-text-secondary mt-1">Keep this page open until it finishes. If you leave, use Continue to pick up where it stopped.</div>
          </div>
        )}

        {latest && latest.status === 'ready' && !driving && (
          <div className="mt-4 rounded-lg border border-border p-3">
            <div className="text-sm text-text-primary">
              <span className="font-semibold">Price list {dateLabel(latest.price_date)}</span>: {n(latest.row_count)} rows ·{' '}
              {n(latest.sku_rows)} priced by SKU · {n(latest.part_rows)} newly linked · {n(latest.new_rows)} new (by brand) ·{' '}
              {n(latest.ambiguous_rows)} need a match
            </div>
            <div className="text-xs text-text-secondary mt-1">
              {applied ? <>Applied {when(applied.finished_at)}: {summary(applied)}</>
                : dryDone ? <>Dry run {when(dryDone.finished_at)}: {summary(dryDone)}</>
                : dryStale && applyStale ? 'Matches were re-checked after this list was applied. Run the dry run, then apply again to pick up the new matches.'
                : dryStale ? 'Matches were re-checked after the last dry run. Run the dry run again before applying.'
                : 'Not checked yet.'}
            </div>
            {!active && (!applied || isAdmin) && (
              <div className="mt-2 flex items-center gap-2 flex-wrap">
                {applied ? null : dryDone ? (
                  confirmApply ? (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 flex items-center gap-2 flex-wrap">
                      <span className="text-sm text-amber-900">
                        Update {c.vendor_name} pricing in the catalog from this list? Changes within ±{c.change_threshold_pct}% apply now;
                        bigger ones are held for approval.
                      </span>
                      <button onClick={() => setConfirmApply(false)} className="btn-secondary text-sm">Cancel</button>
                      <button onClick={() => startRun('apply')} className="btn-primary text-sm">Apply this price list</button>
                    </div>
                  ) : (
                    <button onClick={() => setConfirmApply(true)} className="btn-primary text-sm flex items-center gap-1.5">
                      <Play size={14} /> Apply this price list
                    </button>
                  )
                ) : (
                  <button onClick={() => startRun('dry_run')} className="btn-secondary text-sm">Run the dry run</button>
                )}
                {/* Always available to admins, including after the list was applied. */}
                {isAdmin && (
                  <button
                    disabled={!!rematching}
                    onClick={async () => {
                      setMessage(null);
                      try {
                        await matchPriceList(latest.id, latest.row_count, (d, t) => setRematching(`step ${d + 1} of ${t}`));
                        setMessage({ tone: 'ok', text: 'Matches re-checked. Run the dry run again to review the changes.' });
                        await refresh();
                      } catch (e) {
                        setMessage({ tone: 'err', text: (e as Error).message });
                      } finally {
                        setRematching(null);
                      }
                    }}
                    title="Match this list to the catalog again, e.g. after changing a brand's manufacturer"
                    className="btn-secondary text-sm disabled:opacity-50"
                  >
                    {rematching ? <><Loader2 size={14} className="animate-spin inline mr-1" />Re-checking… {rematching}</> : 'Re-check matches'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {listStuck && !stage && (
          <div className="mt-4 text-xs text-amber-700">
            The last upload ({latest.file_name}) didn't finish reading. Upload the file again.
          </div>
        )}
      </div>

      <div className="flex items-center gap-1 border-b border-border px-4 overflow-x-auto">
        {visibleTabs.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={[
              'flex items-center gap-1.5 px-3 py-2.5 text-sm font-semibold border-b-2 -mb-px whitespace-nowrap',
              tab === t.key ? 'border-orange text-navy' : 'border-transparent text-fg-2 hover:text-navy',
            ].join(' ')}>
            {t.label}
            {t.count !== undefined && t.count > 0 && (
              <span className={`text-[10px] rounded-full px-1.5 py-0.5 ${t.alert ? 'bg-orange text-white' : 'bg-gray-100 text-text-secondary'}`}>
                {t.count.toLocaleString()}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="p-4">
        {tab === 'runs' && <RunHistory runs={runs} threshold={c.change_threshold_pct} emptyText="No price lists yet. Upload one to run the first dry run." />}
        {tab === 'held' && isAdmin && <HeldChanges connectionId={c.id} threshold={c.change_threshold_pct} onDecided={refresh} />}
        {tab === 'new' && isAdmin && (latest?.status === 'ready'
          ? <BrandQueue connection={c} list={latest} onChanged={refresh} />
          : <p className="text-sm text-text-secondary">Upload a price list to see the products that aren't in the catalog yet.</p>)}
        {tab === 'match' && isAdmin && (latest ? <NeedsMatch list={latest} onChanged={refresh} /> : null)}
        {tab === 'missing' && (
          <MapList connectionId={c.id} vendorName={c.vendor_name} statuses={['missing']} onChanged={refresh} isAdmin={isAdmin}
            intro={<p className="text-xs text-text-secondary">
              These products carry a {c.vendor_name} price but weren't in the latest price list. Their price is left as it was.
              They may be discontinued or dropped by {c.vendor_name}.
            </p>} />
        )}
        {tab === 'discontinued' && (
          <MapList connectionId={c.id} vendorName={c.vendor_name} statuses={['discontinued', 'inactive']} onChanged={refresh} isAdmin={isAdmin}
            intro={<p className="text-xs text-text-secondary">The price list marks these products discontinued (Date Discontinued is set).</p>} />
        )}
        {tab === 'changes' && isAdmin && <CatalogChanges connectionId={c.id} onChanged={refresh} />}
      </div>
    </div>
  );
}

function summary(r: VendorSyncRun) {
  const dry = r.mode === 'dry_run';
  const parts = [
    `${n(r.changed)} ${dry ? 'would change' : 'changed'}`,
    `${n(r.held)} ${dry ? 'would be held' : 'held'}`,
    `${n(r.unchanged)} unchanged`,
    `${n(r.matched)} newly linked`,
    `${n(r.not_found)} missing from the list`,
    `${n(r.inactive)} discontinued`,
  ];
  if (!dry && r.added) parts.push(`${n(r.added)} added (brands kept up to date)`);
  return parts.join(' · ');
}

// ── Rows whose part number matches more than one catalog product ───────────

function NeedsMatch({ list, onChanged }: { list: VendorPriceList; onChanged: () => void }) {
  const [rows, setRows] = useState<PriceListRow[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchListRows(list.id, { match: 'ambiguous' }).then(setRows).catch((e) => setError(e.message));
  }, [list.id]);
  useEffect(() => { load(); }, [load]);

  const link = async (rowNo: number, productId: string) => {
    setBusy(rowNo);
    try { await linkListRow(list.id, rowNo, productId); load(); onChanged(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!rows) return <Loader2 size={16} className="animate-spin text-navy" />;
  if (rows.length === 0) return <p className="text-sm text-text-secondary">Nothing needs a match in the latest price list.</p>;
  return (
    <div className="space-y-2">
      <p className="text-xs text-text-secondary">
        These items' part numbers match more than one catalog product (usually the same item under two spellings of a
        manufacturer). Pick the product to price from this list; it's linked straight away and priced by SKU from then on.
      </p>
      <div className="overflow-x-auto bg-white border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            <th className={th}>Price list item</th><th className={th}>SKU</th><th className={`${th} text-right`}>Dealer</th><th className={th}>Catalog products</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border align-top">
                <td className={td}>
                  <div className="font-medium text-text-primary">{r.brand} {r.model}</div>
                  <div className="text-text-secondary truncate max-w-[280px]" title={r.description ?? ''}>{r.short_description ?? r.name}</div>
                </td>
                <td className={`${td} font-mono`}>{r.sku}</td>
                <td className={`${td} text-right`}>{money(r.dealer)}</td>
                <td className={td}>
                  {busy === r.row_no ? <Loader2 size={12} className="animate-spin" /> : (
                    <div className="space-y-1">
                      {(r.candidates ?? []).map((cand) => (
                        <button key={cand.product_id} onClick={() => link(r.row_no, cand.product_id)}
                          className="block text-[11px] font-semibold text-navy border border-navy/30 rounded px-1.5 py-0.5 hover:bg-navy/5">
                          Link to {cand.manufacturer} {cand.model_number}
                        </button>
                      ))}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

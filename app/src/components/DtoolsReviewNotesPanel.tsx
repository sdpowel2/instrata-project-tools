/**
 * D-Tools Catalog Check — Auto-Review panel for the dtools-review-notes function.
 *
 * Runs the catalog cost check against the live D-Tools project (dry run), lists
 * every product line with the note it would get, and lets a reviewer (admin):
 *   • price a line the catalog doesn't have (price + source + date) → note
 *     "Catalog price not found. <name> priced at $X from <source> on <date>."
 *   • press "Please Confirm Price" on any line → note asking the IC to send the
 *     quote / registration (custom DVLED, suspiciously low vendor pricing, …)
 *   • approve a flagged line as priced (e.g. ADI pricing the catalog lacks) →
 *     no note, and an earlier note is cleared; lapses if the cost changes
 *   • send the notes to the SI Review Notes field (CF14). Cost/price never change.
 *
 * "Run check" streams real progress (D-Tools fetch → catalog match → check),
 * then opens a walkthrough of the lines the catalog can't price. "Export PDF"
 * saves a branded record of the run (utils/exportCatalogCheckPDF.ts). Each send
 * is kept as a review; "Review history" lists them (CatalogCheckHistory.tsx).
 *
 * Price push (allow-listed admins only; the function decides, `canPushPrices`):
 * tick flagged lines and push their target cost + Priced From into D-Tools,
 * after a confirm dialog (CatalogPricePushDialog). Undo lives in Review history.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, CheckCircle2, Circle, Clock, Download, HelpCircle, ListChecks, Loader2, RefreshCw, Send, Tag, ThumbsUp, Upload, X,
} from 'lucide-react';
import {
  previewReviewNotesWithProgress, sendReviewNotes, reviewNotesStatus, saveReviewLineInput, deleteReviewLineInput, pushPrices,
  isOutstanding, type ReviewLine, type ReviewNotePush, type ReviewNotesResult, type ReviewNoteRule, type ReviewStage, type ReviewStageEvent,
} from '../lib/dtools/reviewNotes';
import { CatalogCheckWalkthrough } from './CatalogCheckWalkthrough';
import { CatalogCheckHistory } from './CatalogCheckHistory';
import { CatalogPricePushDialog } from './CatalogPricePushDialog';
import { exportCatalogCheckPDF } from '../utils/exportCatalogCheckPDF';

const RULE_CHIP: Record<ReviewNoteRule, { label: string; cls: string }> = {
  CHEAPER_SOURCE:      { label: 'Cheaper source',        cls: 'bg-amber-100 text-amber-800' },
  COST_MISMATCH:       { label: 'Cost mismatch',         cls: 'bg-red-100 text-red-700' },
  UNLISTED_VENDOR:     { label: 'Vendor not in catalog', cls: 'bg-amber-100 text-amber-800' },
  MISSING_PRICED_FROM: { label: 'Priced From blank',     cls: 'bg-amber-100 text-amber-800' },
  COST_VS_CATALOG:     { label: 'Cost vs catalog',       cls: 'bg-red-100 text-red-700' },
  NOT_IN_CATALOG:      { label: 'Not in catalog',        cls: 'bg-slate-100 text-slate-700' },
  REVIEWED_PRICE:      { label: 'Reviewed price',        cls: 'bg-blue-100 text-blue-700' },
  CONFIRM_PRICE:       { label: 'Confirm price',         cls: 'bg-purple-100 text-purple-700' },
  APPROVED:            { label: 'Approved',              cls: 'bg-green-100 text-green-700' },
};

const money = (n: number | null | undefined) =>
  typeof n === 'number' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A line needs the reviewer: it gets a note, or the catalog can't price it (and it isn't approved). */
const needsAttention = (l: ReviewLine) => l.rule !== 'APPROVED' && (!!l.note || (!l.inCatalog && !l.skipped));

export function DtoolsReviewNotesPanel({
  projectId, linked, isAdmin, projectNumber, projectName,
}: {
  projectId: string;
  linked: boolean;
  isAdmin: boolean;
  projectNumber?: string;   // PDF fallback when the function doesn't send meta
  projectName?: string;
}) {
  const [result, setResult] = useState<ReviewNotesResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'attention' | 'all'>('attention');
  const [sending, setSending] = useState(false);
  const [push, setPush] = useState<ReviewNotePush | null>(null);
  const [sendMsg, setSendMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<Partial<Record<ReviewStage, ReviewStageEvent>>>({});
  const [walkItems, setWalkItems] = useState<ReviewLine[] | null>(null);
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());   // price push picks
  const [pushOpen, setPushOpen] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pushErr, setPushErr] = useState<string | null>(null);
  const runSeq = useRef(0);

  /** Dry run with live progress. `walkthrough` opens the pricing walkthrough after. */
  const run = useCallback(async (opts: { walkthrough?: boolean } = {}) => {
    const seq = ++runSeq.current;
    setRunning(true);
    setError(null);
    setProgress({});
    try {
      const r = await previewReviewNotesWithProgress(projectId, (e) => {
        if (seq === runSeq.current) setProgress((p) => ({ ...p, [e.stage]: e }));
      });
      if (seq !== runSeq.current) return; // a newer run superseded this one
      setResult(r);
      if (opts.walkthrough && isAdmin) {
        const todo = (r.lines ?? []).filter(isOutstanding);
        if (todo.length) setWalkItems(todo);
      }
    } catch (e) {
      if (seq === runSeq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === runSeq.current) setRunning(false);
    }
  }, [projectId, isAdmin]);

  const exportPdf = async () => {
    if (!result) return;
    setExporting(true);
    try {
      await exportCatalogCheckPDF(result, { projectNumber, projectName });
    } catch (e) {
      setError(`PDF export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  const refreshStatus = useCallback(async () => {
    try {
      const { push: p } = await reviewNotesStatus(projectId);
      setPush(p);
    } catch { /* status is informational */ }
  }, [projectId]);

  useEffect(() => {
    if (!linked) return;
    run();
    refreshStatus();
  }, [linked, run, refreshStatus]);

  const lines = useMemo(() => result?.lines ?? [], [result]);
  const shown = useMemo(
    () => (filter === 'attention' ? lines.filter(needsAttention) : lines),
    [lines, filter],
  );
  const s = result?.summary;
  const pendingWrites = (s?.notesToSet ?? 0) + (s?.notesToClear ?? 0);
  const confirmCount = lines.filter((l) => l.rule === 'CONFIRM_PRICE').length;
  const unpricedCount = lines.filter((l) => !l.inCatalog && !l.skipped && !l.input?.reviewed_cost && l.rule !== 'APPROVED').length;
  const approvedCount = lines.filter((l) => l.rule === 'APPROVED').length;
  const outstanding = useMemo(() => lines.filter(isOutstanding), [lines]);
  const canPush = !!result?.canPushPrices;
  const pushableLines = useMemo(() => lines.filter((l) => l.pushable), [lines]);
  const picked = useMemo(() => pushableLines.filter((l) => selected.has(l.siItemId)), [pushableLines, selected]);
  const toggle = (id: string) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const doPush = async () => {
    setPushing(true);
    setPushErr(null);
    try {
      const r = await pushPrices(projectId, picked.map((l) => l.siItemId));
      const n = r.priceChanges?.length ?? 0;
      setPush(r.push ?? null);
      setSendMsg(
        `Pushed ${n} cost${n === 1 ? '' : 's'} to D-Tools. They apply the next time the project is checked out in SI.` +
        `${r.logError ? ` (The history record failed to save: ${r.logError})` : ''}`,
      );
      setPushOpen(false);
      setSelected(new Set());
      run();                                           // shows the lines as "push pending"
    } catch (e) {
      setPushErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPushing(false);
    }
  };

  const send = async () => {
    if (!s) return;
    const ok = window.confirm(
      `Write review notes to D-Tools?\n\n` +
      `${s.notesToSet} note(s) to set, ${s.notesToClear} to clear, in Custom Field ${result?.field}.\n` +
      `Only the Review Notes field changes. SI applies it the next time the project is checked out.`,
    );
    if (!ok) return;
    setSending(true);
    setSendMsg(null);
    try {
      const r = await sendReviewNotes(projectId);
      if (r.sent) {
        setPush(r.push ?? null);
        setSendMsg(`Sent. ${r.summary.notesToSet} set, ${r.summary.notesToClear} cleared. Applies on next SI check-out.`);
      } else {
        setSendMsg(r.reason ?? 'Nothing to send.');
      }
      setResult(r);
    } catch (e) {
      setSendMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  if (!linked) {
    return (
      <section className="bg-white rounded-xl border border-border shadow-sm p-5 mb-5">
        <h2 className="text-sm font-semibold text-text-primary">D-Tools Catalog Check</h2>
        <p className="text-sm text-text-secondary mt-1">
          This project isn't linked to a D-Tools project yet. Link it and run a D-Tools sync to check pricing.
        </p>
      </section>
    );
  }

  return (
    <section className="bg-white rounded-xl border border-border shadow-sm mb-5">
      {/* Header */}
      <div className="p-5 border-b border-border flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-text-primary">D-Tools Catalog Check</h2>
          <p className="text-xs text-text-secondary mt-0.5 max-w-xl">
            Checks every product line's cost against the catalog and its alternate vendors. Notes go to the
            Review Notes column in SI (Custom Field {result?.field ?? 14}). Correct lines get no note; cost and price are never changed.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => run({ walkthrough: true })}
            disabled={running || sending}
            className="flex items-center gap-1.5 text-sm px-3 py-2 border border-border rounded-lg hover:bg-surface disabled:opacity-50 transition-colors"
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Run check
          </button>
          <button
            onClick={exportPdf}
            disabled={!result || running || exporting}
            title="Branded PDF of every product line and what to change"
            className="flex items-center gap-1.5 text-sm px-3 py-2 border border-border rounded-lg hover:bg-surface disabled:opacity-50 transition-colors"
          >
            {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Export PDF
          </button>
          {canPush && (
            <button
              onClick={() => { setPushErr(null); setPushOpen(true); }}
              disabled={!result || running || pushing || picked.length === 0}
              title={picked.length === 0 ? 'Tick the lines to reprice first' : 'Push the target costs of the ticked lines into D-Tools'}
              className="flex items-center gap-1.5 text-sm px-3 py-2 border border-orange text-orange rounded-lg hover:bg-orange/5 disabled:opacity-50 transition-colors"
            >
              <Upload size={14} /> Push costs{picked.length ? ` (${picked.length})` : ''}
            </button>
          )}
          {isAdmin && (
            <button
              onClick={send}
              disabled={!result || running || sending || pendingWrites === 0}
              title={pendingWrites === 0 ? 'Nothing to change in D-Tools' : ''}
              className="flex items-center gap-1.5 text-sm px-3 py-2 bg-navy text-white rounded-lg hover:bg-navy/90 disabled:opacity-50 transition-colors"
            >
              {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              Send notes to D-Tools{pendingWrites ? ` (${pendingWrites})` : ''}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-5 mt-4 flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          <AlertCircle size={15} /> {error}
        </div>
      )}
      {sendMsg && (
        <div className="mx-5 mt-4 flex items-center gap-2 text-sm text-navy bg-navy/5 border border-navy/10 rounded-lg px-4 py-2">
          <CheckCircle2 size={15} /> {sendMsg}
        </div>
      )}

      {/* Summary */}
      {s && (
        <div className="px-5 py-3 flex items-center gap-5 flex-wrap text-sm border-b border-border">
          <Stat value={s.linesChecked} label="lines checked" />
          <Stat value={lines.filter((l) => l.note).length} label="with notes" color="text-amber-600" />
          <Stat value={confirmCount} label="confirm requests" color="text-purple-600" />
          <Stat value={unpricedCount} label="not in catalog, unpriced" color="text-slate-600" />
          {approvedCount > 0 && <Stat value={approvedCount} label="approved" color="text-green-700" />}
          {isAdmin && outstanding.length > 0 && !running && (
            <button
              onClick={() => setWalkItems(outstanding)}
              className="flex items-center gap-1.5 text-xs px-2.5 py-1 border border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors"
            >
              <ListChecks size={12} /> Price {outstanding.length} item{outstanding.length === 1 ? '' : 's'} one at a time
            </button>
          )}
          {push && (
            <span className="ml-auto text-xs text-text-secondary flex items-center gap-2">
              Last send {new Date(push.created_at).toLocaleString()}:{' '}
              <span className={
                push.status === 'imported' ? 'text-green-700 font-medium'
                  : push.status === 'failed' ? 'text-red-700 font-medium' : 'text-amber-700 font-medium'
              }>
                {push.status === 'pending' ? 'waiting for SI check-out' : push.status}
              </span>
              <button onClick={refreshStatus} className="underline hover:text-text-primary">refresh</button>
            </span>
          )}
        </div>
      )}

      {/* Progress */}
      {running && <CheckProgress progress={progress} compact={!!result} />}

      {/* Lines */}
      <div className="p-5">
        {running && !result ? null : result ? (
          <>
            <div className="flex items-center gap-1 mb-3">
              <FilterTab active={filter === 'attention'} onClick={() => setFilter('attention')}>
                Needs attention ({lines.filter(needsAttention).length})
              </FilterTab>
              <FilterTab active={filter === 'all'} onClick={() => setFilter('all')}>
                All lines ({lines.length})
              </FilterTab>
              {canPush && pushableLines.length > 0 && (
                <span className="ml-auto flex items-center gap-2 text-xs">
                  <button
                    onClick={() => setSelected(new Set(pushableLines.map((l) => l.siItemId)))}
                    className="text-orange hover:underline"
                  >
                    Select all pushable ({pushableLines.length})
                  </button>
                  {selected.size > 0 && (
                    <button onClick={() => setSelected(new Set())} className="text-text-secondary hover:underline">Clear</button>
                  )}
                </span>
              )}
            </div>
            {shown.length === 0 ? (
              <div className="text-center py-8 text-sm text-text-secondary">
                <CheckCircle2 size={28} className="mx-auto mb-2 text-green-500" />
                Every checked line matches the catalog.
              </div>
            ) : (
              <div className="space-y-2">
                {shown.map((l) => (
                  <LineCard
                    key={l.siItemId} line={l} projectId={projectId} isAdmin={isAdmin} onChanged={() => run()}
                    canPush={canPush} picked={selected.has(l.siItemId)} onTogglePick={() => toggle(l.siItemId)}
                  />
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>

      {/* One entry per send to D-Tools; re-reads after a send or a status refresh. */}
      <CatalogCheckHistory
        projectId={projectId}
        refreshKey={`${push?.id ?? ''}:${push?.status ?? ''}`}
        projectNumber={projectNumber}
        projectName={projectName}
        canPushPrices={canPush}
        onPushChanged={(p) => { setPush(p); run(); }}
      />

      <CatalogPricePushDialog
        open={pushOpen}
        lines={picked}
        busy={pushing}
        error={pushErr}
        onClose={() => setPushOpen(false)}
        onConfirm={doPush}
      />

      <CatalogCheckWalkthrough
        open={!!walkItems}
        projectId={projectId}
        items={walkItems ?? []}
        onClose={(changed) => {
          setWalkItems(null);
          if (changed) run(); // pick up the new notes once, not after every item
        }}
      />
    </section>
  );
}

// ─── Progress ────────────────────────────────────────────────────────────────

const STAGES: { key: ReviewStage; label: string }[] = [
  { key: 'dtools', label: 'Pull the project from D-Tools' },
  { key: 'catalog', label: 'Match products to the catalog' },
  { key: 'check', label: 'Check each line' },
];

function CheckProgress({
  progress, compact,
}: {
  progress: Partial<Record<ReviewStage, ReviewStageEvent>>;
  compact: boolean;
}) {
  // Elapsed timer so a slow D-Tools fetch still shows movement.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Date.now() - t0), 200);
    return () => clearInterval(id);
  }, []);

  const doneCount = STAGES.filter((s) => progress[s.key]?.status === 'done').length;
  const active = STAGES.find((s) => progress[s.key]?.status === 'start');
  // Each finished stage is a third; the running one creeps toward its share so the bar never sits still.
  const share = 100 / STAGES.length;
  const creep = active ? share * (1 - Math.exp(-elapsed / 4000)) * 0.9 : 0;
  const pct = Math.min(100, doneCount * share + creep);
  const current = active ? progress[active.key]?.detail : doneCount === 0 ? 'Starting…' : null;

  return (
    <div className={`mx-5 mt-4 rounded-lg border border-navy/10 bg-navy/[0.03] ${compact ? 'px-4 py-3' : 'px-5 py-5'}`}>
      <div className="flex items-center justify-between text-xs mb-2">
        <span className="font-medium text-navy flex items-center gap-1.5">
          <Loader2 size={13} className="animate-spin" /> {current ?? 'Finishing up…'}
        </span>
        <span className="text-text-secondary tabular-nums">{(elapsed / 1000).toFixed(1)}s</span>
      </div>
      <div className="h-2 bg-white border border-border rounded-full overflow-hidden">
        <div className="h-full bg-orange transition-all duration-300 ease-out" style={{ width: `${pct}%` }} />
      </div>
      {!compact && (
        <ol className="mt-4 space-y-1.5">
          {STAGES.map((s) => {
            const e = progress[s.key];
            return (
              <li key={s.key} className="flex items-center gap-2 text-sm">
                {e?.status === 'done' ? <CheckCircle2 size={15} className="text-green-600 shrink-0" />
                  : e?.status === 'start' ? <Loader2 size={15} className="animate-spin text-navy shrink-0" />
                    : <Circle size={15} className="text-border shrink-0" />}
                <span className={e ? 'text-text-primary' : 'text-text-secondary'}>{s.label}</span>
                {e?.status === 'done' && (
                  <span className="text-xs text-text-secondary">
                    {e.detail}{typeof e.ms === 'number' ? ` · ${(e.ms / 1000).toFixed(1)}s` : ''}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

// ─── One line ────────────────────────────────────────────────────────────────

function LineCard({
  line, projectId, isAdmin, onChanged, canPush = false, picked = false, onTogglePick,
}: {
  line: ReviewLine;
  projectId: string;
  isAdmin: boolean;
  onChanged: () => Promise<void>;
  canPush?: boolean;
  picked?: boolean;
  onTogglePick?: () => void;
}) {
  const input = line.input;
  const [price, setPrice] = useState(input?.reviewed_cost != null ? String(input.reviewed_cost) : '');
  const [source, setSource] = useState(input?.reviewed_source ?? '');
  const [date, setDate] = useState(input?.reviewed_on ?? todayIso());
  const [reason, setReason] = useState(input?.confirm_reason ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Keep the form in step when a re-run brings back saved values.
  useEffect(() => {
    setPrice(input?.reviewed_cost != null ? String(input.reviewed_cost) : '');
    setSource(input?.reviewed_source ?? '');
    setDate(input?.reviewed_on ?? todayIso());
    setReason(input?.confirm_reason ?? '');
  }, [input?.reviewed_cost, input?.reviewed_source, input?.reviewed_on, input?.confirm_reason]);

  const confirmOn = !!input?.confirm_requested;
  const hasReviewedPrice = input?.reviewed_cost != null && input.reviewed_cost !== '';
  const approved = line.rule === 'APPROVED';
  const canPrice = isAdmin && !line.inCatalog && !approved;
  const canApprove = isAdmin && needsAttention(line);
  const snapshot = { manufacturer: line.manufacturer, model: line.model };

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const savePrice = () => act(async () => {
    const n = parseFloat(price.replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n) || n < 0) throw new Error('Enter a price, e.g. 1250.00');
    if (!source.trim()) throw new Error('Enter where the price came from (vendor or quote).');
    await saveReviewLineInput(projectId, line.siItemId, {
      ...snapshot, reviewed_cost: Math.round(n * 100) / 100, reviewed_source: source.trim(), reviewed_on: date || null,
    });
  });

  const clearPrice = () => act(async () => {
    if (confirmOn) {
      await saveReviewLineInput(projectId, line.siItemId, { reviewed_cost: null, reviewed_source: null, reviewed_on: null });
    } else {
      await deleteReviewLineInput(projectId, line.siItemId);
    }
  });

  const requestConfirm = () => act(() =>
    saveReviewLineInput(projectId, line.siItemId, { ...snapshot, confirm_requested: true }));

  const saveReason = () => act(() =>
    saveReviewLineInput(projectId, line.siItemId, { confirm_reason: reason.trim() || null }));

  /** Priced correctly as quoted: no note (an earlier one is cleared); lapses if the cost changes. */
  const approve = () => act(() =>
    saveReviewLineInput(projectId, line.siItemId, {
      ...snapshot, approved: true, approved_cost: line.unitCost, confirm_requested: false, confirm_reason: null,
    }));

  const unapprove = () => act(async () => {
    if (hasReviewedPrice) {
      await saveReviewLineInput(projectId, line.siItemId, { approved: false });
    } else {
      await deleteReviewLineInput(projectId, line.siItemId);
    }
  });

  const removeConfirm = () => act(async () => {
    if (hasReviewedPrice) {
      await saveReviewLineInput(projectId, line.siItemId, { confirm_requested: false, confirm_reason: null });
    } else {
      await deleteReviewLineInput(projectId, line.siItemId);
    }
  });

  const chip = line.rule
    ? RULE_CHIP[line.rule]
    : line.skipped
      ? { label: `Skipped: ${line.skipped}`, cls: 'bg-gray-100 text-gray-500' }
      : !line.inCatalog
        ? RULE_CHIP.NOT_IN_CATALOG
        : { label: 'OK', cls: 'bg-green-100 text-green-700' };

  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-start gap-3 flex-wrap">
        {canPush && line.pushable && (
          <input
            type="checkbox"
            checked={picked}
            onChange={onTogglePick}
            title="Include in the price push"
            className="mt-1 h-4 w-4 accent-orange cursor-pointer"
          />
        )}
        <div className="flex-1 min-w-[220px]">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-text-primary">{line.manufacturer} {line.model}</span>
            {line.pendingPush && (
              <span
                className="text-[11px] px-1.5 py-0.5 rounded font-medium bg-orange/15 text-orange"
                title="Waiting for SI: applies the next time the project is checked out"
              >
                {line.pendingPush.kind === 'undo' ? 'Undo pending' : 'Cost push pending'} → {money(line.pendingPush.cost)}
              </span>
            )}
            <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${chip.cls}`}>{chip.label}</span>
            {line.newerThanCatalog && !approved && (
              <span
                className="text-[11px] px-1.5 py-0.5 rounded font-medium bg-sky-100 text-sky-800 flex items-center gap-1"
                title="Priced From is the same vendor, dated after the catalog's price. The quote may be right and the catalog out of date."
              >
                <Clock size={10} /> Priced after catalog
              </span>
            )}
          </div>
          <div className="text-xs text-text-secondary mt-0.5">
            {[line.location, line.quantity ? `Qty ${line.quantity}` : null, `Cost ${money(line.unitCost)}`,
              `Priced From: ${line.pricedFrom || 'blank'}`].filter(Boolean).join(' · ')}
          </div>
        </div>
        {canApprove && (
          <button
            onClick={approve}
            disabled={busy}
            title="The quoted cost is correct as priced. No note goes to the IC, and an earlier note is cleared on the next send."
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 border border-green-300 text-green-700 rounded-lg hover:bg-green-50 disabled:opacity-50 transition-colors"
          >
            <ThumbsUp size={12} /> Approve as priced
          </button>
        )}
        {isAdmin && !confirmOn && !approved && (
          <button
            onClick={requestConfirm}
            disabled={busy}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 border border-purple-300 text-purple-700 rounded-lg hover:bg-purple-50 disabled:opacity-50 transition-colors"
          >
            <HelpCircle size={12} /> Please Confirm Price
          </button>
        )}
        {busy && <Loader2 size={14} className="animate-spin text-text-secondary mt-1" />}
      </div>

      {/* Approved as priced */}
      {approved && (
        <div className="mt-2 flex items-center gap-2 flex-wrap text-xs">
          <span className="text-green-700 font-medium flex items-center gap-1">
            <ThumbsUp size={11} /> Approved at {money(line.unitCost)}
            {input?.approved_by_name ? ` by ${input.approved_by_name}` : ''}
            {input?.approved_at ? ` on ${new Date(input.approved_at).toLocaleDateString()}` : ''}
          </span>
          <span className="text-text-secondary">No note goes to the IC.</span>
          {isAdmin && (
            <button onClick={unapprove} disabled={busy} className="flex items-center gap-1 px-2 py-0.5 border border-border rounded hover:bg-surface disabled:opacity-50">
              <X size={11} /> Undo
            </button>
          )}
        </div>
      )}
      {line.approvalStale && (
        <div className="mt-2 text-xs text-amber-700">
          Approved earlier at {money(typeof input?.approved_cost === 'string' ? parseFloat(input.approved_cost) : input?.approved_cost ?? null)};
          the cost is now {money(line.unitCost)}, so it was checked again.
        </div>
      )}

      {/* What a price push would set (allow-listed users) */}
      {canPush && line.pushable && line.target && (
        <div className="mt-1.5 text-xs text-orange">
          Push: {money(line.unitCost)} → <span className="font-semibold">{money(line.target.cost)}</span>
          {line.target.pricedFrom && line.target.pricedFrom !== line.pricedFrom ? ` · Priced From → ${line.target.pricedFrom}` : ''}
          <span className="text-text-secondary"> ({line.target.reason})</span>
        </div>
      )}

      {/* The note SI will get */}
      {line.note && (
        <div className="mt-2 text-xs bg-surface border border-border rounded px-2.5 py-1.5 text-text-primary">
          {line.note}
        </div>
      )}

      {/* Confirm request: optional reason */}
      {isAdmin && confirmOn && (
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          <span className="text-xs font-medium text-purple-700">Confirmation requested</span>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (optional), e.g. Extron ~5% under catalog, registered?"
            className="flex-1 min-w-[220px] text-xs border border-border rounded px-2 py-1 focus:outline-none focus:ring-2 focus:ring-navy/20"
          />
          {reason.trim() !== (input?.confirm_reason ?? '') && (
            <button onClick={saveReason} disabled={busy} className="text-xs px-2.5 py-1 bg-navy text-white rounded hover:bg-navy/90 disabled:opacity-50">
              Save reason
            </button>
          )}
          <button onClick={removeConfirm} disabled={busy} className="flex items-center gap-1 text-xs px-2.5 py-1 border border-border rounded hover:bg-surface disabled:opacity-50">
            <X size={11} /> Remove
          </button>
        </div>
      )}

      {/* Reviewed price for items the catalog doesn't have */}
      {canPrice && (
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          <Tag size={12} className="text-blue-600" />
          <span className="text-xs font-medium text-blue-700">Reviewed price</span>
          <input
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="0.00"
            inputMode="decimal"
            className="w-28 text-xs border border-border rounded px-2 py-1 focus:outline-none focus:ring-2 focus:ring-navy/20"
          />
          <input
            value={source}
            onChange={(e) => setSource(e.target.value)}
            placeholder="Source (vendor or quote #)"
            className="flex-1 min-w-[160px] text-xs border border-border rounded px-2 py-1 focus:outline-none focus:ring-2 focus:ring-navy/20"
          />
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="text-xs border border-border rounded px-2 py-1 focus:outline-none focus:ring-2 focus:ring-navy/20"
          />
          <button onClick={savePrice} disabled={busy} className="text-xs px-2.5 py-1 bg-navy text-white rounded hover:bg-navy/90 disabled:opacity-50">
            {hasReviewedPrice ? 'Update' : 'Save'}
          </button>
          {hasReviewedPrice && (
            <button onClick={clearPrice} disabled={busy} className="flex items-center gap-1 text-xs px-2.5 py-1 border border-border rounded hover:bg-surface disabled:opacity-50">
              <X size={11} /> Clear
            </button>
          )}
        </div>
      )}

      {err && <div className="mt-2 text-xs text-red-700">{err}</div>}
    </div>
  );
}

function Stat({ value, label, color = 'text-text-primary' }: { value: number; label: string; color?: string }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className={`text-lg font-bold ${color}`}>{value}</span>
      <span className="text-xs text-text-secondary">{label}</span>
    </span>
  );
}

function FilterTab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-colors ${
        active ? 'bg-navy text-white' : 'text-text-secondary hover:bg-surface'
      }`}
    >
      {children}
    </button>
  );
}

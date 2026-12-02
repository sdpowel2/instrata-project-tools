/**
 * D-Tools Catalog Check — Auto-Review panel for the dtools-review-notes function.
 *
 * Runs the catalog cost check against the live D-Tools project (dry run), lists
 * every product line with the note it would get, and lets a reviewer (admin):
 *   • price a line the catalog doesn't have (price + source + date) → note
 *     "Catalog price not found. <name> priced at $X from <source> on <date>."
 *   • press "Please Confirm Price" on any line → note asking the IC to send the
 *     quote / registration (custom DVLED, suspiciously low vendor pricing, …)
 *   • send the notes to the SI Review Notes field (CF14). Cost/price never change.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, CheckCircle2, HelpCircle, Loader2, RefreshCw, Send, Tag, X,
} from 'lucide-react';
import {
  previewReviewNotes, sendReviewNotes, reviewNotesStatus, saveReviewLineInput, deleteReviewLineInput,
  type ReviewLine, type ReviewNotePush, type ReviewNotesResult, type ReviewNoteRule,
} from '../lib/dtools/reviewNotes';

const RULE_CHIP: Record<ReviewNoteRule, { label: string; cls: string }> = {
  CHEAPER_SOURCE:      { label: 'Cheaper source',        cls: 'bg-amber-100 text-amber-800' },
  COST_MISMATCH:       { label: 'Cost mismatch',         cls: 'bg-red-100 text-red-700' },
  UNLISTED_VENDOR:     { label: 'Vendor not in catalog', cls: 'bg-amber-100 text-amber-800' },
  MISSING_PRICED_FROM: { label: 'Priced From blank',     cls: 'bg-amber-100 text-amber-800' },
  COST_VS_CATALOG:     { label: 'Cost vs catalog',       cls: 'bg-red-100 text-red-700' },
  NOT_IN_CATALOG:      { label: 'Not in catalog',        cls: 'bg-slate-100 text-slate-700' },
  REVIEWED_PRICE:      { label: 'Reviewed price',        cls: 'bg-blue-100 text-blue-700' },
  CONFIRM_PRICE:       { label: 'Confirm price',         cls: 'bg-purple-100 text-purple-700' },
};

const money = (n: number | null | undefined) =>
  typeof n === 'number' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A line needs the reviewer: it gets a note, or the catalog can't price it. */
const needsAttention = (l: ReviewLine) => !!l.note || (!l.inCatalog && !l.skipped);

export function DtoolsReviewNotesPanel({
  projectId, linked, isAdmin,
}: {
  projectId: string;
  linked: boolean;
  isAdmin: boolean;
}) {
  const [result, setResult] = useState<ReviewNotesResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'attention' | 'all'>('attention');
  const [sending, setSending] = useState(false);
  const [push, setPush] = useState<ReviewNotePush | null>(null);
  const [sendMsg, setSendMsg] = useState<string | null>(null);

  const run = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      setResult(await previewReviewNotes(projectId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, [projectId]);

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

  const lines = result?.lines ?? [];
  const shown = useMemo(
    () => (filter === 'attention' ? lines.filter(needsAttention) : lines),
    [lines, filter],
  );
  const s = result?.summary;
  const pendingWrites = (s?.notesToSet ?? 0) + (s?.notesToClear ?? 0);
  const confirmCount = lines.filter((l) => l.rule === 'CONFIRM_PRICE').length;
  const unpricedCount = lines.filter((l) => !l.inCatalog && !l.skipped && !l.input?.reviewed_cost).length;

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
        <div className="flex items-center gap-2">
          <button
            onClick={run}
            disabled={running || sending}
            className="flex items-center gap-1.5 text-sm px-3 py-2 border border-border rounded-lg hover:bg-surface disabled:opacity-50 transition-colors"
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Run check
          </button>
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

      {/* Lines */}
      <div className="p-5">
        {running && !result ? (
          <div className="flex items-center gap-2 text-text-secondary py-6 justify-center text-sm">
            <Loader2 size={16} className="animate-spin" /> Checking the D-Tools project against the catalog…
          </div>
        ) : result ? (
          <>
            <div className="flex items-center gap-1 mb-3">
              <FilterTab active={filter === 'attention'} onClick={() => setFilter('attention')}>
                Needs attention ({lines.filter(needsAttention).length})
              </FilterTab>
              <FilterTab active={filter === 'all'} onClick={() => setFilter('all')}>
                All lines ({lines.length})
              </FilterTab>
            </div>
            {shown.length === 0 ? (
              <div className="text-center py-8 text-sm text-text-secondary">
                <CheckCircle2 size={28} className="mx-auto mb-2 text-green-500" />
                Every checked line matches the catalog.
              </div>
            ) : (
              <div className="space-y-2">
                {shown.map((l) => (
                  <LineCard key={l.siItemId} line={l} projectId={projectId} isAdmin={isAdmin} onChanged={run} />
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}

// ─── One line ────────────────────────────────────────────────────────────────

function LineCard({
  line, projectId, isAdmin, onChanged,
}: {
  line: ReviewLine;
  projectId: string;
  isAdmin: boolean;
  onChanged: () => Promise<void>;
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
  const canPrice = isAdmin && !line.inCatalog;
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
        <div className="flex-1 min-w-[220px]">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-text-primary">{line.manufacturer} {line.model}</span>
            <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${chip.cls}`}>{chip.label}</span>
          </div>
          <div className="text-xs text-text-secondary mt-0.5">
            {[line.location, line.quantity ? `Qty ${line.quantity}` : null, `Cost ${money(line.unitCost)}`,
              `Priced From: ${line.pricedFrom || 'blank'}`].filter(Boolean).join(' · ')}
          </div>
        </div>
        {isAdmin && !confirmOn && (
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

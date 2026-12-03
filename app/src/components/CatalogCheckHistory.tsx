/**
 * Review history for the D-Tools Catalog Check (bottom of DtoolsReviewNotesPanel).
 *
 * A review is saved each time notes are sent to D-Tools: the function stores
 * every line as it was checked, the note written, what the field held before,
 * and what the send did (New / Updated / Still open / Cleared). Pick a review
 * from the dropdown to see its notes by location, or export it as a PDF.
 * Price pushes and their undos are entries too: they list each line's cost and
 * Priced From before → after, and an allow-listed user can undo a push here.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, History, Loader2, Undo2 } from 'lucide-react';
import {
  fetchReviewHistory, fetchReviewSnapshot, undoPricePush,
  type PriceChange, type ReviewHistoryEntry, type ReviewLine, type ReviewLineChange, type ReviewNotePush, type ReviewSnapshot,
} from '../lib/dtools/reviewNotes';
import { exportCatalogCheckPDF } from '../utils/exportCatalogCheckPDF';

const CHANGE_LABEL: Record<Exclude<ReviewLineChange, 'none'>, { label: string; cls: string }> = {
  new:        { label: 'New',              cls: 'bg-orange/15 text-orange' },
  updated:    { label: 'Updated',          cls: 'bg-amber-100 text-amber-800' },
  still_open: { label: 'Still open',       cls: 'bg-slate-100 text-slate-700' },
  cleared:    { label: 'Cleared',          cls: 'bg-green-100 text-green-700' },
  manual:     { label: 'Own text, left alone', cls: 'bg-gray-100 text-gray-500' },
};
const CHANGE_ORDER: Exclude<ReviewLineChange, 'none'>[] = ['new', 'updated', 'still_open', 'cleared', 'manual'];

const STATUS_LABEL: Record<ReviewHistoryEntry['status'], { label: string; cls: string }> = {
  pending:  { label: 'waiting for SI check-out', cls: 'text-amber-700' },
  imported: { label: 'imported into D-Tools',    cls: 'text-green-700' },
  failed:   { label: 'D-Tools import failed',    cls: 'text-red-700' },
};

const money = (n: number | null | undefined) =>
  typeof n === 'number' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const signed = (n: number) => `${n < 0 ? '-' : '+'}${money(Math.abs(n))}`;

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** One-line summary of what a review did, for the dropdown. */
function changeSummary(e: ReviewHistoryEntry): string {
  const n = e.pricesPushed ?? e.notesSet;
  const delta = e.costDelta !== null ? ` (${signed(e.costDelta)})` : '';
  if (e.kind === 'prices') return `Price push: ${n} cost${n === 1 ? '' : 's'}${delta}${e.undoneAt ? ', undone' : ''}`;
  if (e.kind === 'undo') return `Undo of a price push: ${n} cost${n === 1 ? '' : 's'}${delta}`;
  if (!e.changes) return `${e.notesSet} set, ${e.notesCleared} cleared`;
  const parts = [
    e.changes.new && `${e.changes.new} new`,
    e.changes.updated && `${e.changes.updated} updated`,
    e.changes.still_open && `${e.changes.still_open} still open`,
    e.changes.cleared && `${e.changes.cleared} cleared`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no notes';
}

export function CatalogCheckHistory({
  projectId, refreshKey, projectNumber, projectName, canPushPrices = false, onPushChanged,
}: {
  projectId: string;
  refreshKey: string;          // changes after a send or a status refresh
  projectNumber?: string;
  projectName?: string;
  canPushPrices?: boolean;     // allow-listed: may undo a price push
  onPushChanged?: (push: ReviewNotePush | null) => void;
}) {
  const [entries, setEntries] = useState<ReviewHistoryEntry[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<{ id: string; data: ReviewSnapshot | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const newestId = useRef<string | null>(null);

  // List of reviews (newest first). A new send selects itself; otherwise the pick stays.
  useEffect(() => {
    let live = true;
    fetchReviewHistory(projectId)
      .then((list) => {
        if (!live) return;
        const prevNewest = newestId.current;
        newestId.current = list[0]?.id ?? null;
        const newSend = prevNewest !== null && newestId.current !== prevNewest;
        setEntries(list);
        setError(null);
        setSelectedId((cur) => (!newSend && cur && list.some((e) => e.id === cur) ? cur : list[0]?.id ?? null));
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => { live = false; };
  }, [projectId, refreshKey]);

  // The selected review's snapshot.
  useEffect(() => {
    if (!selectedId) return;
    let live = true;
    fetchReviewSnapshot(selectedId)
      .then((data) => live && setSnapshot({ id: selectedId, data }))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => { live = false; };
  }, [selectedId]);

  const entry = entries?.find((e) => e.id === selectedId) ?? null;
  const snap = snapshot?.id === selectedId ? snapshot.data : undefined; // undefined = loading
  const loadingSnap = !!selectedId && snapshot?.id !== selectedId;

  // Lines the review touched or kept, grouped by location in quote order.
  const groups = useMemo(() => {
    const out: { location: string; lines: ReviewLine[] }[] = [];
    for (const l of snap?.lines ?? []) {
      if (!l.change || l.change === 'none') continue;
      const loc = l.location || 'No location';
      let g = out.find((x) => x.location === loc);
      if (!g) { g = { location: loc, lines: [] }; out.push(g); }
      g.lines.push(l);
    }
    return out;
  }, [snap]);

  const exportPdf = async () => {
    if (!snap || !entry) return;
    setExporting(true);
    try {
      await exportCatalogCheckPDF(
        { dryRun: false, sent: true, field: snap.field, summary: snap.summary, notes: [], lines: snap.lines, meta: snap.meta },
        { projectNumber, projectName },
        { number: entry.number, sentAt: entry.createdAt, status: STATUS_LABEL[entry.status].label },
      );
    } catch (e) {
      setError(`PDF export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  const undo = async () => {
    if (!entry || entry.kind !== 'prices') return;
    const n = entry.pricesPushed ?? entry.notesSet;
    if (!window.confirm(
      `Undo this price push?\n\nThe ${n} line${n === 1 ? '' : 's'} get their old cost and Priced From back, ` +
      `with a note saying the push was undone. It applies the next time the project is checked out in SI.`,
    )) return;
    setUndoing(true);
    setError(null);
    try {
      const r = await undoPricePush(projectId, entry.id);
      onPushChanged?.(r.push);
    } catch (e) {
      setError(`Undo failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setUndoing(false);
    }
  };

  const isPriceEntry = entry?.kind === 'prices' || entry?.kind === 'undo';

  return (
    <div className="border-t border-border p-5">
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-text-primary flex items-center gap-1.5">
          <History size={15} className="text-navy" /> Review history
        </h3>
        {entries && entries.length > 0 && (
          <>
            <select
              value={selectedId ?? ''}
              onChange={(e) => setSelectedId(e.target.value)}
              className="text-sm border border-border rounded-lg px-2.5 py-1.5 bg-white max-w-full focus:outline-none focus:ring-2 focus:ring-navy/20"
            >
              {entries.map((e) => (
                <option key={e.id} value={e.id}>
                  Review #{e.number} · {when(e.createdAt)}{e.ranBy ? ` · ${e.ranBy}` : ''} · {changeSummary(e)}
                </option>
              ))}
            </select>
            {canPushPrices && entry?.kind === 'prices' && !entry.undoneAt && (
              <button
                onClick={undo}
                disabled={undoing}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 border border-orange text-orange rounded-lg hover:bg-orange/5 disabled:opacity-50 transition-colors"
              >
                {undoing ? <Loader2 size={12} className="animate-spin" /> : <Undo2 size={12} />} Undo push
              </button>
            )}
            <button
              onClick={exportPdf}
              disabled={!snap || exporting || entry?.kind === 'undo'}
              title={snap === null ? 'This review was sent before history was kept' : 'Branded PDF of this review'}
              className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 border border-border rounded-lg hover:bg-surface disabled:opacity-50 transition-colors"
            >
              {exporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Export PDF
            </button>
          </>
        )}
      </div>

      {error && (
        <div className="mt-3 flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          <AlertCircle size={15} /> {error}
        </div>
      )}

      {entries === null && !error ? (
        <div className="mt-3 text-xs text-text-secondary flex items-center gap-1.5">
          <Loader2 size={12} className="animate-spin" /> Loading history…
        </div>
      ) : entries && entries.length === 0 ? (
        <p className="mt-2 text-xs text-text-secondary">
          No reviews yet. A review is saved here each time notes are sent to D-Tools.
        </p>
      ) : entry ? (
        <div className="mt-3">
          {/* What this review did */}
          <div className="flex items-center gap-2 flex-wrap text-xs">
            {!isPriceEntry && entry.changes && CHANGE_ORDER.filter((c) => entry.changes![c]).map((c) => (
              <span key={c} className={`px-2 py-0.5 rounded font-medium ${CHANGE_LABEL[c].cls}`}>
                {entry.changes![c]} {CHANGE_LABEL[c].label.toLowerCase()}
              </span>
            ))}
            {isPriceEntry && (
              <span className="px-2 py-0.5 rounded font-medium bg-orange/15 text-orange">
                {entry.kind === 'undo' ? 'Undo of a price push' : `Price push${entry.undoneAt ? ' (undone)' : ''}`}
              </span>
            )}
            <span className="text-text-secondary">
              {isPriceEntry
                ? (() => { const n = entry.pricesPushed ?? entry.notesSet; return `${n} cost${n === 1 ? '' : 's'}`; })()
                : `${entry.linesChecked} lines checked`} · sent {when(entry.createdAt)}
              {entry.ranBy ? ` by ${entry.ranBy}` : ''} ·{' '}
              <span className={`font-medium ${STATUS_LABEL[entry.status].cls}`}>{STATUS_LABEL[entry.status].label}</span>
              {entry.errorMessage ? ` (${entry.errorMessage})` : ''}
            </span>
          </div>

          {loadingSnap ? (
            <div className="mt-3 text-xs text-text-secondary flex items-center gap-1.5">
              <Loader2 size={12} className="animate-spin" /> Loading review…
            </div>
          ) : isPriceEntry && snap?.priceChanges ? (
            <PriceChangesTable changes={snap.priceChanges} undo={entry.kind === 'undo'} />
          ) : snap === null ? (
            <p className="mt-3 text-xs text-text-secondary">
              This review was sent before history was kept, so only its counts were saved:
              {' '}{entry.notesSet} note{entry.notesSet === 1 ? '' : 's'} set, {entry.notesCleared} cleared.
            </p>
          ) : groups.length === 0 ? (
            <p className="mt-3 text-xs text-text-secondary">This review had no notes: every checked line matched the catalog.</p>
          ) : (
            <div className="mt-3 space-y-4">
              {groups.map((g) => (
                <div key={g.location}>
                  <div className="text-xs font-semibold text-navy uppercase tracking-wide mb-1.5">{g.location}</div>
                  <div className="space-y-1.5">
                    {g.lines.map((l) => <HistoryLine key={l.siItemId} line={l} />)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** A price push (or its undo): each line's cost and Priced From, before → after. */
function PriceChangesTable({ changes, undo }: { changes: PriceChange[]; undo: boolean }) {
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-xs">
        <thead className="bg-surface text-text-secondary">
          <tr>
            <th className="text-left font-medium px-3 py-2">Item</th>
            <th className="text-right font-medium px-3 py-2">Qty</th>
            <th className="text-right font-medium px-3 py-2">Cost</th>
            <th className="text-left font-medium px-3 py-2">Priced From</th>
            <th className="text-left font-medium px-3 py-2">Why</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c) => {
            // An undo sends the "before" values back, so show it the other way round.
            const [fromCost, toCost] = undo ? [c.afterCost, c.beforeCost] : [c.beforeCost, c.afterCost];
            const [fromPf, toPf] = undo ? [c.afterPricedFrom, c.beforePricedFrom] : [c.beforePricedFrom, c.afterPricedFrom];
            return (
              <tr key={c.siItemId} className="border-t border-border align-top">
                <td className="px-3 py-2">
                  <div className="font-medium text-text-primary">{c.manufacturer} {c.model}</div>
                  <div className="text-text-secondary">{c.location}</div>
                </td>
                <td className="px-3 py-2 text-right">{c.quantity ?? '—'}</td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  <span className="text-text-secondary line-through">{money(fromCost)}</span>{' '}
                  <span className="font-medium text-text-primary">{money(toCost)}</span>
                </td>
                <td className="px-3 py-2">
                  {fromPf !== toPf ? (
                    <>
                      <div className="text-text-secondary line-through">{fromPf || 'blank'}</div>
                      <div className="text-text-primary">{toPf || 'blank'}</div>
                    </>
                  ) : (
                    <span className="text-text-secondary">{toPf || 'blank'}</span>
                  )}
                </td>
                <td className="px-3 py-2 text-text-secondary">{undo ? 'Undo' : c.reason}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function HistoryLine({ line }: { line: ReviewLine }) {
  const c = CHANGE_LABEL[line.change as Exclude<ReviewLineChange, 'none'>];
  const cleared = line.change === 'cleared';
  const shown = cleared || line.change === 'manual' ? line.previousNote : line.note;
  return (
    <div className="rounded-lg border border-border px-3 py-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm font-medium text-text-primary">{line.manufacturer} {line.model}</span>
        {c && <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${c.cls}`}>{c.label}</span>}
        {line.quantity ? <span className="text-xs text-text-secondary">Qty {line.quantity}</span> : null}
      </div>
      {shown && (
        <div className={`mt-1 text-xs ${cleared ? 'text-text-secondary line-through' : 'text-text-primary'}`}>{shown}</div>
      )}
      {line.change === 'updated' && line.previousNote && (
        <div className="mt-0.5 text-[11px] text-text-secondary">Was: <span className="line-through">{line.previousNote}</span></div>
      )}
    </div>
  );
}

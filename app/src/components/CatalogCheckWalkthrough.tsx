/**
 * Walkthrough for the D-Tools Catalog Check: after a check, steps the reviewer
 * through each line the catalog can't price, one at a time.
 *   Save & next   → reviewed price (price + source + date) for that line
 *   Ask IC        → "Please Confirm Price" request instead (custom DVLED, quote in a folder…)
 *   Approve       → the quoted cost is right as it stands (e.g. ADI pricing the catalog lacks); no note
 *   Skip          → leave the line for now, go to the next one
 *   Finish later  → close; everything left stays on the main panel
 * Saves go straight to dtools_review_line_inputs; the panel re-runs the check
 * once when the walkthrough closes (not after every item — a run takes seconds).
 */
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, HelpCircle, Loader2, SkipForward, Tag, ThumbsUp } from 'lucide-react';
import { Modal } from './Modal';
import { saveReviewLineInput, type ReviewLine } from '../lib/dtools/reviewNotes';

const money = (n: number | null | undefined) =>
  typeof n === 'number' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

type Tally = { priced: number; confirm: number; approved: number; skipped: number };

export function CatalogCheckWalkthrough({
  open, projectId, items, onClose,
}: {
  open: boolean;
  projectId: string;
  items: ReviewLine[];          // snapshot taken when the walkthrough opens
  onClose: (changed: boolean) => void;
}) {
  const [idx, setIdx] = useState(0);
  const [tally, setTally] = useState<Tally>({ priced: 0, confirm: 0, approved: 0, skipped: 0 });
  const [price, setPrice] = useState('');
  const [source, setSource] = useState('');
  const [date, setDate] = useState(todayIso());
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const priceRef = useRef<HTMLInputElement>(null);

  // Fresh start each time it opens.
  useEffect(() => {
    if (!open) return;
    setIdx(0);
    setTally({ priced: 0, confirm: 0, approved: 0, skipped: 0 });
    setSource('');
  }, [open]);

  // Reset the per-item fields (keep the last source: lines often share a vendor).
  useEffect(() => {
    setPrice('');
    setDate(todayIso());
    setAsking(false);
    setReason('');
    setErr(null);
    setTimeout(() => priceRef.current?.focus(), 0);
  }, [idx, open]);

  const done = idx >= items.length;
  const line = items[idx];
  const changed = tally.priced + tally.confirm + tally.approved > 0;
  const close = () => onClose(changed);

  const next = (k: keyof Tally) => {
    setTally((t) => ({ ...t, [k]: t[k] + 1 }));
    setIdx((i) => i + 1);
  };

  const save = async () => {
    if (!line) return;
    const n = parseFloat(price.replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n) || n < 0) { setErr('Enter a price, e.g. 1250.00'); return; }
    if (!source.trim()) { setErr('Enter where the price came from (vendor or quote #).'); return; }
    setBusy(true);
    setErr(null);
    try {
      await saveReviewLineInput(projectId, line.siItemId, {
        manufacturer: line.manufacturer, model: line.model,
        reviewed_cost: Math.round(n * 100) / 100, reviewed_source: source.trim(), reviewed_on: date || null,
      });
      next('priced');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const requestConfirm = async () => {
    if (!line) return;
    setBusy(true);
    setErr(null);
    try {
      await saveReviewLineInput(projectId, line.siItemId, {
        manufacturer: line.manufacturer, model: line.model,
        confirm_requested: true, confirm_reason: reason.trim() || null,
      });
      next('confirm');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** The quoted cost is right as it stands: approve at this cost, no note. */
  const approve = async () => {
    if (!line) return;
    setBusy(true);
    setErr(null);
    try {
      await saveReviewLineInput(projectId, line.siItemId, {
        manufacturer: line.manufacturer, model: line.model,
        approved: true, approved_cost: line.unitCost, confirm_requested: false, confirm_reason: null,
      });
      next('approved');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onEnter = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !busy) { e.preventDefault(); fn(); }
  };

  return (
    <Modal open={open} onClose={close} title="Price items not in the catalog">
      {done ? (
        <div className="text-center py-4">
          <CheckCircle2 size={36} className="mx-auto mb-3 text-green-500" />
          <p className="text-sm font-medium text-text-primary">All {items.length} item{items.length === 1 ? '' : 's'} reviewed</p>
          <p className="text-sm text-text-secondary mt-1">
            {tally.priced} priced · {tally.approved} approved · {tally.confirm} sent for confirmation · {tally.skipped} skipped
          </p>
          {tally.skipped > 0 && (
            <p className="text-xs text-text-secondary mt-2">Skipped items stay on the main page to price later.</p>
          )}
          <button onClick={close} className="mt-5 text-sm px-4 py-2 bg-navy text-white rounded-lg hover:bg-navy/90">
            Back to the check
          </button>
        </div>
      ) : line ? (
        <div>
          {/* Position */}
          <div className="flex items-center justify-between text-xs text-text-secondary mb-1.5">
            <span>Item {idx + 1} of {items.length}</span>
            <span>{tally.priced} priced · {tally.approved} approved · {tally.confirm} confirm · {tally.skipped} skipped</span>
          </div>
          <div className="h-1.5 bg-surface rounded-full overflow-hidden mb-5">
            <div className="h-full bg-orange transition-all duration-300" style={{ width: `${(idx / items.length) * 100}%` }} />
          </div>

          {/* The line */}
          <div className="rounded-lg border border-border p-3 mb-4">
            <div className="text-sm font-semibold text-text-primary">{line.manufacturer} {line.model}</div>
            {line.description && <div className="text-xs text-text-secondary mt-0.5 line-clamp-2">{line.description}</div>}
            <div className="text-xs text-text-secondary mt-1.5">
              {[line.location, line.quantity ? `Qty ${line.quantity}` : null, `Quoted cost ${money(line.unitCost)}`,
                `Priced From: ${line.pricedFrom || 'blank'}`].filter(Boolean).join(' · ')}
            </div>
          </div>

          {!asking ? (
            <>
              <div className="flex items-center gap-1.5 text-xs font-medium text-blue-700 mb-2">
                <Tag size={12} /> Reviewed price
              </div>
              <div className="grid grid-cols-[7rem_1fr] gap-2 mb-2">
                <input
                  ref={priceRef}
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  onKeyDown={onEnter(save)}
                  placeholder="0.00"
                  inputMode="decimal"
                  className="text-sm border border-border rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-navy/20"
                />
                <input
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  onKeyDown={onEnter(save)}
                  placeholder="Source (vendor or quote #)"
                  className="text-sm border border-border rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-navy/20"
                />
              </div>
              <div className="flex items-center gap-2 mb-1">
                <label className="text-xs text-text-secondary">Priced on</label>
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="text-xs border border-border rounded px-2 py-1 focus:outline-none focus:ring-2 focus:ring-navy/20"
                />
              </div>
              <button
                onClick={() => setAsking(true)}
                className="mt-2 flex items-center gap-1 text-xs text-purple-700 hover:underline"
              >
                <HelpCircle size={12} /> No price to hand? Ask the IC to confirm instead
              </button>
            </>
          ) : (
            <>
              <div className="flex items-center gap-1.5 text-xs font-medium text-purple-700 mb-2">
                <HelpCircle size={12} /> Please Confirm Price
              </div>
              <input
                autoFocus
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={onEnter(requestConfirm)}
                placeholder="Reason (optional), e.g. custom DVLED wall, send the quote"
                className="w-full text-sm border border-border rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-navy/20"
              />
              <button onClick={() => setAsking(false)} className="mt-2 text-xs text-blue-700 hover:underline">
                Enter a price instead
              </button>
            </>
          )}

          {err && <div className="mt-3 text-xs text-red-700">{err}</div>}

          {/* Actions */}
          <div className="mt-5 pt-4 border-t border-border flex items-center gap-2">
            <button onClick={close} className="text-xs text-text-secondary hover:text-text-primary underline">
              Finish later
            </button>
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={() => next('skipped')}
                disabled={busy}
                className="flex items-center gap-1.5 text-sm px-3 py-1.5 border border-border rounded-lg hover:bg-surface disabled:opacity-50"
              >
                <SkipForward size={13} /> Skip
              </button>
              <button
                onClick={approve}
                disabled={busy}
                title={`The quoted ${money(line.unitCost)} is correct as priced (no note to the IC)`}
                className="flex items-center gap-1.5 text-sm px-3 py-1.5 border border-green-300 text-green-700 rounded-lg hover:bg-green-50 disabled:opacity-50"
              >
                <ThumbsUp size={13} /> Approve as priced
              </button>
              {asking ? (
                <button
                  onClick={requestConfirm}
                  disabled={busy}
                  className="flex items-center gap-1.5 text-sm px-3 py-1.5 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50"
                >
                  {busy && <Loader2 size={13} className="animate-spin" />} Request & next
                </button>
              ) : (
                <button
                  onClick={save}
                  disabled={busy}
                  className="flex items-center gap-1.5 text-sm px-3 py-1.5 bg-navy text-white rounded-lg hover:bg-navy/90 disabled:opacity-50"
                >
                  {busy && <Loader2 size={13} className="animate-spin" />} Save & next
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

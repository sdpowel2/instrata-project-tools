/**
 * Confirm dialog for the allow-listed D-Tools price push (DtoolsReviewNotesPanel).
 * Lists every selected line with its cost and Priced From before → after, the
 * total cost change, and what happens in SI. The function recomputes each
 * target from the live project when it sends, so this is a preview.
 */
import { AlertTriangle, Loader2, Upload } from 'lucide-react';
import { Modal } from './Modal';
import type { ReviewLine } from '../lib/dtools/reviewNotes';

const money = (n: number | null | undefined) =>
  typeof n === 'number' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const signed = (n: number) => `${n < 0 ? '-' : '+'}${money(Math.abs(n))}`;

export function CatalogPricePushDialog({
  open, lines, busy, error, onClose, onConfirm,
}: {
  open: boolean;
  lines: ReviewLine[];          // selected, pushable lines
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const delta = lines.reduce((s, l) => s + ((l.target?.cost ?? 0) - (l.unitCost ?? 0)) * (l.quantity || 1), 0);

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title="Push costs to D-Tools" wide>
      <p className="text-sm text-text-secondary">
        {lines.length} line{lines.length === 1 ? '' : 's'} will get a new unit cost and Priced From, plus a note saying who
        changed it and why. <span className="font-medium text-text-primary">Sell price is not changed.</span>
      </p>

      <div className="mt-4 max-h-[50vh] overflow-y-auto rounded-lg border border-border">
        <table className="w-full text-xs">
          <thead className="bg-surface text-text-secondary sticky top-0">
            <tr>
              <th className="text-left font-medium px-3 py-2">Item</th>
              <th className="text-right font-medium px-3 py-2">Qty</th>
              <th className="text-right font-medium px-3 py-2">Cost</th>
              <th className="text-left font-medium px-3 py-2">Priced From</th>
              <th className="text-left font-medium px-3 py-2">Why</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const pfChanges = l.target?.pricedFrom && l.target.pricedFrom !== l.pricedFrom;
              return (
                <tr key={l.siItemId} className="border-t border-border align-top">
                  <td className="px-3 py-2">
                    <div className="font-medium text-text-primary">{l.manufacturer} {l.model}</div>
                    <div className="text-text-secondary">{l.location}</div>
                  </td>
                  <td className="px-3 py-2 text-right">{l.quantity ?? '—'}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <span className="text-text-secondary line-through">{money(l.unitCost)}</span>{' '}
                    <span className="font-medium text-text-primary">{money(l.target?.cost)}</span>
                  </td>
                  <td className="px-3 py-2">
                    {pfChanges ? (
                      <>
                        <div className="text-text-secondary line-through">{l.pricedFrom || 'blank'}</div>
                        <div className="text-text-primary">{l.target!.pricedFrom}</div>
                      </>
                    ) : (
                      <span className="text-text-secondary">{l.pricedFrom || 'blank'} (unchanged)</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-text-secondary">{l.target?.reason}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 text-sm">
        Total cost change: <span className={`font-semibold ${delta < 0 ? 'text-green-700' : 'text-red-700'}`}>{signed(delta)}</span>
        <span className="text-text-secondary"> (unit change × quantity)</span>
      </div>

      <div className="mt-4 flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
        <div>
          SI applies this the next time the project is checked out, with no accept step. Clicking "Update from Catalog" in
          SI's Compare and Sync window can put the old SI catalog cost back; the note on each line explains the change.
          You can undo the push from Review history.
        </div>
      </div>

      {error && <div className="mt-3 text-sm text-red-700">{error}</div>}

      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} disabled={busy} className="text-sm px-3 py-2 border border-border rounded-lg hover:bg-surface disabled:opacity-50">
          Cancel
        </button>
        <button
          onClick={onConfirm}
          disabled={busy || lines.length === 0}
          className="flex items-center gap-1.5 text-sm px-3 py-2 bg-orange text-white rounded-lg hover:bg-orange/90 disabled:opacity-50"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          Push {lines.length} cost{lines.length === 1 ? '' : 's'} to D-Tools
        </button>
      </div>
    </Modal>
  );
}

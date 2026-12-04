// Formatting helpers shared by the Vendor Connections screens.

export const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const pct = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${Number(n).toFixed(1)}%`;
export const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
export const th = 'px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-text-secondary text-left';
export const td = 'px-3 py-2';

export const RUN_TONE: Record<string, 'green' | 'amber' | 'navy' | 'gray' | 'red'> = {
  completed: 'green', running: 'navy', queued: 'navy', failed: 'red', canceled: 'gray',
};

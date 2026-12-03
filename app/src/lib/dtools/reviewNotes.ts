/**
 * Auto-Review → D-Tools review notes (client wrapper for the
 * `dtools-review-notes` edge function).
 *
 * The function checks every product line on the live D-Tools project against
 * the Project Tools catalog (preferred + alternate vendor pricing) and writes
 * findings into the SI "Review Notes" line custom field. Correct lines get no
 * note. Cost/price are never changed.
 *
 *   previewReviewNotes(id)  — dry run, returns the notes that would be written
 *   sendReviewNotes(id)     — publish to D-Tools (admin only); applies on next SI check-out
 *   reviewNotesStatus(id)   — refresh pending publishes' D-Tools status
 *   fetchReviewHistory(id)  — every send on the project (newest first)
 *   fetchReviewSnapshot(id) — one send's saved lines and notes
 */

import { supabase } from '../supabase';

export type ReviewNoteRule =
  | 'CHEAPER_SOURCE'
  | 'COST_MISMATCH'
  | 'UNLISTED_VENDOR'
  | 'MISSING_PRICED_FROM'
  | 'COST_VS_CATALOG'
  | 'NOT_IN_CATALOG'
  | 'REVIEWED_PRICE'
  | 'CONFIRM_PRICE'
  | 'APPROVED';                          // reviewer approved the line as priced (no note)

/** Reviewer input for one D-Tools line (dtools_review_line_inputs). */
export interface ReviewLineInput {
  si_item_id: string;
  reviewed_cost: number | string | null;
  reviewed_source: string | null;
  reviewed_on: string | null;          // YYYY-MM-DD
  confirm_requested: boolean;
  confirm_reason: string | null;
  reviewer_name: string | null;
  approved?: boolean;                  // approved as priced (absent before the approvals migration)
  approved_cost?: number | string | null;
  approved_at?: string | null;
  approved_by_name?: string | null;
}

/** Every product line on the project, as the function checked it. */
export interface ReviewLine {
  siItemId: string;
  model: string;
  manufacturer: string;
  location: string;
  description: string;
  quantity: number | null;
  unitCost: number | null;
  pricedFrom: string;
  inCatalog: boolean;
  cheapest: { vendor: string; cost: number; promo: boolean } | null;
  rule: ReviewNoteRule | null;
  note: string | null;                 // what will be written to SI (null = no note)
  skipped: string | null;              // why the line wasn't checked
  input: ReviewLineInput | null;
  change?: ReviewLineChange | null;    // what a send does to the field (older deploys: absent)
  previousNote?: string | null;        // what was in the field before
  newerThanCatalog?: boolean;          // Priced From is the compared vendor, dated after the catalog price
  approvalStale?: boolean;             // approved earlier, but the cost has changed since
  target?: PriceTarget | null;         // what a price push would set
  pushable?: boolean;                  // the target changes cost or Priced From, and nothing is pending
  pendingPush?: PendingPush | null;    // a price push (or undo) waiting for SI to apply it
}

/** What a price push would set on a line. */
export interface PriceTarget {
  cost: number;
  pricedFrom: string | null;           // null = leave Priced From as it is
  reason: string;
}

export interface PendingPush {
  cost: number;
  pricedFrom: string;
  at: string;                          // ISO, when it was pushed
  kind: 'prices' | 'undo';
}

/** One line of a price push, as logged (history + undo). */
export interface PriceChange {
  siItemId: string;
  manufacturer: string;
  model: string;
  location: string;
  quantity: number | null;
  beforeCost: number | null;
  afterCost: number;
  beforePricedFrom: string;
  afterPricedFrom: string;
  reason: string;
}

/** What a send does to a line's Review Notes field. */
export type ReviewLineChange = 'new' | 'updated' | 'still_open' | 'cleared' | 'manual' | 'none';

/** Lines the pricing walkthrough covers: not in catalog, checked, and not handled yet. */
export const isOutstanding = (l: ReviewLine) =>
  !l.inCatalog && !l.skipped && l.rule !== 'APPROVED'
  && (l.input?.reviewed_cost == null || l.input.reviewed_cost === '')
  && !l.input?.confirm_requested;

export interface ReviewNoteLine {
  siItemId: string;
  model: string;
  manufacturer: string;
  location: string;
  rule: ReviewNoteRule;
  note: string;
}

export interface ReviewNotesSummary {
  linesChecked: number;
  counts: Record<string, number>;
  notesToSet: number;
  notesToClear: number;
  unchanged: number;
  conflicts: number;
  changes?: Record<ReviewLineChange, number>;
}

export interface ReviewNotePush {
  id: string;
  project_id: string;
  message_id: string;
  custom_field: number;
  status: 'pending' | 'imported' | 'failed';
  notes_set: number;
  notes_cleared: number;
  lines_checked: number;
  error_message: string | null;
  imported_on: string | null;
  created_at: string;
  kind?: 'notes' | 'prices' | 'undo';
  undo_of?: string | null;
  undone_at?: string | null;
}

/** Who/what/when for a run (used by the page header and the PDF export). */
export interface ReviewRunMeta {
  projectNumber: string;
  projectName: string;
  dtoolsProjectName: string;
  ranAt: string;   // ISO
  ranBy: string;
}

export interface ReviewNotesResult {
  dryRun: boolean;
  sent?: boolean;
  reason?: string;
  field: number | null;
  summary: ReviewNotesSummary;
  notes: ReviewNoteLine[];
  conflicts?: string[];
  lines?: ReviewLine[];
  meta?: ReviewRunMeta;
  timings?: Record<string, number>;   // ms per stage + total
  messageId?: string;
  push?: ReviewNotePush;
  canPushPrices?: boolean;            // the signed-in user is on the price push allow-list
  pricePush?: boolean;                // this response is a price push
  priceChanges?: PriceChange[];
  logError?: string | null;           // the push went to D-Tools but its log row failed
}

/** Progress events from a streamed run. */
export type ReviewStage = 'dtools' | 'catalog' | 'check' | 'send';
export interface ReviewStageEvent {
  stage: ReviewStage;
  status: 'start' | 'done';
  detail?: string;
  ms?: number;
}

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('dtools-review-notes', { body });
  if (error) {
    // Surface the function's own error message when there is one.
    const ctx = (error as { context?: Response }).context;
    const detail = ctx ? await ctx.json().catch(() => null) : null;
    throw new Error(detail?.error ?? error.message);
  }
  return data as T;
}

export const previewReviewNotes = (projectId: string) =>
  invoke<ReviewNotesResult>({ projectId, action: 'run', send: false });

/**
 * Dry run with live progress: the function streams one NDJSON line per stage
 * (D-Tools fetch, catalog match, check), then the result.
 */
export async function previewReviewNotesWithProgress(
  projectId: string,
  onStage: (e: ReviewStageEvent) => void,
): Promise<ReviewNotesResult> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not signed in');
  const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/dtools-review-notes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ projectId, action: 'run', send: false, stream: true }),
  });
  // Auth / membership failures come back as a plain JSON error before streaming starts.
  if (!res.ok || !res.body || !(res.headers.get('Content-Type') ?? '').includes('ndjson')) {
    const detail = await res.json().catch(() => null);
    if (res.ok && detail && !detail.error) return detail as ReviewNotesResult; // older function: plain JSON
    throw new Error(detail?.error ?? `Check failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result: ReviewNotesResult | null = null;
  const handle = (line: string) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === 'stage') onStage(msg as ReviewStageEvent);
    else if (msg.type === 'result') result = msg.data as ReviewNotesResult;
    else if (msg.type === 'error') throw new Error(msg.error);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      handle(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  handle(buf);
  if (!result) throw new Error('The check ended without a result');
  return result;
}

export const sendReviewNotes = (projectId: string) =>
  invoke<ReviewNotesResult>({ projectId, action: 'run', send: true });

export const reviewNotesStatus = (projectId: string) =>
  invoke<{ push: ReviewNotePush | null }>({ projectId, action: 'status' });

/**
 * Push the check's target cost + Priced From into D-Tools for these lines
 * (allow-listed admins only; the function recomputes every target itself).
 */
export const pushPrices = (projectId: string, siItemIds: string[]) =>
  invoke<ReviewNotesResult>({ projectId, action: 'push_prices', siItemIds });

/** Send a price push's "before" cost and Priced From back to D-Tools. */
export const undoPricePush = (projectId: string, pushId: string) =>
  invoke<{ undone: number; messageId: string; push: ReviewNotePush | null }>({ projectId, action: 'undo_price_push', pushId });

// ── Review history (one entry per send; read straight from the push log) ────

export interface ReviewHistoryEntry {
  id: string;
  number: number;                      // 1 = first review on the project
  createdAt: string;
  status: ReviewNotePush['status'];
  errorMessage: string | null;
  importedOn: string | null;
  notesSet: number;
  notesCleared: number;
  linesChecked: number;
  changes: Record<ReviewLineChange, number> | null;   // null for sends before the history existed
  ranBy: string;
  hasSnapshot: boolean;
  kind: 'notes' | 'prices' | 'undo';
  undoOf: string | null;              // undo: the price push it reversed
  undoneAt: string | null;            // price push: when it was undone
  pricesPushed: number | null;        // price push / undo: lines changed
  costDelta: number | null;           // price push / undo: total cost change (unit change x qty)
}

export interface ReviewSnapshot {
  meta: ReviewRunMeta;
  field: number | null;
  summary: ReviewNotesSummary;
  lines: ReviewLine[];
  priceChanges?: PriceChange[] | null; // price push / undo rows
}

/** Every send on the project, newest first, without the (large) snapshots. */
export async function fetchReviewHistory(projectId: string): Promise<ReviewHistoryEntry[]> {
  const { data, error } = await supabase
    .from('dtools_review_note_pushes')
    .select('id, created_at, status, error_message, imported_on, notes_set, notes_cleared, lines_checked, summary, kind, undo_of, undone_at, ran_by:snapshot->meta->>ranBy, ran_at:snapshot->meta->>ranAt, profiles!dtools_review_note_pushes_created_by_fkey(full_name, email)')
    .eq('project_id', projectId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  type Row = {
    id: string; created_at: string; status: ReviewNotePush['status']; error_message: string | null;
    imported_on: string | null; notes_set: number; notes_cleared: number; lines_checked: number;
    summary: (Partial<ReviewNotesSummary> & { pricesPushed?: number; pricesUndone?: number; costDelta?: number }) | null;
    ran_by: string | null; ran_at: string | null;
    kind: 'notes' | 'prices' | 'undo' | null; undo_of: string | null; undone_at: string | null;
    profiles: { full_name: string | null; email: string | null } | null;
  };
  return ((data ?? []) as unknown as Row[]).map((r, i) => ({
    id: r.id,
    number: i + 1,
    createdAt: r.created_at,
    status: r.status,
    errorMessage: r.error_message,
    importedOn: r.imported_on,
    notesSet: r.notes_set,
    notesCleared: r.notes_cleared,
    linesChecked: r.lines_checked,
    changes: r.summary?.changes ?? null,
    ranBy: r.ran_by || r.profiles?.full_name || r.profiles?.email || '',
    hasSnapshot: !!r.ran_at,
    kind: r.kind ?? 'notes',
    undoOf: r.undo_of,
    undoneAt: r.undone_at,
    pricesPushed: r.summary?.pricesPushed ?? r.summary?.pricesUndone ?? null,
    costDelta: r.summary?.costDelta ?? null,
  })).reverse();
}

/** One review's full snapshot (null for sends before the history existed). */
export async function fetchReviewSnapshot(pushId: string): Promise<ReviewSnapshot | null> {
  const { data, error } = await supabase
    .from('dtools_review_note_pushes')
    .select('snapshot, price_changes')
    .eq('id', pushId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  // An undo has price changes but no snapshot: hand back just its changes.
  if (!data?.snapshot && data?.price_changes) {
    return { meta: null as unknown as ReviewRunMeta, field: null, summary: null as unknown as ReviewNotesSummary, lines: [], priceChanges: data.price_changes as PriceChange[] };
  }
  if (data?.snapshot) return { ...(data.snapshot as ReviewSnapshot), priceChanges: (data.price_changes as PriceChange[] | null) ?? null };
  return (data?.snapshot as ReviewSnapshot | null) ?? null;
}

// ── Reviewer inputs (admin-only writes; RLS enforces it) ────────────────────

export interface ReviewLineInputPatch {
  manufacturer?: string;
  model?: string;
  reviewed_cost?: number | null;
  reviewed_source?: string | null;
  reviewed_on?: string | null;
  confirm_requested?: boolean;
  confirm_reason?: string | null;
  approved?: boolean;
  approved_cost?: number | null;       // the line's unit cost being approved
}

/** Create or update the reviewer input for one line. Reviewer name is stamped server-side. */
export async function saveReviewLineInput(projectId: string, siItemId: string, patch: ReviewLineInputPatch): Promise<void> {
  const { error } = await supabase
    .from('dtools_review_line_inputs')
    .upsert({ project_id: projectId, si_item_id: siItemId, ...patch }, { onConflict: 'project_id,si_item_id' });
  if (error) throw new Error(error.message);
}

/** Remove the reviewer input for one line entirely. */
export async function deleteReviewLineInput(projectId: string, siItemId: string): Promise<void> {
  const { error } = await supabase
    .from('dtools_review_line_inputs')
    .delete()
    .eq('project_id', projectId)
    .eq('si_item_id', siItemId);
  if (error) throw new Error(error.message);
}

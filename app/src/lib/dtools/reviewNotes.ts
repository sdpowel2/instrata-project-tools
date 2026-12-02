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
 *   reviewNotesStatus(id)   — refresh the latest publish's D-Tools status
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
  | 'CONFIRM_PRICE';

/** Reviewer input for one D-Tools line (dtools_review_line_inputs). */
export interface ReviewLineInput {
  si_item_id: string;
  reviewed_cost: number | string | null;
  reviewed_source: string | null;
  reviewed_on: string | null;          // YYYY-MM-DD
  confirm_requested: boolean;
  confirm_reason: string | null;
  reviewer_name: string | null;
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
}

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
  messageId?: string;
  push?: ReviewNotePush;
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

export const sendReviewNotes = (projectId: string) =>
  invoke<ReviewNotesResult>({ projectId, action: 'run', send: true });

export const reviewNotesStatus = (projectId: string) =>
  invoke<{ push: ReviewNotePush | null }>({ projectId, action: 'status' });

// ── Reviewer inputs (admin-only writes; RLS enforces it) ────────────────────

export interface ReviewLineInputPatch {
  manufacturer?: string;
  model?: string;
  reviewed_cost?: number | null;
  reviewed_source?: string | null;
  reviewed_on?: string | null;
  confirm_requested?: boolean;
  confirm_reason?: string | null;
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

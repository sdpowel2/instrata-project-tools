-- Review history for the D-Tools Catalog Check.
--
-- Each send to D-Tools already logs a row in dtools_review_note_pushes, but
-- only with counts. This adds the full picture of that review, so the
-- Auto-Review page can list past reviews and show (or export) their notes:
--
--   snapshot = {
--     meta:    { projectNumber, projectName, dtoolsProjectName, ranAt, ranBy },
--     field:   14,
--     summary: { linesChecked, counts, notesToSet, notesToClear, unchanged, conflicts, changes },
--     lines:   [ every product line as checked, plus
--                change:       'new' | 'updated' | 'still_open' | 'cleared' | 'manual' | 'none',
--                previousNote: what was in the Review Notes field before the send ]
--   }
--
-- Written by the dtools-review-notes edge function (service role). Rows sent
-- before this migration keep a null snapshot (counts only). Safe to re-run.

alter table public.dtools_review_note_pushes
  add column if not exists snapshot jsonb;

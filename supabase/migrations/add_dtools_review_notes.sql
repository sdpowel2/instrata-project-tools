-- ============================================================================
-- Auto-Review → D-Tools review notes
--
-- The dtools-review-notes edge function checks each product line's cost
-- against the Project Tools catalog (preferred + alternate vendor pricing) and
-- writes findings into a dedicated SI line-item custom field. This adds:
--   1. review_config keys for the check and the target custom field
--   2. dtools_review_note_pushes — one row per publish, for status tracking
--
-- Run in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

-- ── 1. Config ────────────────────────────────────────────────────────────────
insert into public.review_config (key, value, label, data_type) values
  ('dtools_review_notes_field',       '14',       'D-Tools Review Notes custom field # (item CF, text; never 1)',   'number'),
  ('review_cost_match_tolerance_pct', '0.25',     'Cost "matches catalog" tolerance (%)',                           'percent'),
  ('review_cheaper_min_pct',          '1',        'Cheaper vendor: minimum savings (%)',                            'percent'),
  ('review_cheaper_min_dollars',      '1',        'Cheaper vendor: minimum savings per unit ($)',                   'number'),
  ('review_note_missing_priced_from', 'yes',      'Note lines with a blank Priced From (yes/no)',                   'text'),
  ('review_note_not_in_catalog',      'no',       'Note lines not in the catalog (yes/no)',                         'text'),
  ('review_vendor_aliases',           '',         'Vendor aliases, e.g. "TD Synnex=Synnex, Exertis Almo=Almo"',     'list'),
  ('review_skip_manufacturers',       'Premiere', 'Manufacturers skipped by the cost check (internal line items)',  'list')
on conflict (key) do nothing;

-- ── 2. Push log ──────────────────────────────────────────────────────────────
create table if not exists public.dtools_review_note_pushes (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references public.projects(id) on delete cascade,
  dtools_project_id text not null,
  message_id        text not null,                  -- D-Tools' MessageId (from the publish response)
  custom_field      integer not null,               -- SI item custom field the notes went to
  status            text not null default 'pending'
                      check (status in ('pending', 'imported', 'failed')),
  notes_set         integer not null default 0,
  notes_cleared     integer not null default 0,
  lines_checked     integer not null default 0,
  summary           jsonb not null default '{}'::jsonb,
  error_message     text,
  imported_on       timestamptz,
  created_by        uuid references public.profiles(id) on delete set null,
  created_at        timestamptz not null default now()
);

create index if not exists idx_drnp_project on public.dtools_review_note_pushes (project_id, created_at desc);

-- Reads open to signed-in users; writes only via the edge function (service role).
alter table public.dtools_review_note_pushes enable row level security;
drop policy if exists "drnp_read" on public.dtools_review_note_pushes;
create policy "drnp_read" on public.dtools_review_note_pushes for select using (auth.role() = 'authenticated');

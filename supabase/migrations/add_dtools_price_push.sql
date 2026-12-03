-- D-Tools Catalog Check: allow-listed price push.
--
-- A few admins (Settings → `dtools_price_push_users`, user ids or emails,
-- comma-separated; empty = nobody) can push a flagged line's target cost and
-- Priced From straight into the D-Tools project, with a trace note on the line.
-- The dtools-review-notes function enforces the list; the page only shows the
-- controls to those users. Each push is logged in dtools_review_note_pushes with
-- every line's before/after values, so it shows in Review history and can be
-- undone (an undo is logged as its own row, kind 'undo').
--
-- Safe to re-run. The allow-list starts empty; add users in Settings or with
--   update public.review_config set value = '<user id>' where key = 'dtools_price_push_users';

insert into public.review_config (key, value, label, data_type) values
  ('dtools_price_push_users', '', 'D-Tools price push: allowed users (user ids or emails, comma-separated; empty = nobody)', 'list')
on conflict (key) do nothing;

alter table public.dtools_review_note_pushes
  add column if not exists kind          text not null default 'notes',
  add column if not exists price_changes jsonb,          -- [{ siItemId, model, beforeCost, afterCost, beforePricedFrom, afterPricedFrom, … }]
  add column if not exists undo_of       uuid references public.dtools_review_note_pushes(id) on delete set null,
  add column if not exists undone_at     timestamptz,
  add column if not exists undone_by     uuid references public.profiles(id) on delete set null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dtools_review_note_pushes_kind_check') then
    alter table public.dtools_review_note_pushes
      add constraint dtools_review_note_pushes_kind_check check (kind in ('notes', 'prices', 'undo'));
  end if;
end $$;

create index if not exists idx_drnp_pending_kind
  on public.dtools_review_note_pushes (project_id, kind) where status = 'pending';

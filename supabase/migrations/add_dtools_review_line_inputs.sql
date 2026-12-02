-- ============================================================================
-- Auto-Review → D-Tools review notes: reviewer inputs per line
--
-- On the Auto-Review page a reviewer can, per D-Tools line:
--   • enter a reviewed price + source + date for an item the catalog doesn't
--     have → note "Catalog price not found. <name> priced at $X from <source> on <date>."
--   • press "Please Confirm Price" → note asking the IC to confirm (send the
--     quote / registration), e.g. a custom DVLED wall or suspiciously low pricing.
-- dtools-review-notes merges these rows into the notes it writes to SI.
--
-- Writes are admin-only (reviewers). reviewer_id / reviewer_name / updated_at
-- are stamped by trigger from the signed-in user, not trusted from the client.
--
-- Run in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

create table if not exists public.dtools_review_line_inputs (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references public.projects(id) on delete cascade,
  si_item_id        text not null,                  -- D-Tools SIItemId of the line
  manufacturer      text,                           -- snapshot, for display only
  model             text,
  reviewed_cost     numeric(12,2) check (reviewed_cost is null or reviewed_cost >= 0),
  reviewed_source   text,                           -- vendor / quote the price came from
  reviewed_on       date,
  confirm_requested boolean not null default false,
  confirm_reason    text,
  reviewer_id       uuid references public.profiles(id) on delete set null,
  reviewer_name     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (project_id, si_item_id)
);

create index if not exists idx_drli_project on public.dtools_review_line_inputs (project_id);

create or replace function public.drli_stamp_reviewer() returns trigger
language plpgsql security definer set search_path = public, auth as $$
begin
  if auth.uid() is not null then
    new.reviewer_id := auth.uid();
    select coalesce(nullif(full_name, ''), email) into new.reviewer_name
      from public.profiles where id = auth.uid();
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_drli_stamp_reviewer on public.dtools_review_line_inputs;
create trigger trg_drli_stamp_reviewer
  before insert or update on public.dtools_review_line_inputs
  for each row execute function public.drli_stamp_reviewer();

alter table public.dtools_review_line_inputs enable row level security;

drop policy if exists "drli_read"        on public.dtools_review_line_inputs;
drop policy if exists "drli_admin_write" on public.dtools_review_line_inputs;

create policy "drli_read" on public.dtools_review_line_inputs
  for select to authenticated using (true);

create policy "drli_admin_write" on public.dtools_review_line_inputs
  for all to authenticated
  using (exists (select 1 from public.profiles where id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from public.profiles where id = auth.uid() and role = 'admin'));

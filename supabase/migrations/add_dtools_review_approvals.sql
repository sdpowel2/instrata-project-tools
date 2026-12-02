-- D-Tools Catalog Check: line approvals + a case-insensitive catalog lookup.
--
-- 1. Approvals. A reviewer can approve a flagged line as correctly priced (for
--    example ADI pricing the catalog doesn't have yet). An approved line gets no
--    note, and an earlier note is cleared on the next send. The approval
--    remembers the unit cost it was given at; if the line's cost changes, it
--    lapses and the line is checked again. approved_at / approved_by_name are
--    stamped by the existing reviewer trigger.
--
-- 2. catalog_match(keys). The check used exact-case `model_number in (...)`
--    lookups, so "VOCIA MS-1E" missed "Vocia MS-1e", and Biamp's SKU-numbered
--    rows (model 920-00438-00001, description "AMP-A460H") never matched the
--    D-Tools model at all. This returns catalog rows whose model, part number or
--    short description equals any key, ignoring case and outer spaces. The
--    function then only trusts a description match for the same manufacturer.
--
-- Safe to re-run.

-- ── 1. Approvals ────────────────────────────────────────────────────────────
alter table public.dtools_review_line_inputs
  add column if not exists approved         boolean not null default false,
  add column if not exists approved_cost    numeric(12,2),
  add column if not exists approved_at      timestamptz,
  add column if not exists approved_by_name text;

create or replace function public.drli_stamp_reviewer() returns trigger
language plpgsql security definer set search_path = public, auth as $$
begin
  if auth.uid() is not null then
    new.reviewer_id := auth.uid();
    select coalesce(nullif(full_name, ''), email) into new.reviewer_name
      from public.profiles where id = auth.uid();
  end if;
  -- Stamp who approved and when, at the moment a line becomes approved.
  if new.approved and (tg_op = 'INSERT' or not coalesce(old.approved, false)) then
    new.approved_at := now();
    new.approved_by_name := new.reviewer_name;
  elsif not new.approved then
    new.approved_at := null;
    new.approved_by_name := null;
    new.approved_cost := null;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- ── 2. Case-insensitive catalog lookup ──────────────────────────────────────
create index if not exists idx_product_catalog_model_upper
  on public.product_catalog (upper(btrim(model_number)));
create index if not exists idx_product_catalog_part_upper
  on public.product_catalog (upper(btrim(part_number)));
create index if not exists idx_product_catalog_desc_upper
  on public.product_catalog (upper(btrim(description)))
  where length(description) <= 120;

create or replace function public.catalog_match(keys text[])
returns table (
  id               uuid,
  manufacturer     text,
  model_number     text,
  part_number      text,
  aliases          text,
  cost             numeric,
  unit_of_measure  text,
  description      text,
  priced_from      text,
  preferred_vendor text,
  price_date       date
)
language sql stable
as $$
  -- keys arrive upper-cased and trimmed (dtools-review-notes does that).
  select p.id, p.manufacturer, p.model_number, p.part_number, p.aliases, p.cost, p.unit_of_measure,
         p.description, p.priced_from, p.preferred_vendor, p.price_date
  from public.product_catalog p
  where upper(btrim(p.model_number)) = any (keys)
     or upper(btrim(p.part_number)) = any (keys)
     or (length(p.description) <= 120 and upper(btrim(p.description)) = any (keys));
$$;

revoke all on function public.catalog_match(text[]) from public, anon;
grant execute on function public.catalog_match(text[]) to authenticated, service_role;

analyze public.product_catalog;

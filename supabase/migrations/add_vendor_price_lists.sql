-- ============================================================================
-- Vendor price lists (file-based vendor connections) + catalog actions
--
-- Plan: Product Spec/vendor-price-lists-plan.md. Applies after
-- add_vendor_connections.sql and fix_vendor_dry_run_holds.sql.
--
-- 1. File connections. vendor_connections.kind = 'file' (Midwich): no API, no
--    schedule. Someone uploads the vendor's price list (Excel) each month.
--    The browser reads the workbook and stages the rows; SQL matches them to
--    catalog products and pushes prices through the same vendor_apply_prices
--    pipeline as TD SYNNEX (dry run first, then Apply; ±threshold held).
-- 2. New products are added to the catalog by brand (vendor_brand_map), never
--    automatically unless a brand is set to "keep up to date".
-- 3. Catalog actions on flagged products (any connection): mark discontinued,
--    remove from catalog (soft: the product moves into a logged snapshot and a
--    marker stops imports re-creating it), remove one vendor's price. All
--    logged in vendor_catalog_actions with Undo.
-- 4. Access: admins, plus people on the Settings allow-list
--    `vendor_price_list_users` (user ids or emails), who can upload, dry run
--    and apply price lists. Held approvals, brand adds, SKU matching and
--    catalog actions stay admin-only.
--
-- Price-list work runs in short RPC calls driven by the page (each well under
-- the API statement timeout), so the edge function's tick ignores file
-- connections.
--
-- Run in the Supabase SQL Editor (or `npx supabase db query --linked -f`).
-- Safe to re-run.
-- ============================================================================

-- ── 1. Connections: kind + expected cadence ─────────────────────────────────
alter table public.vendor_connections
  add column if not exists kind                text not null default 'api',
  add column if not exists expected_every_days integer;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'vendor_connections_kind_check') then
    alter table public.vendor_connections add constraint vendor_connections_kind_check check (kind in ('api', 'file'));
  end if;
end $$;

insert into public.vendor_connections
  (key, display_name, vendor_name, kind, environment, enabled, frequency, apply_mode, capture_promo, expected_every_days)
values ('midwich', 'Midwich', 'Midwich', 'file', 'production', false, 'manual', 'dry_run', false, 31)
on conflict (key) do nothing;

-- ── 2. Allow-list ───────────────────────────────────────────────────────────
insert into public.review_config (key, value, label, data_type) values
  ('vendor_price_list_users', '',
   'Vendor price lists: people who can upload and apply price lists (user ids or emails, comma-separated; admins always can)', 'list')
on conflict (key) do nothing;

create or replace function public.vendor_can_upload()
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select public.is_admin() or (
    auth.uid() is not null and exists (
      select 1
        from public.review_config c,
             unnest(string_to_array(c.value, ',')) as u(v)
       where c.key = 'vendor_price_list_users'
         and trim(u.v) <> ''
         and lower(trim(u.v)) in (
               lower(auth.uid()::text),
               lower(coalesce((select email from auth.users where id = auth.uid()), '')))
    )
  );
$$;

-- ── 3. Price lists ──────────────────────────────────────────────────────────
create table if not exists public.vendor_price_lists (
  id              uuid primary key default gen_random_uuid(),
  connection_id   uuid not null references public.vendor_connections(id) on delete cascade,
  file_name       text not null,
  storage_path    text,
  price_date      date not null,
  row_count       integer not null default 0,
  rows_loaded     integer not null default 0,
  status          text not null default 'loading' check (status in ('loading', 'matching', 'ready')),
  sku_rows        integer,             -- rows matched by vendor SKU
  part_rows       integer,             -- rows matched by brand + part number (newly linked)
  new_rows        integer,             -- not in the catalog (brand queue)
  ambiguous_rows  integer,             -- part number matches more than one product
  matched_at      timestamptz,
  uploaded_by     uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists idx_vpl_conn_created on public.vendor_price_lists (connection_id, created_at desc);

create table if not exists public.vendor_price_list_rows (
  id                 bigint generated always as identity primary key,
  list_id            uuid not null references public.vendor_price_lists(id) on delete cascade,
  row_no             integer not null,
  brand              text,
  brand_key          text,             -- lower-case alphanumerics of brand
  sku                text,
  model              text,
  name               text,
  vendor_part        text,
  product_category   text,
  main_category      text,
  description        text,
  short_description  text,
  list_price         numeric,
  map_price          numeric,
  dealer             numeric,
  qty                integer,
  unit_width         numeric,
  unit_height        numeric,
  unit_length        numeric,
  unit_weight        numeric,
  upc                text,
  image_url          text,
  date_added         date,
  date_discontinued  date,
  -- Set by matching: sku | part (newly linked) | new | ambiguous | removed (was removed from the catalog) | skip (no price, or discontinued and not in the catalog)
  match              text check (match in ('sku', 'part', 'new', 'ambiguous', 'removed', 'skip')),
  candidates         jsonb,            -- ambiguous: [{product_id, manufacturer, model_number}]
  unique (list_id, row_no)
);
create index if not exists idx_vplr_brand on public.vendor_price_list_rows (list_id, brand_key);
create index if not exists idx_vplr_match on public.vendor_price_list_rows (list_id, match);
create index if not exists idx_vplr_sku   on public.vendor_price_list_rows (list_id, upper(sku));

-- One row can price several catalog products (the same item listed under two
-- spellings of a manufacturer carries the same vendor SKU).
create table if not exists public.vendor_price_list_matches (
  list_id     uuid not null references public.vendor_price_lists(id) on delete cascade,
  row_no      integer not null,
  product_id  uuid not null references public.product_catalog(id) on delete cascade,
  how         text not null check (how in ('sku', 'part', 'manual')),
  primary key (list_id, row_no, product_id)
);
create index if not exists idx_vplm_product on public.vendor_price_list_matches (list_id, product_id);

create index if not exists idx_pvp_vendor_sku_upper on public.product_vendor_pricing (vendor, upper(vendor_sku));

-- Part numbers compared without spaces / punctuation / case ("SSF-1YR-USR-TIER 2" = "SSF-1YR-USR-TIER2").
create or replace function public.vendor_norm_pn(p text)
returns text
language sql immutable parallel safe
as $$ select upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g')) $$;

create index if not exists idx_product_catalog_model_norm on public.product_catalog (public.vendor_norm_pn(model_number));
create index if not exists idx_product_catalog_part_norm  on public.product_catalog (public.vendor_norm_pn(part_number));

-- ── 4. Brand map ────────────────────────────────────────────────────────────
create table if not exists public.vendor_brand_map (
  connection_id  uuid not null references public.vendor_connections(id) on delete cascade,
  brand_key      text not null,
  brand          text not null,
  manufacturer   text,                 -- catalog manufacturer new products are added under
  keep_updated   boolean not null default false,
  source         text not null default 'learned' check (source in ('learned', 'manual')),
  updated_by     uuid references auth.users(id) on delete set null,
  updated_at     timestamptz not null default now(),
  primary key (connection_id, brand_key)
);

-- ── 5. Catalog actions (log + undo + removal marker) ───────────────────────
create table if not exists public.vendor_catalog_actions (
  id             uuid primary key default gen_random_uuid(),
  batch_id       uuid not null,
  action         text not null check (action in ('add', 'discontinue', 'remove', 'remove_vendor_price', 'link')),
  connection_id  uuid references public.vendor_connections(id) on delete set null,
  list_id        uuid references public.vendor_price_lists(id) on delete set null,
  product_id     uuid,                 -- no FK: a removed product is deleted (its snapshot is here)
  manufacturer   text not null,
  model_number   text not null,
  brand          text,
  snapshot       jsonb,
  done_by        uuid references auth.users(id) on delete set null default auth.uid(),
  done_at        timestamptz not null default now(),
  undone_at      timestamptz,
  undone_by      uuid references auth.users(id) on delete set null
);
create index if not exists idx_vca_removed on public.vendor_catalog_actions (manufacturer, model_number)
  where action = 'remove' and undone_at is null;
create index if not exists idx_vca_product on public.vendor_catalog_actions (product_id);
create index if not exists idx_vca_conn    on public.vendor_catalog_actions (connection_id, action, done_at desc);

alter table public.product_catalog
  add column if not exists discontinued_at  timestamptz,
  add column if not exists discontinued_by  uuid;

-- ── 6. Columns on existing vendor tables ────────────────────────────────────
alter table public.vendor_sync_runs
  add column if not exists price_list_id uuid references public.vendor_price_lists(id) on delete set null,
  add column if not exists cursor_row    integer,
  add column if not exists added         integer not null default 0;

alter table public.vendor_price_changes
  add column if not exists old_map_price numeric,
  add column if not exists new_map_price numeric,
  add column if not exists price_date    date,
  add column if not exists source_file   text;

do $$
begin
  alter table public.vendor_sync_runs drop constraint if exists vendor_sync_runs_trigger_check;
  alter table public.vendor_sync_runs add constraint vendor_sync_runs_trigger_check
    check (trigger in ('scheduled', 'manual', 'upload'));
  alter table public.vendor_sku_map drop constraint if exists vendor_sku_map_status_check;
  alter table public.vendor_sku_map add constraint vendor_sku_map_status_check
    check (status in ('matched', 'ambiguous', 'not_found', 'not_authorized', 'inactive', 'discontinued', 'ignored', 'missing'));
end $$;

-- ── 7. RLS ──────────────────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['vendor_price_lists', 'vendor_price_list_rows', 'vendor_price_list_matches',
                           'vendor_brand_map', 'vendor_catalog_actions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_admin', t);
    execute format('create policy %I on public.%I for all using (public.is_admin()) with check (public.is_admin())', t || '_admin', t);
  end loop;
  -- Allow-listed uploaders read what the upload screens show. Writes go through the RPCs below.
  foreach t in array array['vendor_connections', 'vendor_sync_runs', 'vendor_price_changes',
                           'vendor_price_lists', 'vendor_price_list_rows'] loop
    execute format('drop policy if exists %I on public.%I', t || '_uploader_read', t);
    execute format('create policy %I on public.%I for select using (public.vendor_can_upload())', t || '_uploader_read', t);
  end loop;
end $$;

-- Original files, kept for audit.
insert into storage.buckets (id, name, public, file_size_limit)
values ('vendor-price-lists', 'vendor-price-lists', false, 52428800)
on conflict (id) do nothing;

drop policy if exists "vendor price lists upload" on storage.objects;
create policy "vendor price lists upload" on storage.objects for insert
  with check (bucket_id = 'vendor-price-lists' and public.vendor_can_upload());
drop policy if exists "vendor price lists read" on storage.objects;
create policy "vendor price lists read" on storage.objects for select
  using (bucket_id = 'vendor-price-lists' and public.vendor_can_upload());

-- ── 8. Guards ───────────────────────────────────────────────────────────────
-- File-maintained vendor rows get the same protection as API rows: older
-- imports can't overwrite them (newest price_date wins).
create or replace function public.pvp_protect_api_pricing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('app.vendor_pricing_write', true) is distinct from 'on'
     and (old.source_file like 'api:%' or old.source_file like 'file:%')
     and (new.price_date is null or old.price_date is null or new.price_date <= old.price_date) then
    new.dealer_cost            := old.dealer_cost;
    new.promo_cost             := old.promo_cost;
    new.msrp                   := old.msrp;
    new.map_price              := old.map_price;
    new.price_date             := old.price_date;
    new.priced_from            := old.priced_from;
    new.source_file            := old.source_file;
    new.is_preferred           := old.is_preferred;
    new.price_rank             := old.price_rank;
    new.delta_vs_preferred     := old.delta_vs_preferred;
    new.delta_vs_preferred_pct := old.delta_vs_preferred_pct;
  end if;
  return new;
end $$;

create or replace function public.catalog_protect_api_pricing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('app.vendor_pricing_write', true) is distinct from 'on' then
    if exists (select 1 from public.product_vendor_pricing
                where product_id = new.id and is_preferred
                  and (source_file like 'api:%' or source_file like 'file:%')) then
      new.cost                     := old.cost;
      new.unit_price               := old.unit_price;
      new.list_price               := old.list_price;
      new.preferred_vendor         := old.preferred_vendor;
      new.priced_from              := old.priced_from;
      new.price_date               := old.price_date;
      new.alternate_vendor_pricing := old.alternate_vendor_pricing;
      new.alternate_vendors        := old.alternate_vendors;
      new.vendor_count             := old.vendor_count;
    end if;
    -- Marked discontinued here: a D-Tools sync or import can't un-discontinue it.
    if old.discontinued_at is not null then
      new.discontinued    := true;
      new.discontinued_at := old.discontinued_at;
      new.discontinued_by := old.discontinued_by;
    end if;
  end if;
  return new;
end $$;

-- A removed product stays removed: imports (D-Tools sync, CSV, script) skip it.
create or replace function public.catalog_block_removed()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('app.catalog_restore', true) is distinct from 'on'
     and exists (select 1 from public.vendor_catalog_actions
                  where action = 'remove' and undone_at is null
                    and manufacturer = new.manufacturer and model_number = new.model_number) then
    return null;
  end if;
  return new;
end $$;

drop trigger if exists trg_catalog_block_removed on public.product_catalog;
create trigger trg_catalog_block_removed
  before insert on public.product_catalog
  for each row execute function public.catalog_block_removed();

-- ── 9. Work list: discontinued products are no longer looked up ────────────
create or replace function public.vendor_next_work(p_run_id uuid, p_limit integer default 500)
returns table (
  product_id          uuid,
  manufacturer        text,
  model_number        text,
  part_number         text,
  vendor_part_number  text,
  map_status          text,
  vendor_sku          text,
  mfg_code            text,
  match_method        text,
  skip                boolean
)
language sql stable
set search_path = public
as $$
  with r as (
    select vr.*, vc.vendor_name, vc.remap_days
    from public.vendor_sync_runs vr
    join public.vendor_connections vc on vc.id = vr.connection_id
    where vr.id = p_run_id
  )
  select p.id, p.manufacturer, p.model_number, p.part_number, v.vendor_part_number,
         m.status, m.vendor_sku, m.mfg_code, m.match_method,
         coalesce(m.status in ('not_found', 'not_authorized', 'ambiguous')
                  and m.match_method is distinct from 'manual'
                  and m.last_checked_at > now() - make_interval(days => r.remap_days), false) as skip
  from r
  join public.product_vendor_pricing v on v.vendor = r.vendor_name
  join public.product_catalog p        on p.id = v.product_id
  left join public.vendor_sku_map m    on m.connection_id = r.connection_id and m.product_id = p.id
  where (r.cursor is null or p.id > r.cursor)
    and m.status is distinct from 'ignored'
    and not coalesce(p.discontinued, false)
  order by p.id
  limit p_limit;
$$;

create or replace function public.vendor_count_work(p_connection_id uuid)
returns integer
language sql stable
set search_path = public
as $$
  select count(*)::int
  from public.vendor_connections vc
  join public.product_vendor_pricing v on v.vendor = vc.vendor_name
  join public.product_catalog p on p.id = v.product_id
  left join public.vendor_sku_map m on m.connection_id = vc.id and m.product_id = v.product_id
  where vc.id = p_connection_id and m.status is distinct from 'ignored'
    and not coalesce(p.discontinued, false);
$$;

-- ── 10. Writing prices: price date, source and MAP from the caller ─────────
-- vendor_write_change: a file's price date / source are kept on the change row,
-- so approving a held change later still writes the list's date.
create or replace function public.vendor_write_change(p_change_id uuid)
returns void
language plpgsql
set search_path = public
as $$
declare
  ch    public.vendor_price_changes%rowtype;
  conn  public.vendor_connections%rowtype;
  today date := (now() at time zone 'America/New_York')::date;
  d     date;
begin
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into ch from public.vendor_price_changes where id = p_change_id;
  select * into conn from public.vendor_connections where id = ch.connection_id;
  d := coalesce(ch.price_date, today);

  update public.product_vendor_pricing
     set dealer_cost  = ch.new_dealer_cost,
         promo_cost   = ch.new_promo_cost,
         msrp         = coalesce(ch.new_msrp, msrp),
         map_price    = coalesce(ch.new_map_price, map_price),
         vendor_sku   = coalesce(ch.vendor_sku, vendor_sku),
         price_date   = d,
         priced_from  = conn.vendor_name || ' ' || to_char(d, 'MM/DD/YYYY'),
         source_file  = coalesce(ch.source_file, 'api:' || conn.key),
         updated_at   = now()
   where product_id = ch.product_id and vendor = conn.vendor_name;

  perform public.vendor_refresh_product(ch.product_id, conn.recompute_sell_price);

  update public.vendor_price_changes c
     set new_preferred_vendor = p.preferred_vendor,
         preferred_changed    = p.preferred_vendor is distinct from c.old_preferred_vendor,
         new_catalog_cost     = p.cost,
         new_unit_price       = p.unit_price
    from public.product_catalog p
   where c.id = p_change_id and p.id = c.product_id;
end $$;

-- A product that had no sell price gets one when it first gets a cost: the
-- manufacturer's median price/cost ratio in the catalog (cost ÷ 0.70 if it has
-- none), never below MAP. Same rule as adding products by brand.
create or replace function public.vendor_fill_sell_price(p_product_id uuid, p_map numeric)
returns void
language plpgsql
set search_path = public
as $$
declare
  p     public.product_catalog%rowtype;
  ratio numeric;
  sell  numeric;
begin
  select * into p from public.product_catalog where id = p_product_id;
  if not found or coalesce(p.unit_price, 0) > 0 or coalesce(p.cost, 0) <= 0 then return; end if;
  select percentile_cont(0.5) within group (order by unit_price / cost) into ratio
    from public.product_catalog
   where manufacturer = p.manufacturer and cost > 0 and unit_price > 0;
  sell := round(p.cost * coalesce(ratio, 1 / 0.70), 2);
  if p_map > 0 and sell < p_map then sell := p_map; end if;
  perform set_config('app.vendor_pricing_write', 'on', true);
  update public.product_catalog set unit_price = sell where id = p_product_id;
end $$;

-- vendor_apply_prices: rows may also carry map_price, price_date, source_file,
-- vendor_part_number and link (true = the product has no row from this vendor
-- yet: create it). Returns {changed, unchanged, held, missing, linked}.
create or replace function public.vendor_apply_prices(p_run_id uuid, p_rows jsonb)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  run    public.vendor_sync_runs%rowtype;
  conn   public.vendor_connections%rowtype;
  rec    jsonb;
  pid    uuid;
  dealer numeric;
  promo  numeric;
  msrp_v numeric;
  map_v  numeric;
  d      date;
  src    text;
  cur    public.product_vendor_pricing%rowtype;
  cat    public.product_catalog%rowtype;
  pct    numeric;
  over   boolean;
  st     text;
  chg_id uuid;
  is_new boolean;
  today  date := (now() at time zone 'America/New_York')::date;
  n_changed int := 0; n_unchanged int := 0; n_held int := 0; n_missing int := 0; n_linked int := 0;
begin
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into run from public.vendor_sync_runs where id = p_run_id;
  if not found then raise exception 'run % not found', p_run_id; end if;
  select * into conn from public.vendor_connections where id = run.connection_id;

  for rec in select * from jsonb_array_elements(p_rows) loop
    pid    := (rec->>'product_id')::uuid;
    dealer := round(nullif(rec->>'dealer_cost', '')::numeric, 2);
    promo  := round(nullif(rec->>'promo_cost', '')::numeric, 2);
    msrp_v := round(nullif(rec->>'msrp', '')::numeric, 2);
    map_v  := round(nullif(rec->>'map_price', '')::numeric, 2);
    d      := coalesce(nullif(rec->>'price_date', '')::date, today);
    src    := nullif(rec->>'source_file', '');
    if promo is not null and (dealer is null or promo >= dealer or promo <= 0) then promo := null; end if;
    if msrp_v is not null and msrp_v <= 0 then msrp_v := null; end if;
    if map_v is not null and map_v <= 0 then map_v := null; end if;
    is_new := false;

    select * into cur from public.product_vendor_pricing where product_id = pid and vendor = conn.vendor_name;
    if not found then
      if coalesce((rec->>'link')::boolean, false) and dealer is not null and dealer > 0
         and exists (select 1 from public.product_catalog where id = pid) then
        is_new := true;
      else
        n_missing := n_missing + 1;
        continue;
      end if;
    elsif dealer is null or dealer <= 0 then
      n_missing := n_missing + 1;
      continue;
    end if;

    if not is_new
       and cur.dealer_cost is not distinct from dealer
       and cur.promo_cost is not distinct from promo
       and (msrp_v is null or cur.msrp is not distinct from msrp_v)
       and (map_v is null or cur.map_price is not distinct from map_v) then
      n_unchanged := n_unchanged + 1;
      if run.mode = 'apply' then
        -- Same price, newer date: confirm it.
        update public.product_vendor_pricing
           set price_date  = d,
               priced_from = conn.vendor_name || ' ' || to_char(d, 'MM/DD/YYYY'),
               source_file = coalesce(src, 'api:' || conn.key),
               updated_at  = now()
         where id = cur.id and price_date is distinct from d;
        if found then perform public.vendor_refresh_product(pid, conn.recompute_sell_price); end if;
      end if;
      continue;
    end if;

    select * into cat from public.product_catalog where id = pid;
    pct  := case when not is_new and cur.dealer_cost > 0 then round((dealer - cur.dealer_cost) / cur.dealer_cost * 100, 2) end;
    over := pct is not null and abs(pct) > conn.change_threshold_pct;
    st   := case
              when run.mode <> 'apply' then 'dry_run'
              when over then 'held'
              else 'applied'
            end;

    if run.mode = 'apply' then
      update public.vendor_price_changes
         set state = 'superseded'
       where product_id = pid and connection_id = conn.id and state = 'held';
      if is_new then
        insert into public.product_vendor_pricing (product_id, vendor, vendor_type, vendor_part_number, vendor_sku, price_date, source_file)
        values (pid, conn.vendor_name, 'Distributor', nullif(rec->>'vendor_part_number', ''), rec->>'vendor_sku', d, src);
      end if;
    end if;

    insert into public.vendor_price_changes (
      run_id, connection_id, product_id, vendor_sku,
      old_dealer_cost, new_dealer_cost, old_promo_cost, new_promo_cost, old_msrp, new_msrp,
      old_map_price, new_map_price, price_date, source_file,
      pct_change, old_preferred_vendor, old_catalog_cost, old_unit_price, state
    ) values (
      run.id, conn.id, pid, rec->>'vendor_sku',
      case when is_new then null else cur.dealer_cost end, dealer,
      case when is_new then null else cur.promo_cost end, promo,
      case when is_new then null else cur.msrp end, msrp_v,
      case when is_new then null else cur.map_price end, map_v, d, src,
      pct, cat.preferred_vendor, cat.cost, cat.unit_price, st
    ) returning id into chg_id;

    if is_new then n_linked := n_linked + 1; end if;
    if st = 'applied' then
      perform public.vendor_write_change(chg_id);
      if is_new then
        perform public.vendor_fill_sell_price(pid, map_v);
        update public.vendor_price_changes c set new_unit_price = p.unit_price
          from public.product_catalog p where c.id = chg_id and p.id = pid;
      end if;
      n_changed := n_changed + 1;
    elsif over then
      n_held := n_held + 1;        -- held, or (dry run) would be held
    else
      n_changed := n_changed + 1;  -- dry run: would change
    end if;
  end loop;

  return jsonb_build_object('changed', n_changed, 'unchanged', n_unchanged, 'held', n_held,
                            'missing', n_missing, 'linked', n_linked);
end $$;

-- ── 11. Price-list intake (called from the page) ───────────────────────────
create or replace function public.vendor_price_list_create(
  p_connection_id uuid, p_file_name text, p_storage_path text, p_price_date date, p_row_count integer
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare lid uuid;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to upload price lists'; end if;
  if not exists (select 1 from public.vendor_connections where id = p_connection_id and kind = 'file') then
    raise exception 'not a price-list connection';
  end if;
  insert into public.vendor_price_lists (connection_id, file_name, storage_path, price_date, row_count, uploaded_by)
  values (p_connection_id, p_file_name, p_storage_path, p_price_date, p_row_count, auth.uid())
  returning id into lid;
  return lid;
end $$;

-- p_rows: [{row_no, brand, sku, model, name, vendor_part, product_category, main_category, description,
--           short_description, list_price, map_price, dealer, qty, unit_width, unit_height, unit_length,
--           unit_weight, upc, image_url, date_added, date_discontinued}]
create or replace function public.vendor_price_list_add_rows(p_list_id uuid, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to upload price lists'; end if;
  if not exists (select 1 from public.vendor_price_lists where id = p_list_id and status = 'loading') then
    raise exception 'price list is not accepting rows';
  end if;
  insert into public.vendor_price_list_rows (
    list_id, row_no, brand, brand_key, sku, model, name, vendor_part, product_category, main_category,
    description, short_description, list_price, map_price, dealer, qty,
    unit_width, unit_height, unit_length, unit_weight, upc, image_url, date_added, date_discontinued)
  select p_list_id, x.row_no, nullif(trim(x.brand), ''), lower(regexp_replace(coalesce(x.brand, ''), '[^A-Za-z0-9]', '', 'g')),
         nullif(trim(x.sku), ''), nullif(trim(x.model), ''), nullif(trim(x.name), ''), nullif(trim(x.vendor_part), ''),
         nullif(trim(x.product_category), ''), nullif(trim(x.main_category), ''),
         nullif(trim(x.description), ''), nullif(trim(x.short_description), ''),
         x.list_price, x.map_price, x.dealer, x.qty,
         x.unit_width, x.unit_height, x.unit_length, x.unit_weight, nullif(trim(x.upc), ''), nullif(trim(x.image_url), ''),
         x.date_added, x.date_discontinued
    from jsonb_to_recordset(p_rows) as x(
      row_no integer, brand text, sku text, model text, name text, vendor_part text, product_category text,
      main_category text, description text, short_description text, list_price numeric, map_price numeric,
      dealer numeric, qty integer, unit_width numeric, unit_height numeric, unit_length numeric, unit_weight numeric,
      upc text, image_url text, date_added date, date_discontinued date)
  on conflict (list_id, row_no) do nothing;
  get diagnostics n = row_count;
  update public.vendor_price_lists set rows_loaded = rows_loaded + n where id = p_list_id;
  return n;
end $$;

-- Matching runs in three steps, each over a row range so no call is long:
--   pass 1 (every range): rows → products by vendor SKU
--   learn  (once):        brand → catalog manufacturer, from pass 1
--   pass 2 (every range): unmatched rows → brand + part number, else new / ambiguous / removed / skip
--   finish (once):        counts, status ready
create or replace function public.vendor_price_list_match(p_list_id uuid, p_pass integer, p_from integer, p_to integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  lst  public.vendor_price_lists%rowtype;
  conn public.vendor_connections%rowtype;
  n    integer := 0;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to upload price lists'; end if;
  select * into lst from public.vendor_price_lists where id = p_list_id;
  if not found then raise exception 'price list % not found', p_list_id; end if;
  select * into conn from public.vendor_connections where id = lst.connection_id;
  if lst.status = 'loading' then
    update public.vendor_price_lists set status = 'matching' where id = p_list_id;
  end if;

  if p_pass = 1 then
    delete from public.vendor_price_list_matches m
     where m.list_id = p_list_id and m.row_no between p_from and p_to and m.how <> 'manual';
    update public.vendor_price_list_rows
       set match = null, candidates = null
     where list_id = p_list_id and row_no between p_from and p_to
       and row_no not in (select row_no from public.vendor_price_list_matches where list_id = p_list_id and how = 'manual');

    insert into public.vendor_price_list_matches (list_id, row_no, product_id, how)
    select r.list_id, r.row_no, v.product_id, 'sku'
      from public.vendor_price_list_rows r
      join public.product_vendor_pricing v on v.vendor = conn.vendor_name and upper(v.vendor_sku) = upper(r.sku)
      join public.product_catalog p on p.id = v.product_id
      left join public.vendor_sku_map sm on sm.connection_id = conn.id and sm.product_id = v.product_id
     where r.list_id = p_list_id and r.row_no between p_from and p_to and r.sku is not null
       and not coalesce(p.discontinued, false)
       and sm.status is distinct from 'ignored'
    on conflict do nothing;
    get diagnostics n = row_count;

    update public.vendor_price_list_rows r
       set match = 'sku'
     where r.list_id = p_list_id and r.row_no between p_from and p_to
       and exists (select 1 from public.vendor_price_list_matches m where m.list_id = r.list_id and m.row_no = r.row_no);
    return n;
  end if;

  -- pass 2. Catalog manufacturers each brand is known by: the brand map, plus
  -- every manufacturer its SKU matches landed on (e.g. KRAMER and Kramer Electronics).
  create temp table if not exists _vpl_bm (brand_key text, manufacturer text) on commit drop;
  truncate _vpl_bm;
  insert into _vpl_bm
  select b.brand_key, b.manufacturer
    from public.vendor_brand_map b
   where b.connection_id = conn.id and b.manufacturer is not null
  union
  select r.brand_key, p.manufacturer
    from public.vendor_price_list_matches m
    join public.vendor_price_list_rows r on r.list_id = m.list_id and r.row_no = m.row_no
    join public.product_catalog p on p.id = m.product_id
   where m.list_id = p_list_id and m.how = 'sku';

  -- Rows not matched by SKU → catalog products of a known manufacturer with the same model / part number.
  create temp table if not exists _vpl_hits (row_no integer, product_id uuid, manufacturer text, model_number text, usable boolean) on commit drop;
  truncate _vpl_hits;
  with todo as (
    select r.* from public.vendor_price_list_rows r
     where r.list_id = p_list_id and r.row_no between p_from and p_to and r.match is null
  ),
  keys as (
    select t.row_no, t.brand_key, public.vendor_norm_pn(k) as key
      from todo t, unnest(array[t.model, t.vendor_part]) as k
     where public.vendor_norm_pn(k) <> ''
  ),
  hits as (
    select k.row_no, k.brand_key, p.id, p.manufacturer, p.model_number, p.discontinued
      from keys k join public.product_catalog p on public.vendor_norm_pn(p.model_number) = k.key
    union
    select k.row_no, k.brand_key, p.id, p.manufacturer, p.model_number, p.discontinued
      from keys k join public.product_catalog p on public.vendor_norm_pn(p.part_number) = k.key
  )
  insert into _vpl_hits
  select distinct h.row_no, h.id, h.manufacturer, h.model_number,
         -- usable = can be linked: not discontinued, no row from this vendor yet, not ignored
         not coalesce(h.discontinued, false)
         and not exists (select 1 from public.product_vendor_pricing v where v.product_id = h.id and v.vendor = conn.vendor_name)
         and not exists (select 1 from public.vendor_sku_map sm
                          where sm.connection_id = conn.id and sm.product_id = h.id and sm.status = 'ignored')
    from hits h
    join _vpl_bm bm on bm.brand_key = h.brand_key and bm.manufacturer = h.manufacturer;

  with counted as (
    select row_no, count(*) as cnt,
           jsonb_agg(jsonb_build_object('product_id', product_id, 'manufacturer', manufacturer, 'model_number', model_number)) as c,
           min(product_id::text)::uuid as only_id
      from _vpl_hits where usable group by row_no
  ),
  ins as (
    insert into public.vendor_price_list_matches (list_id, row_no, product_id, how)
    select p_list_id, row_no, only_id, 'part' from counted where cnt = 1
    on conflict do nothing
    returning row_no
  )
  update public.vendor_price_list_rows r
     set match = case when c.cnt = 1 then 'part' else 'ambiguous' end,
         candidates = case when c.cnt > 1 then c.c end
    from counted c
   where r.list_id = p_list_id and r.row_no = c.row_no;
  get diagnostics n = row_count;

  -- Whatever is left: removed earlier, already in the catalog but not linkable
  -- (discontinued, priced under another SKU, ignored), not usable, or new.
  update public.vendor_price_list_rows r
     set match = case
                   when exists (select 1 from public.vendor_catalog_actions a
                                  join _vpl_bm bm on bm.brand_key = r.brand_key and bm.manufacturer = a.manufacturer
                                 where a.action = 'remove' and a.undone_at is null
                                   and a.model_number = coalesce(r.model, r.vendor_part, r.sku)) then 'removed'
                   when exists (select 1 from _vpl_hits h where h.row_no = r.row_no) then 'skip'
                   when r.dealer is null or r.dealer <= 0 or r.date_discontinued is not null
                        or coalesce(r.model, r.vendor_part, r.sku) is null then 'skip'
                   else 'new'
                 end
   where r.list_id = p_list_id and r.row_no between p_from and p_to and r.match is null;
  return n;
end $$;

-- Brand → manufacturer suggestions from the SKU matches (learned rows only; a
-- manufacturer an admin picked is never changed). Every brand in the list gets a row.
create or replace function public.vendor_price_list_learn_brands(p_list_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  lst public.vendor_price_lists%rowtype;
  n   integer;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to upload price lists'; end if;
  select * into lst from public.vendor_price_lists where id = p_list_id;
  with brands as (
    select brand_key, min(brand) as brand
      from public.vendor_price_list_rows
     where list_id = p_list_id and brand_key <> ''
     group by brand_key
  ),
  top_mfr as (
    select distinct on (r.brand_key) r.brand_key, p.manufacturer
      from public.vendor_price_list_matches m
      join public.vendor_price_list_rows r on r.list_id = m.list_id and r.row_no = m.row_no
      join public.product_catalog p on p.id = m.product_id
     where m.list_id = p_list_id and m.how = 'sku'
     group by r.brand_key, p.manufacturer
     order by r.brand_key, count(*) desc, p.manufacturer
  )
  insert into public.vendor_brand_map (connection_id, brand_key, brand, manufacturer, source)
  select lst.connection_id, b.brand_key, b.brand, t.manufacturer, 'learned'
    from brands b left join top_mfr t on t.brand_key = b.brand_key
  on conflict (connection_id, brand_key) do update
     set brand        = excluded.brand,
         manufacturer = case when vendor_brand_map.source = 'learned'
                             then coalesce(excluded.manufacturer, vendor_brand_map.manufacturer)
                             else vendor_brand_map.manufacturer end,
         updated_at   = now();
  get diagnostics n = row_count;

  -- Brands still without a manufacturer (none of their SKUs priced yet): use the
  -- catalog manufacturer most of their unmatched items share a model number with,
  -- e.g. Telex Intercom → Bosch. Needs at least 5 items and 5% of the brand.
  with un as (
    select r.brand_key, public.vendor_norm_pn(coalesce(r.model, r.vendor_part)) as k
      from public.vendor_price_list_rows r
     where r.list_id = p_list_id and r.match is null and r.brand_key <> ''
       and public.vendor_norm_pn(coalesce(r.model, r.vendor_part)) <> ''
  ),
  tot as (select brand_key, count(distinct k) as n from un group by brand_key),
  hits as (
    select u.brand_key, p.manufacturer, count(distinct u.k) as h
      from un u join public.product_catalog p on public.vendor_norm_pn(p.model_number) = u.k
     group by u.brand_key, p.manufacturer
  ),
  best as (
    select distinct on (h.brand_key) h.brand_key, h.manufacturer, h.h, t.n
      from hits h join tot t on t.brand_key = h.brand_key
     order by h.brand_key, h.h desc, h.manufacturer
  )
  update public.vendor_brand_map b
     set manufacturer = best.manufacturer, updated_at = now()
    from best
   where b.connection_id = lst.connection_id and b.brand_key = best.brand_key
     and b.source = 'learned' and b.manufacturer is null
     and best.h >= 5 and best.h >= 0.05 * best.n;
  return n;
end $$;

create or replace function public.vendor_price_list_finish_match(p_list_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare res jsonb;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to upload price lists'; end if;
  update public.vendor_price_lists l
     set status         = 'ready',
         matched_at     = now(),
         sku_rows       = s.sku_rows,
         part_rows      = s.part_rows,
         new_rows       = s.new_rows,
         ambiguous_rows = s.ambiguous_rows
    from (select count(*) filter (where match = 'sku')       as sku_rows,
                 count(*) filter (where match = 'part')      as part_rows,
                 count(*) filter (where match = 'new')       as new_rows,
                 count(*) filter (where match = 'ambiguous') as ambiguous_rows
            from public.vendor_price_list_rows where list_id = p_list_id) s
   where l.id = p_list_id
  returning jsonb_build_object('sku', l.sku_rows, 'part', l.part_rows, 'new', l.new_rows, 'ambiguous', l.ambiguous_rows)
    into res;
  return res;
end $$;

-- ── 12. Adding products by brand ────────────────────────────────────────────
-- Sell price: cost × the manufacturer's median price/cost ratio in the catalog
-- (cost ÷ 0.70 for a manufacturer we don't carry yet), never below MAP.
create or replace function public.vendor_add_products_internal(
  p_list_id uuid, p_brand_key text, p_manufacturer text, p_row_nos integer[], p_user uuid
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  lst    public.vendor_price_lists%rowtype;
  conn   public.vendor_connections%rowtype;
  r      public.vendor_price_list_rows%rowtype;
  ratio  numeric;
  pid    uuid;
  v_model text;
  sell   numeric;
  batch  uuid := gen_random_uuid();
  pf     text;
  n_added int := 0; n_skipped int := 0;
begin
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into lst from public.vendor_price_lists where id = p_list_id;
  select * into conn from public.vendor_connections where id = lst.connection_id;
  pf := conn.vendor_name || ' ' || to_char(lst.price_date, 'MM/DD/YYYY');

  select percentile_cont(0.5) within group (order by unit_price / cost) into ratio
    from public.product_catalog
   where manufacturer = p_manufacturer and cost > 0 and unit_price > 0;
  ratio := coalesce(ratio, 1 / 0.70);

  for r in
    select * from public.vendor_price_list_rows
     where list_id = p_list_id and brand_key = p_brand_key and match = 'new'
       and (p_row_nos is null or row_no = any(p_row_nos))
     order by row_no
  loop
    v_model := coalesce(r.model, r.vendor_part, r.sku);
    pid := null;
    if exists (select 1 from public.product_catalog
                where manufacturer = p_manufacturer
                  and (model_number = v_model or public.vendor_norm_pn(model_number) = public.vendor_norm_pn(v_model))) then
      n_skipped := n_skipped + 1;
      continue;
    end if;
    sell := round(r.dealer * ratio, 2);
    if r.map_price > 0 and sell < r.map_price then sell := r.map_price; end if;

    insert into public.product_catalog (
      manufacturer, model_number, part_number, description, short_description, long_description,
      category, subcategory, list_price, map_price, cost, unit_price, preferred_vendor, priced_from, price_date,
      width_inches, height_inches, depth_inches, weight_lbs, catalog_status, vendor_count, pricing_updated_at)
    values (
      -- description and category are required in the catalog ('Unassigned' is its usual blank category).
      p_manufacturer, v_model, r.vendor_part, coalesce(r.short_description, r.name, r.description, ''),
      coalesce(r.short_description, r.name), r.description,
      coalesce(r.main_category, r.product_category, 'Unassigned'), r.product_category,
      nullif(r.list_price, 0), nullif(r.map_price, 0), r.dealer, sell,
      conn.vendor_name, pf, lst.price_date,
      r.unit_width, r.unit_height, r.unit_length, r.unit_weight, 'New', 1, now())
    returning id into pid;
    if pid is null then            -- blocked: removed from the catalog earlier
      n_skipped := n_skipped + 1;
      continue;
    end if;

    insert into public.product_vendor_pricing (
      product_id, vendor, vendor_type, vendor_part_number, vendor_sku, dealer_cost, msrp, map_price,
      price_date, priced_from, is_preferred, price_rank, vendor_description, source_category, source_file)
    values (
      pid, conn.vendor_name, 'Distributor', r.model, r.sku, r.dealer, nullif(r.list_price, 0), nullif(r.map_price, 0),
      lst.price_date, pf, true, 1, coalesce(r.short_description, r.name), r.main_category,
      'file:' || conn.key || '/' || lst.file_name);

    insert into public.vendor_sku_map (connection_id, product_id, vendor_sku, mfg_pn, vendor_description, match_method,
                                       status, last_price, last_msrp, last_qty, last_checked_at, matched_at)
    values (conn.id, pid, r.sku, r.model, coalesce(r.short_description, r.name), 'auto', 'matched',
            r.dealer, nullif(r.list_price, 0), r.qty, now(), now())
    on conflict (connection_id, product_id) do nothing;

    insert into public.vendor_price_list_matches (list_id, row_no, product_id, how)
    values (p_list_id, r.row_no, pid, 'sku') on conflict do nothing;
    update public.vendor_price_list_rows set match = 'sku' where id = r.id;

    insert into public.vendor_catalog_actions (batch_id, action, connection_id, list_id, product_id, manufacturer,
                                               model_number, brand, snapshot, done_by)
    values (batch, 'add', conn.id, p_list_id, pid, p_manufacturer, v_model, r.brand,
            jsonb_build_object('row_no', r.row_no), p_user);
    n_added := n_added + 1;
  end loop;

  update public.vendor_price_lists
     set new_rows = (select count(*) from public.vendor_price_list_rows where list_id = p_list_id and match = 'new')
   where id = p_list_id;
  return jsonb_build_object('added', n_added, 'skipped', n_skipped, 'batch_id', batch);
end $$;

-- Admin: add a brand's new products (all, or the chosen rows) and remember the
-- brand → manufacturer choice and the "keep this brand up to date" setting.
create or replace function public.vendor_add_brand_products(
  p_list_id uuid, p_brand_key text, p_manufacturer text, p_row_nos integer[] default null, p_keep_updated boolean default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  lst public.vendor_price_lists%rowtype;
  mfr text := nullif(trim(p_manufacturer), '');
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  if mfr is null then raise exception 'choose a manufacturer for this brand'; end if;
  select * into lst from public.vendor_price_lists where id = p_list_id;
  if not found then raise exception 'price list % not found', p_list_id; end if;
  insert into public.vendor_brand_map (connection_id, brand_key, brand, manufacturer, keep_updated, source, updated_by)
  select lst.connection_id, p_brand_key,
         coalesce((select min(brand) from public.vendor_price_list_rows where list_id = p_list_id and brand_key = p_brand_key), p_brand_key),
         mfr, coalesce(p_keep_updated, false), 'manual', auth.uid()
  on conflict (connection_id, brand_key) do update
     set manufacturer = excluded.manufacturer,
         keep_updated = coalesce(p_keep_updated, vendor_brand_map.keep_updated),
         source = 'manual', updated_by = auth.uid(), updated_at = now();
  return public.vendor_add_products_internal(p_list_id, p_brand_key, mfr, p_row_nos, auth.uid());
end $$;

-- Admin: set a brand's manufacturer / keep-up-to-date without adding anything.
create or replace function public.vendor_set_brand(
  p_connection_id uuid, p_brand_key text, p_brand text, p_manufacturer text, p_keep_updated boolean
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  insert into public.vendor_brand_map (connection_id, brand_key, brand, manufacturer, keep_updated, source, updated_by)
  values (p_connection_id, p_brand_key, coalesce(p_brand, p_brand_key), nullif(trim(p_manufacturer), ''),
          coalesce(p_keep_updated, false), 'manual', auth.uid())
  on conflict (connection_id, brand_key) do update
     set manufacturer = nullif(trim(p_manufacturer), ''),
         keep_updated = coalesce(p_keep_updated, vendor_brand_map.keep_updated),
         source = 'manual', updated_by = auth.uid(), updated_at = now();
end $$;

-- ── 13. Runs over a price list ──────────────────────────────────────────────
create or replace function public.vendor_price_list_start_run(p_list_id uuid, p_mode text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  lst public.vendor_price_lists%rowtype;
  rid uuid;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to run price lists'; end if;
  if p_mode not in ('dry_run', 'apply') then raise exception 'mode must be dry_run or apply'; end if;
  select * into lst from public.vendor_price_lists where id = p_list_id;
  if not found or lst.status <> 'ready' then raise exception 'price list is not ready'; end if;
  begin
    insert into public.vendor_sync_runs (connection_id, trigger, mode, environment, status, total_items, price_list_id,
                                         cursor_row, requested_by, started_at, heartbeat_at)
    values (lst.connection_id, 'upload', p_mode, 'production', 'running', lst.row_count, p_list_id,
            0, auth.uid(), now(), now())
    returning id into rid;
  exception when unique_violation then
    raise exception 'A run is already in progress for this connection';
  end;
  return rid;
end $$;

-- Process the next p_limit rows of a price-list run. Returns {done, processed, total}.
create or replace function public.vendor_price_list_step(p_run_id uuid, p_limit integer default 250)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  run    public.vendor_sync_runs%rowtype;
  conn   public.vendor_connections%rowtype;
  lst    public.vendor_price_lists%rowtype;
  rows_j jsonb;
  res    jsonb;
  last_r integer;
  n_rows integer;
  n_priced integer; n_disc integer; n_skip integer; n_amb integer;
  n_missing integer := 0;
  n_added   integer := 0;
  b      record;
  src    text;
begin
  if not public.vendor_can_upload() then raise exception 'not allowed to run price lists'; end if;
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into run from public.vendor_sync_runs where id = p_run_id for update;
  if not found or run.price_list_id is null then raise exception 'not a price-list run'; end if;
  if run.status <> 'running' then
    return jsonb_build_object('done', true, 'processed', run.processed, 'total', run.total_items, 'status', run.status);
  end if;
  select * into conn from public.vendor_connections where id = run.connection_id;
  select * into lst from public.vendor_price_lists where id = run.price_list_id;
  src := 'file:' || conn.key || '/' || lst.file_name;

  -- Next slice of rows.
  create temp table if not exists _vpl_slice (row_no integer primary key, match text, dealer numeric, date_discontinued date) on commit drop;
  truncate _vpl_slice;
  insert into _vpl_slice
  select row_no, match, dealer, date_discontinued
    from public.vendor_price_list_rows
   where list_id = lst.id and row_no > coalesce(run.cursor_row, 0)
   order by row_no
   limit p_limit;
  select count(*), max(row_no) into n_rows, last_r from _vpl_slice;

  if n_rows > 0 then
    select jsonb_agg(jsonb_build_object(
             'product_id', m.product_id, 'vendor_sku', r.sku, 'vendor_part_number', r.model,
             'dealer_cost', r.dealer, 'promo_cost', null, 'msrp', r.list_price, 'map_price', r.map_price,
             'price_date', lst.price_date, 'source_file', src, 'link', m.how <> 'sku'))
      into rows_j
      from _vpl_slice s
      join public.vendor_price_list_rows r on r.list_id = lst.id and r.row_no = s.row_no
      join public.vendor_price_list_matches m on m.list_id = lst.id and m.row_no = s.row_no
     where s.match in ('sku', 'part') and r.dealer > 0;

    res := public.vendor_apply_prices(run.id, coalesce(rows_j, '[]'::jsonb));

    -- SKU map: one row per matched product (flags discontinued items; clears "missing").
    insert into public.vendor_sku_map (connection_id, product_id, vendor_sku, mfg_pn, vendor_description, match_method,
                                       status, last_price, last_msrp, last_qty, last_checked_at, matched_at)
    select conn.id, m.product_id, r.sku, r.model, coalesce(r.short_description, r.name),
           case when m.how = 'manual' then 'manual' else 'auto' end,
           case when r.date_discontinued is not null then 'discontinued' else 'matched' end,
           r.dealer, nullif(r.list_price, 0), r.qty, now(), now()
      from _vpl_slice s
      join public.vendor_price_list_rows r on r.list_id = lst.id and r.row_no = s.row_no
      join public.vendor_price_list_matches m on m.list_id = lst.id and m.row_no = s.row_no
     where s.match in ('sku', 'part')
       and (run.mode = 'apply' or m.how = 'sku')     -- a dry run doesn't link new products
    on conflict (connection_id, product_id) do update
       set vendor_sku = excluded.vendor_sku, mfg_pn = excluded.mfg_pn, vendor_description = excluded.vendor_description,
           status = case when vendor_sku_map.status = 'ignored' then 'ignored' else excluded.status end,
           last_price = excluded.last_price, last_msrp = excluded.last_msrp, last_qty = excluded.last_qty,
           last_checked_at = excluded.last_checked_at, updated_at = now();

    select count(*) filter (where s.match in ('sku', 'part') and s.dealer > 0),
           count(*) filter (where s.match in ('sku', 'part') and s.date_discontinued is not null),
           count(*) filter (where s.match in ('skip', 'removed')),
           count(*) filter (where s.match = 'ambiguous')
      into n_priced, n_disc, n_skip, n_amb
      from _vpl_slice s;

    update public.vendor_sync_runs
       set processed  = processed + n_rows,
           cursor_row = last_r,
           priced     = priced + n_priced,
           changed    = changed + coalesce((res->>'changed')::int, 0),
           unchanged  = unchanged + coalesce((res->>'unchanged')::int, 0),
           held       = held + coalesce((res->>'held')::int, 0),
           matched    = matched + coalesce((res->>'linked')::int, 0),
           inactive   = inactive + n_disc,
           skipped    = skipped + n_skip,
           ambiguous  = ambiguous + n_amb,
           heartbeat_at = now()
     where id = run.id
    returning * into run;
    return jsonb_build_object('done', false, 'processed', run.processed, 'total', run.total_items);
  end if;

  -- Finished: flag products this vendor prices that aren't in the list.
  with gone as (
    select v.product_id, v.vendor_sku
      from public.product_vendor_pricing v
      join public.product_catalog p on p.id = v.product_id
      left join public.vendor_sku_map sm on sm.connection_id = conn.id and sm.product_id = v.product_id
     where v.vendor = conn.vendor_name
       and not coalesce(p.discontinued, false)
       and sm.status is distinct from 'ignored'
       and not exists (select 1 from public.vendor_price_list_matches m where m.list_id = lst.id and m.product_id = v.product_id)
  ),
  flagged as (
    insert into public.vendor_sku_map (connection_id, product_id, vendor_sku, match_method, status, last_checked_at)
    select conn.id, g.product_id, g.vendor_sku, 'auto', 'missing', now() from gone g
    on conflict (connection_id, product_id) do update
       set status = 'missing', last_checked_at = now(), updated_at = now()
    returning 1
  )
  select count(*) into n_missing from flagged;

  -- Brands kept up to date get their new products (apply runs only).
  if run.mode = 'apply' then
    for b in select brand_key, manufacturer from public.vendor_brand_map
              where connection_id = conn.id and keep_updated and manufacturer is not null loop
      n_added := n_added + coalesce((public.vendor_add_products_internal(lst.id, b.brand_key, b.manufacturer, null, run.requested_by)->>'added')::int, 0);
    end loop;
  end if;

  update public.vendor_sync_runs
     set status = 'completed', finished_at = now(), heartbeat_at = null, not_found = n_missing, added = n_added
   where id = run.id;
  update public.vendor_connections
     set last_run_id = run.id, last_run_at = now(), last_status = 'completed'
   where id = conn.id;
  return jsonb_build_object('done', true, 'processed', run.processed, 'total', run.total_items, 'missing', n_missing, 'added', n_added);
end $$;

create or replace function public.vendor_price_list_cancel(p_run_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.vendor_can_upload() then raise exception 'not allowed'; end if;
  update public.vendor_sync_runs
     set status = 'canceled', finished_at = now(), heartbeat_at = null
   where id = p_run_id and price_list_id is not null and status in ('queued', 'running');
end $$;

-- Admin: link an ambiguous row to the right product now (creates the vendor row).
create or replace function public.vendor_price_list_link(p_list_id uuid, p_row_no integer, p_product_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  lst  public.vendor_price_lists%rowtype;
  conn public.vendor_connections%rowtype;
  r    public.vendor_price_list_rows%rowtype;
  p    public.product_catalog%rowtype;
  pf   text;
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into lst from public.vendor_price_lists where id = p_list_id;
  select * into conn from public.vendor_connections where id = lst.connection_id;
  select * into r from public.vendor_price_list_rows where list_id = p_list_id and row_no = p_row_no;
  select * into p from public.product_catalog where id = p_product_id;
  if r.id is null or p.id is null then raise exception 'row or product not found'; end if;
  pf := conn.vendor_name || ' ' || to_char(lst.price_date, 'MM/DD/YYYY');

  insert into public.product_vendor_pricing (product_id, vendor, vendor_type, vendor_part_number, vendor_sku, dealer_cost,
                                             msrp, map_price, price_date, priced_from, vendor_description, source_file)
  values (p.id, conn.vendor_name, 'Distributor', r.model, r.sku, r.dealer, nullif(r.list_price, 0), nullif(r.map_price, 0),
          lst.price_date, pf, coalesce(r.short_description, r.name), 'file:' || conn.key || '/' || lst.file_name)
  on conflict (product_id, vendor) do update
     set vendor_sku = excluded.vendor_sku, dealer_cost = excluded.dealer_cost, msrp = excluded.msrp,
         map_price = excluded.map_price, price_date = excluded.price_date, priced_from = excluded.priced_from,
         source_file = excluded.source_file, updated_at = now();
  perform public.vendor_refresh_product(p.id, conn.recompute_sell_price);
  perform public.vendor_fill_sell_price(p.id, nullif(r.map_price, 0));

  insert into public.vendor_sku_map (connection_id, product_id, vendor_sku, mfg_pn, vendor_description, match_method,
                                     status, last_price, last_msrp, last_qty, last_checked_at, matched_at)
  values (conn.id, p.id, r.sku, r.model, coalesce(r.short_description, r.name), 'manual', 'matched',
          r.dealer, nullif(r.list_price, 0), r.qty, now(), now())
  on conflict (connection_id, product_id) do update
     set vendor_sku = excluded.vendor_sku, match_method = 'manual', status = 'matched', last_price = excluded.last_price,
         last_checked_at = now(), updated_at = now();

  insert into public.vendor_price_list_matches (list_id, row_no, product_id, how)
  values (p_list_id, p_row_no, p.id, 'manual') on conflict do nothing;
  update public.vendor_price_list_rows set match = 'part', candidates = null where id = r.id;

  insert into public.vendor_catalog_actions (batch_id, action, connection_id, list_id, product_id, manufacturer, model_number, brand, snapshot)
  values (gen_random_uuid(), 'link', conn.id, p_list_id, p.id, p.manufacturer, p.model_number, r.brand,
          jsonb_build_object('row_no', p_row_no));
end $$;

-- ── 14. Catalog actions on flagged products ─────────────────────────────────
-- Restore rows from a snapshot, skipping generated columns.
create or replace function public.vendor_restore_rows(p_table text, p_rows jsonb)
returns void
language plpgsql
set search_path = public
as $$
declare cols text;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then return; end if;
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = p_table and is_generated = 'NEVER';
  execute format('insert into public.%I (%s) select %s from jsonb_populate_recordset(null::public.%I, $1) on conflict do nothing',
                 p_table, cols, cols, p_table) using p_rows;
end $$;

-- p_action: discontinue | remove | remove_vendor_price. Returns {done, batch_id}.
create or replace function public.vendor_catalog_act(p_action text, p_product_ids uuid[], p_connection_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  conn  public.vendor_connections%rowtype;
  p     public.product_catalog%rowtype;
  v     public.product_vendor_pricing%rowtype;
  batch uuid := gen_random_uuid();
  n     integer := 0;
  snap  jsonb;
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  if p_action not in ('discontinue', 'remove', 'remove_vendor_price') then raise exception 'unknown action %', p_action; end if;
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into conn from public.vendor_connections where id = p_connection_id;

  for p in select * from public.product_catalog where id = any(p_product_ids) loop
    if p_action = 'discontinue' then
      continue when p.discontinued and p.discontinued_at is not null;
      update public.product_catalog
         set discontinued = true, discontinued_at = now(), discontinued_by = auth.uid()
       where id = p.id;
      snap := jsonb_build_object('discontinued', p.discontinued);

    elsif p_action = 'remove' then
      snap := jsonb_build_object(
        'product',        to_jsonb(p),
        'vendor_pricing', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.product_vendor_pricing x where x.product_id = p.id),
        'sku_map',        (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.vendor_sku_map x where x.product_id = p.id),
        'changes',        (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.vendor_price_changes x where x.product_id = p.id));
      delete from public.product_catalog where id = p.id;

    else   -- remove_vendor_price
      select * into v from public.product_vendor_pricing where product_id = p.id and vendor = conn.vendor_name;
      continue when not found;
      snap := jsonb_build_object(
        'vendor_pricing', jsonb_build_array(to_jsonb(v)),
        'sku_map', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.vendor_sku_map x
                     where x.product_id = p.id and x.connection_id = conn.id));
      delete from public.product_vendor_pricing where id = v.id;
      insert into public.vendor_sku_map (connection_id, product_id, status, match_method, last_checked_at)
      values (conn.id, p.id, 'ignored', 'manual', now())
      on conflict (connection_id, product_id) do update set status = 'ignored', updated_at = now();
      perform public.vendor_refresh_product(p.id, coalesce(conn.recompute_sell_price, true));
    end if;

    insert into public.vendor_catalog_actions (batch_id, action, connection_id, product_id, manufacturer, model_number, snapshot)
    values (batch, p_action, p_connection_id, p.id, p.manufacturer, p.model_number, snap);
    n := n + 1;
  end loop;
  return jsonb_build_object('done', n, 'batch_id', batch);
end $$;

-- Undo logged actions (any kind). Returns {undone, failed}.
create or replace function public.vendor_catalog_undo(p_action_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a        public.vendor_catalog_actions%rowtype;
  vname    text;
  n_ok     integer := 0;
  n_failed integer := 0;
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  perform set_config('app.vendor_pricing_write', 'on', true);
  perform set_config('app.catalog_restore', 'on', true);

  for a in select * from public.vendor_catalog_actions where id = any(p_action_ids) and undone_at is null for update loop
    begin
      select vendor_name into vname from public.vendor_connections where id = a.connection_id;
      if a.action = 'discontinue' then
        update public.product_catalog
           set discontinued = coalesce((a.snapshot->>'discontinued')::boolean, false),
               discontinued_at = null, discontinued_by = null
         where id = a.product_id;

      elsif a.action = 'remove' then
        if exists (select 1 from public.product_catalog where id = a.product_id
                      or (manufacturer = a.manufacturer and model_number = a.model_number)) then
          raise exception 'already back in the catalog';
        end if;
        -- Mark undone first so the removal marker no longer blocks the insert.
        update public.vendor_catalog_actions set undone_at = now(), undone_by = auth.uid() where id = a.id;
        perform public.vendor_restore_rows('product_catalog', jsonb_build_array(a.snapshot->'product'));
        perform public.vendor_restore_rows('product_vendor_pricing', a.snapshot->'vendor_pricing');
        perform public.vendor_restore_rows('vendor_sku_map', a.snapshot->'sku_map');
        perform public.vendor_restore_rows('vendor_price_changes', a.snapshot->'changes');

      elsif a.action = 'remove_vendor_price' then
        delete from public.vendor_sku_map where connection_id = a.connection_id and product_id = a.product_id;
        perform public.vendor_restore_rows('product_vendor_pricing', a.snapshot->'vendor_pricing');
        perform public.vendor_restore_rows('vendor_sku_map', a.snapshot->'sku_map');
        perform public.vendor_refresh_product(a.product_id, true);

      elsif a.action = 'add' then
        delete from public.product_catalog where id = a.product_id;
        update public.vendor_price_list_rows set match = 'new'
         where list_id = a.list_id and row_no = (a.snapshot->>'row_no')::int and match = 'sku';
        update public.vendor_price_lists
           set new_rows = (select count(*) from public.vendor_price_list_rows where list_id = a.list_id and match = 'new')
         where id = a.list_id;

      elsif a.action = 'link' then
        delete from public.product_vendor_pricing where product_id = a.product_id and vendor = vname;
        delete from public.vendor_price_list_matches
         where list_id = a.list_id and row_no = (a.snapshot->>'row_no')::int and product_id = a.product_id;
        update public.vendor_price_list_rows set match = 'ambiguous'
         where list_id = a.list_id and row_no = (a.snapshot->>'row_no')::int;
        perform public.vendor_refresh_product(a.product_id, true);
      end if;

      update public.vendor_catalog_actions set undone_at = now(), undone_by = auth.uid()
       where id = a.id and undone_at is null;
      n_ok := n_ok + 1;
    exception when others then
      n_failed := n_failed + 1;
    end;
  end loop;
  return jsonb_build_object('undone', n_ok, 'failed', n_failed);
end $$;

-- ── 14b. Reads for the brand queue ─────────────────────────────────────────
-- One row per brand in a price list: what's already priced, what's new, and the
-- brand's catalog manufacturer / keep-up-to-date setting.
create or replace function public.vendor_price_list_brands(p_list_id uuid)
returns table (
  brand_key      text,
  brand          text,
  total          integer,
  in_catalog     integer,
  new_count      integer,
  ambiguous      integer,
  skipped        integer,
  manufacturer   text,
  keep_updated   boolean,
  source         text,
  categories     jsonb
)
language sql stable
security definer
set search_path = public
as $$
  with lst as (select * from public.vendor_price_lists where id = p_list_id and public.vendor_can_upload()),
  agg as (
    select r.brand_key, min(r.brand) as brand, count(*)::int as total,
           count(*) filter (where r.match in ('sku', 'part'))::int as in_catalog,
           count(*) filter (where r.match = 'new')::int as new_count,
           count(*) filter (where r.match = 'ambiguous')::int as ambiguous,
           count(*) filter (where r.match in ('skip', 'removed'))::int as skipped
      from public.vendor_price_list_rows r, lst
     where r.list_id = lst.id and r.brand_key <> ''
     group by r.brand_key
  ),
  cats as (
    select r.brand_key, jsonb_object_agg(coalesce(r.main_category, 'Uncategorized'), r.n) as categories
      from (select brand_key, main_category, count(*)::int as n
              from public.vendor_price_list_rows, lst
             where list_id = lst.id and match = 'new'
             group by brand_key, main_category) r
     group by r.brand_key
  )
  select a.brand_key, a.brand, a.total, a.in_catalog, a.new_count, a.ambiguous, a.skipped,
         b.manufacturer, coalesce(b.keep_updated, false), b.source, coalesce(c.categories, '{}'::jsonb)
    from agg a
    cross join lst
    left join public.vendor_brand_map b on b.connection_id = lst.connection_id and b.brand_key = a.brand_key
    left join cats c on c.brand_key = a.brand_key
   order by a.new_count desc, a.brand;
$$;

create or replace function public.vendor_catalog_manufacturers()
returns table (manufacturer text, products integer)
language sql stable
set search_path = public
as $$
  select manufacturer, count(*)::int from public.product_catalog group by manufacturer order by manufacturer;
$$;

-- ── 15. Housekeeping: staged rows of old price lists ────────────────────────
create or replace function public.vendor_prune_history()
returns integer
language plpgsql
set search_path = public
as $$
declare n integer;
begin
  delete from public.vendor_price_changes
   where created_at < now() - interval '180 days' and state <> 'held';
  get diagnostics n = row_count;
  -- Keep the newest list per connection; older lists lose their rows after 120 days.
  delete from public.vendor_price_list_rows r
   using public.vendor_price_lists l
   where r.list_id = l.id and l.created_at < now() - interval '120 days'
     and l.id <> (select l2.id from public.vendor_price_lists l2 where l2.connection_id = l.connection_id
                   order by l2.created_at desc limit 1);
  return n;
end $$;

-- ── 16. Function privileges ─────────────────────────────────────────────────
revoke all on function public.vendor_add_products_internal(uuid, text, text, integer[], uuid) from public, anon, authenticated;
revoke all on function public.vendor_restore_rows(text, jsonb)                                from public, anon, authenticated;
revoke all on function public.vendor_fill_sell_price(uuid, numeric)                           from public, anon, authenticated;
revoke all on function public.vendor_write_change(uuid)                                       from public, anon, authenticated;
revoke all on function public.vendor_apply_prices(uuid, jsonb)                                from public, anon, authenticated;
revoke all on function public.vendor_next_work(uuid, integer)                                 from public, anon, authenticated;
revoke all on function public.vendor_count_work(uuid)                                         from public, anon, authenticated;
revoke all on function public.vendor_prune_history()                                          from public, anon, authenticated;
grant execute on function public.vendor_write_change(uuid)        to service_role;
grant execute on function public.vendor_apply_prices(uuid, jsonb) to service_role;
grant execute on function public.vendor_next_work(uuid, integer)  to service_role;
grant execute on function public.vendor_count_work(uuid)          to service_role;

do $$
declare f text;
begin
  foreach f in array array[
    'vendor_can_upload()',
    'vendor_price_list_create(uuid, text, text, date, integer)',
    'vendor_price_list_add_rows(uuid, jsonb)',
    'vendor_price_list_match(uuid, integer, integer, integer)',
    'vendor_price_list_learn_brands(uuid)',
    'vendor_price_list_finish_match(uuid)',
    'vendor_price_list_start_run(uuid, text)',
    'vendor_price_list_step(uuid, integer)',
    'vendor_price_list_cancel(uuid)',
    'vendor_price_list_link(uuid, integer, uuid)',
    'vendor_add_brand_products(uuid, text, text, integer[], boolean)',
    'vendor_set_brand(uuid, text, text, text, boolean)',
    'vendor_catalog_act(text, uuid[], uuid)',
    'vendor_catalog_undo(uuid[])',
    'vendor_price_list_brands(uuid)',
    'vendor_catalog_manufacturers()'
  ] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- RLS policies call vendor_can_upload(); signed-out requests get false, not an error.
grant execute on function public.vendor_can_upload() to anon;

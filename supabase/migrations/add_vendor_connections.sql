-- ============================================================================
-- Vendor Connections — live distributor pricing for the product catalog
--
-- Plan: Product Spec/vendor-connections-plan.md
--
-- A connector (edge function `vendor-price-sync`) pulls prices from a partner
-- API (first: TD SYNNEX GetPriceAvailability) for every catalog product that
-- has a price from that vendor in product_vendor_pricing, and writes them back:
--   1. the vendor's row in product_vendor_pricing,
--   2. the product's vendor ranking (preferred = lowest dealer cost),
--   3. the product_catalog summary (cost, priced_from, preferred vendor, sell
--      price at the product's own price/cost ratio, alternate vendor string),
--   4. a change log row per real change (vendor_price_changes).
-- Changes larger than the connection's threshold are held for admin approval.
--
-- Scheduling: pg_cron calls the edge function through pg_net every 5 minutes,
-- but only when a connection is due or a run is active. The function URL and
-- the shared cron secret live in Vault (`vendor_sync_function_url`,
-- `vendor_sync_cron_secret`), set by scripts/set-vendor-sync-secrets.ps1.
--
-- Admin-only: RLS limits every table to admins. The edge function uses the
-- service role.
--
-- Run in the Supabase SQL Editor (or `npx supabase db query --linked -f`).
-- Safe to re-run.
-- ============================================================================

create extension if not exists pg_net;

-- ── 1. Connections ──────────────────────────────────────────────────────────
create table if not exists public.vendor_connections (
  id                    uuid primary key default gen_random_uuid(),
  key                   text not null unique check (key ~ '^[a-z0-9_]+$'),  -- connector module key
  display_name          text not null,
  vendor_name           text not null,           -- product_vendor_pricing.vendor this connector maintains
  environment           text not null default 'sandbox' check (environment in ('sandbox', 'production')),
  enabled               boolean not null default false,  -- scheduled runs on/off (manual runs always allowed)
  frequency             text not null default 'daily'
                        check (frequency in ('manual', 'every_6h', 'every_12h', 'daily', 'weekly', 'monthly')),
  run_time              time not null default '02:00',   -- America/New_York
  run_weekday           smallint not null default 1 check (run_weekday between 0 and 6),   -- weekly; 0 = Sunday
  run_monthday          smallint not null default 1 check (run_monthday between 1 and 28), -- monthly
  apply_mode            text not null default 'dry_run' check (apply_mode in ('auto', 'dry_run')),
  change_threshold_pct  numeric not null default 40 check (change_threshold_pct > 0),
  price_type            text not null default 'REGULAR',
  capture_promo         boolean not null default true,
  recompute_sell_price  boolean not null default true,
  remap_days            integer not null default 30 check (remap_days >= 1),  -- retry not-found products after N days
  next_run_at           timestamptz,
  last_run_id           uuid,
  last_run_at           timestamptz,
  last_status           text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- ── 2. Catalog product ↔ vendor SKU ─────────────────────────────────────────
create table if not exists public.vendor_sku_map (
  id                  uuid primary key default gen_random_uuid(),
  connection_id       uuid not null references public.vendor_connections(id) on delete cascade,
  product_id          uuid not null references public.product_catalog(id) on delete cascade,
  vendor_sku          text,                -- e.g. TD SYNNEX SKU
  mfg_pn              text,
  mfg_code            text,
  vendor_description  text,
  match_method        text check (match_method in ('auto', 'manual')),
  status              text not null check (status in
                        ('matched', 'ambiguous', 'not_found', 'not_authorized', 'inactive', 'discontinued', 'ignored')),
  candidates          jsonb,               -- ambiguous: [{sku, mfgPN, mfgCode, description, status, price}]
  last_price          numeric,
  last_promo          numeric,
  last_msrp           numeric,
  last_qty            integer,
  last_checked_at     timestamptz,
  matched_at          timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (connection_id, product_id)
);
create index if not exists idx_vsm_status on public.vendor_sku_map (connection_id, status);

-- ── 3. Vendor manufacturer code → catalog manufacturer (learned) ─────────────
create table if not exists public.vendor_mfg_codes (
  connection_id     uuid not null references public.vendor_connections(id) on delete cascade,
  mfg_code          text not null,
  manufacturer_key  text not null,     -- lower-case alphanumerics of product_catalog.manufacturer
  manufacturer      text not null,     -- as written in the catalog (display)
  source            text not null default 'learned' check (source in ('learned', 'manual')),
  hits              integer not null default 1,
  created_at        timestamptz not null default now(),
  primary key (connection_id, mfg_code, manufacturer_key)
);

-- ── 4. Runs ─────────────────────────────────────────────────────────────────
create table if not exists public.vendor_sync_runs (
  id              uuid primary key default gen_random_uuid(),
  connection_id   uuid not null references public.vendor_connections(id) on delete cascade,
  trigger         text not null check (trigger in ('scheduled', 'manual')),
  mode            text not null check (mode in ('apply', 'dry_run')),
  environment     text not null check (environment in ('sandbox', 'production')),
  status          text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed', 'canceled')),
  item_limit      integer,             -- sandbox sample size; null = whole catalog
  total_items     integer,
  processed       integer not null default 0,
  cursor          uuid,                -- last product_id processed (keyset)
  matched         integer not null default 0,   -- new SKU matches this run
  priced          integer not null default 0,
  changed         integer not null default 0,
  unchanged       integer not null default 0,
  held            integer not null default 0,
  not_found       integer not null default 0,
  ambiguous       integer not null default 0,
  not_authorized  integer not null default 0,
  inactive        integer not null default 0,
  skipped         integer not null default 0,
  errors          integer not null default 0,
  api_calls       integer not null default 0,
  error           text,
  requested_by    uuid references auth.users(id) on delete set null,
  heartbeat_at    timestamptz,         -- lease: a tick holds the run while this is fresh
  created_at      timestamptz not null default now(),
  started_at      timestamptz,
  finished_at     timestamptz
);
create index if not exists idx_vsr_conn_created on public.vendor_sync_runs (connection_id, created_at desc);
-- At most one active run per connection.
create unique index if not exists uq_vsr_one_active on public.vendor_sync_runs (connection_id)
  where status in ('queued', 'running');

-- ── 5. Price change log ─────────────────────────────────────────────────────
create table if not exists public.vendor_price_changes (
  id                    uuid primary key default gen_random_uuid(),
  run_id                uuid not null references public.vendor_sync_runs(id) on delete cascade,
  connection_id         uuid not null references public.vendor_connections(id) on delete cascade,
  product_id            uuid not null references public.product_catalog(id) on delete cascade,
  vendor_sku            text,
  old_dealer_cost       numeric,
  new_dealer_cost       numeric,
  old_promo_cost        numeric,
  new_promo_cost        numeric,
  old_msrp              numeric,
  new_msrp              numeric,
  pct_change            numeric,       -- dealer cost, %
  old_preferred_vendor  text,
  new_preferred_vendor  text,
  preferred_changed     boolean,
  old_catalog_cost      numeric,
  new_catalog_cost      numeric,
  old_unit_price        numeric,
  new_unit_price        numeric,
  state                 text not null check (state in ('applied', 'held', 'approved', 'rejected', 'superseded', 'dry_run')),
  decided_by            uuid references auth.users(id) on delete set null,
  decided_at            timestamptz,
  created_at            timestamptz not null default now()
);
create index if not exists idx_vpc_run     on public.vendor_price_changes (run_id);
create index if not exists idx_vpc_state   on public.vendor_price_changes (connection_id, state);
create index if not exists idx_vpc_product on public.vendor_price_changes (product_id);

-- ── 6. RLS — admins only ────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['vendor_connections', 'vendor_sku_map', 'vendor_mfg_codes', 'vendor_sync_runs', 'vendor_price_changes'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_admin', t);
    execute format('create policy %I on public.%I for all using (public.is_admin()) with check (public.is_admin())', t || '_admin', t);
  end loop;
end $$;

-- ── 7. Schedule math ────────────────────────────────────────────────────────
-- Next run strictly after p_after, in America/New_York wall-clock time.
create or replace function public.vendor_next_run(
  p_frequency text, p_run_time time, p_weekday smallint, p_monthday smallint, p_after timestamptz default now()
) returns timestamptz
language plpgsql stable
set search_path = public
as $$
declare
  local_now timestamp := p_after at time zone 'America/New_York';
  cand      timestamp;
  step      interval;
begin
  if p_frequency = 'manual' then
    return null;
  elsif p_frequency in ('every_6h', 'every_12h') then
    step := case when p_frequency = 'every_6h' then interval '6 hours' else interval '12 hours' end;
    cand := (local_now::date + p_run_time) - interval '1 day';
    while cand <= local_now loop cand := cand + step; end loop;
  elsif p_frequency = 'daily' then
    cand := local_now::date + p_run_time;
    if cand <= local_now then cand := cand + interval '1 day'; end if;
  elsif p_frequency = 'weekly' then
    cand := local_now::date + ((p_weekday - extract(dow from local_now)::int + 7) % 7) + p_run_time;
    if cand <= local_now then cand := cand + interval '7 days'; end if;
  elsif p_frequency = 'monthly' then
    cand := date_trunc('month', local_now)::date + (p_monthday - 1) + p_run_time;
    if cand <= local_now then
      cand := (date_trunc('month', local_now) + interval '1 month')::date + (p_monthday - 1) + p_run_time;
    end if;
  else
    return null;
  end if;
  return cand at time zone 'America/New_York';
end $$;

-- Keep next_run_at in step with the schedule settings.
create or replace function public.vendor_connections_before_write()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT'
     or new.enabled      is distinct from old.enabled
     or new.frequency    is distinct from old.frequency
     or new.run_time     is distinct from old.run_time
     or new.run_weekday  is distinct from old.run_weekday
     or new.run_monthday is distinct from old.run_monthday then
    new.next_run_at := case when new.enabled
      then public.vendor_next_run(new.frequency, new.run_time, new.run_weekday, new.run_monthday, now())
      end;
  end if;
  return new;
end $$;

drop trigger if exists trg_vendor_connections_before_write on public.vendor_connections;
create trigger trg_vendor_connections_before_write
  before insert or update on public.vendor_connections
  for each row execute function public.vendor_connections_before_write();

-- Advance the schedule after a scheduled run has been created.
create or replace function public.vendor_schedule_next(p_connection_id uuid)
returns timestamptz
language sql
set search_path = public
as $$
  update public.vendor_connections
     set next_run_at = case when enabled
           then public.vendor_next_run(frequency, run_time, run_weekday, run_monthday, now()) end
   where id = p_connection_id
  returning next_run_at;
$$;

-- ── 8. Work list for a run (keyset on product_id) ───────────────────────────
-- Every catalog product with a row from the connection's vendor, after the
-- cursor. Products marked `ignored` are left out; products that were not
-- found / not authorized recently are returned with skip = true (counted,
-- not looked up) until remap_days have passed.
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
  order by p.id
  limit p_limit;   -- the caller trims this to a sandbox run's item_limit
$$;

create or replace function public.vendor_count_work(p_connection_id uuid)
returns integer
language sql stable
set search_path = public
as $$
  select count(*)::int
  from public.vendor_connections vc
  join public.product_vendor_pricing v on v.vendor = vc.vendor_name
  left join public.vendor_sku_map m on m.connection_id = vc.id and m.product_id = v.product_id
  where vc.id = p_connection_id and m.status is distinct from 'ignored';
$$;

-- ── 9. Re-rank a product's vendors and refresh its catalog summary ──────────
-- Preferred = lowest dealer cost (ties: lower effective cost, then the previous
-- rank). The catalog row takes the preferred vendor's cost / MSRP / priced-from;
-- the sell price moves with cost at the product's existing price/cost ratio.
create or replace function public.vendor_refresh_product(p_product_id uuid, p_recompute_sell boolean default true)
returns void
language plpgsql
set search_path = public
as $$
declare
  old_cost  numeric;
  old_unit  numeric;
  best      public.product_vendor_pricing%rowtype;
  alt_price text;
  alt_names text;
  n_vendors integer;
begin
  perform set_config('app.vendor_pricing_write', 'on', true);
  select cost, unit_price into old_cost, old_unit from public.product_catalog where id = p_product_id;

  with ranked as (
    select id,
           row_number() over (order by dealer_cost asc nulls last, effective_cost asc nulls last,
                                       price_rank asc nulls last, vendor) as rn,
           min(dealer_cost) over () as best_cost
    from public.product_vendor_pricing
    where product_id = p_product_id
  )
  update public.product_vendor_pricing p
     set price_rank             = r.rn,
         is_preferred           = (r.rn = 1),
         delta_vs_preferred     = round(p.dealer_cost - r.best_cost, 2),
         delta_vs_preferred_pct = case when r.best_cost > 0
                                    then round((p.dealer_cost - r.best_cost) / r.best_cost * 100, 1) end,
         updated_at             = now()
    from ranked r
   where p.id = r.id;

  select * into best from public.product_vendor_pricing
   where product_id = p_product_id and is_preferred limit 1;
  if not found then return; end if;

  select string_agg(vendor || ' ' || to_char(dealer_cost, 'FM$999,999,990.00')
                      || coalesce(' (' || to_char(price_date, 'MM/DD/YYYY') || ')', ''),
                    '; ' order by price_rank),
         string_agg(vendor, '; ' order by price_rank)
    into alt_price, alt_names
    from public.product_vendor_pricing
   where product_id = p_product_id and not is_preferred and dealer_cost is not null;

  select count(*) into n_vendors from public.product_vendor_pricing where product_id = p_product_id;

  update public.product_catalog
     set cost                     = best.dealer_cost,
         list_price               = coalesce(best.msrp, list_price),
         preferred_vendor         = best.vendor,
         priced_from              = best.priced_from,
         price_date               = best.price_date,
         unit_price               = case
                                      when p_recompute_sell and old_cost > 0 and old_unit > 0
                                           and best.dealer_cost is distinct from old_cost
                                        then round(old_unit * best.dealer_cost / old_cost, 4)
                                      else unit_price
                                    end,
         alternate_vendor_pricing = alt_price,
         alternate_vendors        = alt_names,
         vendor_count             = n_vendors,
         pricing_updated_at       = now()
   where id = p_product_id;
end $$;

-- ── 10. Write one logged change into the catalog ────────────────────────────
-- Fills in the change row's new_* catalog columns. Leaves `state` to the caller.
create or replace function public.vendor_write_change(p_change_id uuid)
returns void
language plpgsql
set search_path = public
as $$
declare
  ch   public.vendor_price_changes%rowtype;
  conn public.vendor_connections%rowtype;
  today date := (now() at time zone 'America/New_York')::date;
begin
  perform set_config('app.vendor_pricing_write', 'on', true);
  select * into ch from public.vendor_price_changes where id = p_change_id;
  select * into conn from public.vendor_connections where id = ch.connection_id;

  update public.product_vendor_pricing
     set dealer_cost  = ch.new_dealer_cost,
         promo_cost   = ch.new_promo_cost,
         msrp         = coalesce(ch.new_msrp, msrp),
         price_date   = today,
         priced_from  = conn.vendor_name || ' ' || to_char(today, 'MM/DD/YYYY'),
         source_file  = 'api:' || conn.key,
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

-- ── 11. Apply a batch of fetched prices ─────────────────────────────────────
-- p_rows: [{product_id, vendor_sku, dealer_cost, promo_cost, msrp}]
-- Returns {changed, unchanged, held, missing}. Dry-run runs only log.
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
  cur    public.product_vendor_pricing%rowtype;
  cat    public.product_catalog%rowtype;
  pct    numeric;
  st     text;
  chg_id uuid;
  today  date := (now() at time zone 'America/New_York')::date;
  n_changed int := 0; n_unchanged int := 0; n_held int := 0; n_missing int := 0;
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
    if promo is not null and (dealer is null or promo >= dealer or promo <= 0) then promo := null; end if;
    if msrp_v is not null and msrp_v <= 0 then msrp_v := null; end if;

    select * into cur from public.product_vendor_pricing where product_id = pid and vendor = conn.vendor_name;
    if not found or dealer is null or dealer <= 0 then
      n_missing := n_missing + 1;
      continue;
    end if;

    if cur.dealer_cost is not distinct from dealer
       and cur.promo_cost is not distinct from promo
       and (msrp_v is null or cur.msrp is not distinct from msrp_v) then
      n_unchanged := n_unchanged + 1;
      if run.mode = 'apply' then
        -- Same price, newer date: confirm it.
        update public.product_vendor_pricing
           set price_date  = today,
               priced_from = conn.vendor_name || ' ' || to_char(today, 'MM/DD/YYYY'),
               source_file = 'api:' || conn.key,
               updated_at  = now()
         where id = cur.id and price_date is distinct from today;
        if found then perform public.vendor_refresh_product(pid, conn.recompute_sell_price); end if;
      end if;
      continue;
    end if;

    select * into cat from public.product_catalog where id = pid;
    pct := case when cur.dealer_cost > 0 then round((dealer - cur.dealer_cost) / cur.dealer_cost * 100, 2) end;
    st := case
            when run.mode <> 'apply' then 'dry_run'
            when pct is not null and abs(pct) > conn.change_threshold_pct then 'held'
            else 'applied'
          end;

    -- A newer fetch replaces any older change still waiting for a decision.
    update public.vendor_price_changes
       set state = 'superseded'
     where product_id = pid and connection_id = conn.id and state = 'held';

    insert into public.vendor_price_changes (
      run_id, connection_id, product_id, vendor_sku,
      old_dealer_cost, new_dealer_cost, old_promo_cost, new_promo_cost, old_msrp, new_msrp,
      pct_change, old_preferred_vendor, old_catalog_cost, old_unit_price, state
    ) values (
      run.id, conn.id, pid, rec->>'vendor_sku',
      cur.dealer_cost, dealer, cur.promo_cost, promo, cur.msrp, msrp_v,
      pct, cat.preferred_vendor, cat.cost, cat.unit_price, st
    ) returning id into chg_id;

    if st = 'applied' then
      perform public.vendor_write_change(chg_id);
      n_changed := n_changed + 1;
    elsif st = 'held' then
      n_held := n_held + 1;
    else
      n_changed := n_changed + 1;   -- dry run: would change
    end if;
  end loop;

  return jsonb_build_object('changed', n_changed, 'unchanged', n_unchanged, 'held', n_held, 'missing', n_missing);
end $$;

-- ── 12. Admin decisions on held changes (called from the app) ───────────────
-- Approving a change whose vendor price has moved since it was fetched marks
-- it superseded instead of applying stale numbers.
create or replace function public.vendor_decide_changes(p_ids uuid[], p_approve boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  ch   public.vendor_price_changes%rowtype;
  cur  numeric;
  n_ok int := 0; n_stale int := 0;
begin
  if not public.is_admin() then raise exception 'admins only'; end if;

  for ch in select * from public.vendor_price_changes where id = any(p_ids) and state = 'held' for update loop
    if not p_approve then
      update public.vendor_price_changes set state = 'rejected', decided_by = auth.uid(), decided_at = now() where id = ch.id;
      n_ok := n_ok + 1;
      continue;
    end if;
    select v.dealer_cost into cur
      from public.product_vendor_pricing v
      join public.vendor_connections c on c.vendor_name = v.vendor
     where c.id = ch.connection_id and v.product_id = ch.product_id;
    if cur is distinct from ch.old_dealer_cost then
      update public.vendor_price_changes set state = 'superseded', decided_by = auth.uid(), decided_at = now() where id = ch.id;
      n_stale := n_stale + 1;
      continue;
    end if;
    perform public.vendor_write_change(ch.id);
    update public.vendor_price_changes set state = 'approved', decided_by = auth.uid(), decided_at = now() where id = ch.id;
    n_ok := n_ok + 1;
  end loop;

  return jsonb_build_object('decided', n_ok, 'superseded', n_stale);
end $$;

-- ── 12b. Keep older price sources from overwriting API prices ───────────────
-- Three other writers touch catalog pricing: the D-Tools catalog sync and CSV
-- import (app), the generic catalog CSV import (app), and
-- scripts/import-catalog-pricing.mts (service role). None of them know about
-- API-maintained rows, so the database guards them:
--   * product_vendor_pricing: a row last written by a connector
--     (source_file 'api:%') keeps its pricing unless the incoming price_date is
--     newer. Newest price wins.
--   * product_catalog: a product whose preferred vendor row is API-maintained
--     keeps its pricing summary columns. The import script then calls
--     vendor_refresh_products() to rebuild them from all vendor rows.
-- The vendor functions set app.vendor_pricing_write = 'on' (transaction-local)
-- to bypass both guards.
create or replace function public.pvp_protect_api_pricing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('app.vendor_pricing_write', true) is distinct from 'on'
     and old.source_file like 'api:%'
     and (new.price_date is null or old.price_date is null or new.price_date <= old.price_date) then
    new.dealer_cost            := old.dealer_cost;
    new.promo_cost             := old.promo_cost;
    new.msrp                   := old.msrp;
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

drop trigger if exists trg_pvp_protect_api_pricing on public.product_vendor_pricing;
create trigger trg_pvp_protect_api_pricing
  before update on public.product_vendor_pricing
  for each row execute function public.pvp_protect_api_pricing();

create or replace function public.catalog_protect_api_pricing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('app.vendor_pricing_write', true) is distinct from 'on'
     and exists (select 1 from public.product_vendor_pricing
                  where product_id = new.id and is_preferred and source_file like 'api:%') then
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
  return new;
end $$;

drop trigger if exists trg_catalog_protect_api_pricing on public.product_catalog;
create trigger trg_catalog_protect_api_pricing
  before update on public.product_catalog
  for each row execute function public.catalog_protect_api_pricing();

-- Rebuild ranking + catalog summary for many products (import script).
-- Sell price is left as the import wrote it unless the cost moved.
create or replace function public.vendor_refresh_products(p_ids uuid[])
returns integer
language plpgsql
set search_path = public
as $$
declare pid uuid; n integer := 0;
begin
  foreach pid in array p_ids loop
    perform public.vendor_refresh_product(pid, true);
    n := n + 1;
  end loop;
  return n;
end $$;

-- ── 13. Function privileges ─────────────────────────────────────────────────
-- The writers run as the edge function's service role only.
revoke all on function public.vendor_next_work(uuid, integer)            from public, anon, authenticated;
revoke all on function public.vendor_count_work(uuid)                    from public, anon, authenticated;
revoke all on function public.vendor_refresh_product(uuid, boolean)      from public, anon, authenticated;
revoke all on function public.vendor_write_change(uuid)                  from public, anon, authenticated;
revoke all on function public.vendor_apply_prices(uuid, jsonb)           from public, anon, authenticated;
revoke all on function public.vendor_schedule_next(uuid)                 from public, anon, authenticated;
revoke all on function public.vendor_decide_changes(uuid[], boolean)     from public, anon;
grant execute on function public.vendor_decide_changes(uuid[], boolean)  to authenticated;
grant execute on function public.vendor_next_work(uuid, integer)         to service_role;
grant execute on function public.vendor_count_work(uuid)                 to service_role;
grant execute on function public.vendor_refresh_product(uuid, boolean)   to service_role;
grant execute on function public.vendor_write_change(uuid)               to service_role;
grant execute on function public.vendor_apply_prices(uuid, jsonb)        to service_role;
grant execute on function public.vendor_schedule_next(uuid)              to service_role;
revoke all on function public.vendor_refresh_products(uuid[])           from public, anon, authenticated;
grant execute on function public.vendor_refresh_products(uuid[])         to service_role;

-- ── 14. Seed: TD SYNNEX (off, sandbox, dry run until go-live) ───────────────
insert into public.vendor_connections (key, display_name, vendor_name, environment, enabled, frequency, run_time, apply_mode)
values ('tdsynnex', 'TD SYNNEX', 'Synnex', 'sandbox', false, 'daily', '02:00', 'dry_run')
on conflict (key) do nothing;

-- ── 15. Scheduler ───────────────────────────────────────────────────────────
-- Every 5 minutes, but it only calls the function when a connection is due or
-- a run is active, and only once the Vault secrets exist.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'vendor-price-sync-tick';
    perform cron.schedule('vendor-price-sync-tick', '*/5 * * * *', $job$
      select net.http_post(
        url     := (select decrypted_secret from vault.decrypted_secrets where name = 'vendor_sync_function_url'),
        headers := jsonb_build_object(
                     'Content-Type', 'application/json',
                     'x-vendor-sync-secret',
                     (select decrypted_secret from vault.decrypted_secrets where name = 'vendor_sync_cron_secret')),
        body    := '{"op":"tick"}'::jsonb,
        timeout_milliseconds := 10000)
      where exists (select 1 from vault.decrypted_secrets where name = 'vendor_sync_function_url')
        and exists (select 1 from vault.decrypted_secrets where name = 'vendor_sync_cron_secret')
        and (exists (select 1 from public.vendor_connections where enabled and next_run_at <= now())
             or exists (select 1 from public.vendor_sync_runs where status in ('queued', 'running')));
    $job$);
    raise notice 'scheduled vendor-price-sync-tick';
  else
    raise notice 'pg_cron not enabled: vendor-price-sync-tick NOT scheduled';
  end if;
end $$;

-- ── 16. Housekeeping ────────────────────────────────────────────────────────
-- Change log older than 180 days (held rows are kept until decided).
create or replace function public.vendor_prune_history()
returns integer
language sql
set search_path = public
as $$
  with d as (
    delete from public.vendor_price_changes
     where created_at < now() - interval '180 days' and state <> 'held'
    returning 1
  ) select count(*)::int from d;
$$;
revoke all on function public.vendor_prune_history() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'vendor-price-history-prune';
    perform cron.schedule('vendor-price-history-prune', '40 3 * * 0', 'select public.vendor_prune_history();');
  end if;
end $$;

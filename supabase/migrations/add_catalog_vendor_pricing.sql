-- ============================================================================
-- Catalog vendor pricing
--
-- Stores every vendor's price for every catalog product (not just the
-- preferred/cheapest one), including promo pricing, so a pricing lookup in the
-- app or over MCP can show all valid pricing side by side.
--
-- Source: the D-Tools catalog update exports in /Pricing
--   DTools-Catalog-Update_Catalog_v1.csv         → product_catalog (one row per product)
--   DTools-Catalog-Update_Vendor-Pricing_v1.csv  → product_vendor_pricing (one row per product × vendor)
-- Loaded by scripts/import-catalog-pricing.mts.
--
-- Run in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

-- ── 1. product_catalog: summary columns from the catalog export ─────────────
-- preferred_vendor / alternate_vendors / priced_from / map_price already exist
-- (add_dtools_catalog_fields.sql). These are the new ones.
alter table public.product_catalog
  add column if not exists aliases                  text,     -- manufacturer aliases, "; "-separated
  add column if not exists catalog_status           text,     -- 'New' | 'Existing' (vs. the D-Tools catalog at export time)
  add column if not exists alternate_vendor_pricing text,     -- D-Tools display string, e.g. "Midwich $681.50 (11/30/2026)"
  add column if not exists vendor_count             integer,  -- number of vendors priced (rows in product_vendor_pricing)
  add column if not exists pricing_updated_at       timestamptz;

-- ── 2. product_vendor_pricing: one row per product × vendor ──────────────────
create table if not exists public.product_vendor_pricing (
  id                      uuid primary key default gen_random_uuid(),
  product_id              uuid not null references public.product_catalog(id) on delete cascade,
  vendor                  text not null,            -- 'Almo', 'Synnex', 'Shure', …
  vendor_type             text,                     -- 'Distributor' | 'Direct'
  vendor_part_number      text,
  vendor_sku              text,
  dealer_cost             numeric,                  -- standard dealer cost
  promo_cost              numeric,                  -- promo cost, when the vendor is running one
  effective_cost          numeric generated always as (least(dealer_cost, promo_cost)) stored,
  msrp                    numeric,
  map_price               numeric,
  uom                     text,                     -- 'EA', 'FT', 'Set', …
  price_date              date,
  priced_from             text,                     -- e.g. "Almo 11/30/2026"
  is_preferred            boolean not null default false,  -- cheapest dealer cost at export (D-Tools preferred vendor)
  price_rank              integer,                  -- 1 = preferred
  delta_vs_preferred      numeric,                  -- $ above the preferred dealer cost
  delta_vs_preferred_pct  numeric,                  -- % above the preferred dealer cost
  vendor_description      text,
  source_category         text,                     -- vendor's own category path
  source_file             text,                     -- price-list file the row came from
  import_batch_id         uuid,                     -- set by the import script; stale rows are pruned by batch
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  unique (product_id, vendor)
);

create index if not exists idx_pvp_product_id on public.product_vendor_pricing (product_id);
create index if not exists idx_pvp_vendor     on public.product_vendor_pricing (vendor);
create index if not exists idx_pvp_promo      on public.product_vendor_pricing (product_id) where promo_cost is not null;
create index if not exists idx_pvp_batch      on public.product_vendor_pricing (import_batch_id);

-- RLS mirrors product_catalog: any signed-in user reads, admins write.
-- The import script uses the service role, which bypasses RLS.
alter table public.product_vendor_pricing enable row level security;

drop policy if exists "pvp_read"  on public.product_vendor_pricing;
drop policy if exists "pvp_admin" on public.product_vendor_pricing;
create policy "pvp_read"  on public.product_vendor_pricing for select using (auth.role() = 'authenticated');
create policy "pvp_admin" on public.product_vendor_pricing for all
  using (exists (select 1 from public.profiles where id = auth.uid() and role = 'admin'));

-- ── 3. search_catalog: also match part number + aliases, rank exact hits first
-- Return shape grows (part_number, preferred_vendor, priced_from, map_price,
-- unit_price, vendor_count), so the old function has to be dropped first.
-- Callers that select the original columns keep working.
drop function if exists public.search_catalog(text, int, int);

create or replace function public.search_catalog(
  search_term text,
  page_from int default 0,
  page_to   int default 49
)
returns table (
  id               uuid,
  manufacturer     text,
  model_number     text,
  part_number      text,
  description      text,
  cost             numeric,
  list_price       numeric,
  map_price        numeric,
  unit_price       numeric,
  unit_of_measure  text,
  category         text,
  price_date       date,
  preferred_vendor text,
  priced_from      text,
  vendor_count     integer,
  total_count      bigint
)
language sql stable
as $$
  with words as (
    select w as word
    from unnest(string_to_array(trim(search_term), ' ')) as w
    where w <> ''
  ),
  -- Every word must hit at least one searchable column
  matched as (
    select p.*
    from public.product_catalog p
    where not exists (
      select 1 from words w
      where p.manufacturer                not ilike '%' || w.word || '%'
        and p.model_number                not ilike '%' || w.word || '%'
        and coalesce(p.part_number, '')   not ilike '%' || w.word || '%'
        and coalesce(p.aliases, '')       not ilike '%' || w.word || '%'
        and p.description                 not ilike '%' || w.word || '%'
    )
  ),
  -- 0 = exact model / part number (whole term or any single word)
  -- 1 = manufacturer / model / part / alias hit on any word
  -- 2 = description only
  ranked as (
    select m.*,
      case
        when lower(m.model_number) = lower(trim(search_term))
          or lower(coalesce(m.part_number, '')) = lower(trim(search_term))
          or exists (select 1 from words w
                     where lower(m.model_number) = lower(w.word)
                        or lower(coalesce(m.part_number, '')) = lower(w.word))
          then 0
        when exists (
          select 1 from words w
          where m.manufacturer              ilike '%' || w.word || '%'
             or m.model_number              ilike '%' || w.word || '%'
             or coalesce(m.part_number, '') ilike '%' || w.word || '%'
             or coalesce(m.aliases, '')     ilike '%' || w.word || '%'
        ) then 1
        else 2
      end as priority
    from matched m
  ),
  counted as (
    select count(*) over () as total_count, r.*
    from ranked r
  )
  select
    c.id, c.manufacturer, c.model_number, c.part_number, c.description,
    c.cost, c.list_price, c.map_price, c.unit_price, c.unit_of_measure,
    c.category, c.price_date, c.preferred_vendor, c.priced_from, c.vendor_count,
    c.total_count
  from counted c
  order by c.priority, c.manufacturer, c.model_number
  offset page_from
  limit (page_to - page_from + 1);
$$;

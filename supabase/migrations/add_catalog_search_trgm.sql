-- Make the catalog search (search_catalog) use an index.
--
-- The old filter asked "is there a word that misses every column?" with
-- NOT EXISTS ... NOT ILIKE across five columns. Postgres can only answer
-- that by reading every row, so each search read the whole 111k-row catalog
-- from disk. On the Nano server that drained the disk IO budget (2026-12-02).
--
-- Now:
--   • a trigram (pg_trgm) GIN index on the five searchable columns joined
--     with spaces: manufacturer, model, part number, aliases, description;
--   • the longest word narrows the rows through that index, then every word
--     must appear in the joined text.
-- The results are the same: a search word has no spaces, so it can only match
-- inside one column, never across the space that joins two. Ranking, paging
-- and the return shape are unchanged, so callers (catalog page, MCP
-- search_catalog tool) need no changes. An empty search still lists everything.
--
-- Building the index reads the table once (a few seconds on 68 MB); writes to
-- product_catalog wait for it. Safe to re-run.

create extension if not exists pg_trgm with schema extensions;

create index if not exists idx_product_catalog_search_trgm
  on public.product_catalog
  using gin (
    (manufacturer || ' ' || model_number || ' ' || coalesce(part_number, '') || ' ' ||
     coalesce(aliases, '') || ' ' || description)
    extensions.gin_trgm_ops
  );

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
  -- Every word must appear in the joined searchable text. The expression must
  -- stay identical to idx_product_catalog_search_trgm for the index to be used.
  matched as (
    -- No words: everything (the scan is skipped when there are words).
    select p.*
    from public.product_catalog p
    where not exists (select 1 from words)
    union all
    select p.*
    from public.product_catalog p
    where (p.manufacturer || ' ' || p.model_number || ' ' || coalesce(p.part_number, '') || ' ' ||
           coalesce(p.aliases, '') || ' ' || p.description)
          ilike (select '%' || w.word || '%' from words w order by length(w.word) desc limit 1)
      and not exists (
        select 1 from words w
        where (p.manufacturer || ' ' || p.model_number || ' ' || coalesce(p.part_number, '') || ' ' ||
               coalesce(p.aliases, '') || ' ' || p.description)
              not ilike '%' || w.word || '%'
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

analyze public.product_catalog;

-- ============================================================================
-- Remove old catalog rows duplicated under a superseded manufacturer name
--
-- The live catalog had the same products under two names, e.g.
--   "Crestron"       TSW-1080-B   (old)
--   "Crestron Electronics" TSW-1080-B   (D-Tools name, updated by the import)
-- Run AFTER scripts/import-catalog-pricing.mts has finished.
--
-- A row is only removed when ALL of these hold:
--   • its manufacturer is an old name in the list below,
--   • the same model exists under the new name (case-insensitive),
--   • that new-name row was priced by the import (pricing_updated_at set and
--     it has vendor rows), and
--   • the old row itself was NOT touched by the import.
-- Nothing else references product_catalog.id except product_vendor_pricing,
-- which the old rows have none of.
--
-- Run in the Supabase SQL Editor: step 1 to preview, then step 2.
-- ============================================================================

-- ── Step 1: preview (expect ~1,537 Crestron + ~5 JBL Commercial) ─────────────
with pairs(old_name, new_name) as (
  values ('crestron', 'crestron electronics'),
         ('jbl commercial', 'jbl')
),
dupes as (
  select d.id, d.manufacturer, d.model_number, d.cost, d.price_date,
         c.manufacturer as kept_manufacturer, c.cost as kept_cost, c.price_date as kept_price_date
  from public.product_catalog d
  join pairs p on lower(trim(d.manufacturer)) = p.old_name
  join public.product_catalog c
    on lower(trim(c.manufacturer)) = p.new_name
   and lower(trim(c.model_number)) = lower(trim(d.model_number))
  where d.pricing_updated_at is null
    and c.pricing_updated_at is not null
    and exists (select 1 from public.product_vendor_pricing v where v.product_id = c.id)
)
select manufacturer, count(*) as rows_to_delete from dupes group by manufacturer
union all
select '— sample —', null
union all
(select manufacturer || ' ' || model_number || '  →  kept: ' || kept_manufacturer
        || ' ($' || coalesce(kept_cost::text, '?') || ', ' || coalesce(kept_price_date::text, '?') || ')', null
 from dupes order by model_number limit 15);

-- ── Step 2: delete (same conditions) ────────────────────────────────────────
-- Uncomment and run once the preview looks right. Returns the number deleted.
--
-- with pairs(old_name, new_name) as (
--   values ('crestron', 'crestron electronics'),
--          ('jbl commercial', 'jbl')
-- ),
-- dupes as (
--   select d.id
--   from public.product_catalog d
--   join pairs p on lower(trim(d.manufacturer)) = p.old_name
--   join public.product_catalog c
--     on lower(trim(c.manufacturer)) = p.new_name
--    and lower(trim(c.model_number)) = lower(trim(d.model_number))
--   where d.pricing_updated_at is null
--     and c.pricing_updated_at is not null
--     and exists (select 1 from public.product_vendor_pricing v where v.product_id = c.id)
-- ),
-- deleted as (
--   delete from public.product_catalog where id in (select id from dupes) returning 1
-- )
-- select count(*) as deleted_rows from deleted;

-- ── Step 3: old "Crestron" rows the export doesn't carry at all ─────────────
-- After step 2, the remaining "Crestron" rows (~381, e.g. ADPT-USB-ENET,
-- AM-3200) are products Crestron's 2026-11 price list no longer includes.
-- Decision (2026-12-01): delete them. Only rows the import never touched.
--
-- Preview:
-- select count(*) from public.product_catalog
-- where lower(trim(manufacturer)) = 'crestron' and pricing_updated_at is null;
--
-- Delete:
-- with deleted as (
--   delete from public.product_catalog
--   where lower(trim(manufacturer)) = 'crestron' and pricing_updated_at is null
--   returning 1
-- )
-- select count(*) as deleted_rows from deleted;

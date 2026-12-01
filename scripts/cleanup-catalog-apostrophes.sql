-- ============================================================================
-- Remove Excel's leading apostrophe from catalog identifiers
--
-- The 2026-12 catalog export had Excel text markers on some values
-- ('01073, '757120010739). The first import stored them as-is:
--   • ~149 model numbers  → 65 of them now duplicate an older row without the
--     apostrophe ("C2G '01073" new pricing vs "C2G 01073" old pricing)
--   • ~3,963 part numbers
-- scripts/import-catalog-pricing.mts strips them from now on; this fixes the
-- rows already loaded.
--
-- Run in the Supabase SQL Editor: step 1 to preview, then step 2.
-- ============================================================================

-- ── Step 1: preview ─────────────────────────────────────────────────────────
select 'old duplicate rows to delete (replaced by the priced apostrophe row)' as action, count(*) as rows
from public.product_catalog x
join public.product_catalog y
  on lower(trim(y.manufacturer)) = lower(trim(x.manufacturer))
 and y.model_number like '''%'
 and lower(substr(y.model_number, 2)) = lower(x.model_number)
where x.pricing_updated_at is null
union all
select 'model numbers to un-apostrophe', count(*)
from public.product_catalog where model_number like '''%'
union all
select 'part numbers to un-apostrophe', count(*)
from public.product_catalog where part_number like '''%'
union all
select 'vendor part numbers / SKUs to un-apostrophe', count(*)
from public.product_vendor_pricing where vendor_part_number like '''%' or vendor_sku like '''%';

-- ── Step 2: fix (one transaction) ───────────────────────────────────────────
-- Uncomment and run once the preview looks right.
--
-- begin;
--
-- -- a) Delete the old, un-repriced row where a priced apostrophe twin exists.
-- delete from public.product_catalog x
-- using public.product_catalog y
-- where lower(trim(y.manufacturer)) = lower(trim(x.manufacturer))
--   and y.model_number like '''%'
--   and lower(substr(y.model_number, 2)) = lower(x.model_number)
--   and x.pricing_updated_at is null;
--
-- -- b) Strip the apostrophe from model numbers, unless that would collide
-- --    with a row that still exists (left for a manual look).
-- update public.product_catalog y
-- set model_number = substr(y.model_number, 2)
-- where y.model_number like '''%'
--   and not exists (
--     select 1 from public.product_catalog x
--     where x.id <> y.id
--       and x.manufacturer = y.manufacturer
--       and x.model_number = substr(y.model_number, 2)
--   );
--
-- -- c) Part numbers, vendor part numbers and SKUs.
-- update public.product_catalog
-- set part_number = substr(part_number, 2)
-- where part_number like '''%';
--
-- update public.product_vendor_pricing
-- set vendor_part_number = case when vendor_part_number like '''%' then substr(vendor_part_number, 2) else vendor_part_number end,
--     vendor_sku         = case when vendor_sku         like '''%' then substr(vendor_sku, 2)         else vendor_sku end
-- where vendor_part_number like '''%' or vendor_sku like '''%';
--
-- -- d) Anything left with an apostrophe model needs a manual look (expect 0).
-- select manufacturer, model_number from public.product_catalog where model_number like '''%';
--
-- commit;

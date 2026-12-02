-- Speed up catalog lookups by model / part number.
--
-- The D-Tools Catalog Check (dtools-review-notes) looks up a project's products
-- with `product_catalog.model_number in (...)` and `part_number in (...)`. The
-- only model index is the unique (manufacturer, model_number) pair, which can't
-- serve a model-only lookup, so each check did two full scans of ~111k rows
-- (3.6–5.9 s of a 4.5–7 s run on an 8-line project, measured 2026-12-02).
--
-- Plain btree indexes on each column. Building them takes about a second on
-- this table; writes to product_catalog wait for that second.
-- Safe to re-run.

create index if not exists idx_product_catalog_model_number on public.product_catalog (model_number);
create index if not exists idx_product_catalog_part_number  on public.product_catalog (part_number);

analyze public.product_catalog;

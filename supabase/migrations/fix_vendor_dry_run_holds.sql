-- ============================================================================
-- Vendor Connections: dry runs report would-be holds, and leave the approval
-- queue alone.
--
-- Before: a dry run counted every change as "would change" (held = 0 even when
-- a change was over the threshold), and it marked changes already waiting for
-- approval as superseded, quietly clearing the Held queue.
--
-- After: in a dry run, a change over the connection's threshold is still logged
-- as 'dry_run' but counted in `held` (not `changed`), matching an apply run.
-- Only apply runs supersede waiting changes.
--
-- Run in the Supabase SQL Editor (or `npx supabase db query --linked -f`).
-- Safe to re-run. Applies after add_vendor_connections.sql.
-- ============================================================================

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
  over   boolean;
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
    pct  := case when cur.dealer_cost > 0 then round((dealer - cur.dealer_cost) / cur.dealer_cost * 100, 2) end;
    over := pct is not null and abs(pct) > conn.change_threshold_pct;
    st   := case
              when run.mode <> 'apply' then 'dry_run'
              when over then 'held'
              else 'applied'
            end;

    -- A newer real fetch replaces any older change still waiting for a decision.
    -- Dry runs leave the queue alone.
    if run.mode = 'apply' then
      update public.vendor_price_changes
         set state = 'superseded'
       where product_id = pid and connection_id = conn.id and state = 'held';
    end if;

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
    elsif over then
      n_held := n_held + 1;        -- held, or (dry run) would be held
    else
      n_changed := n_changed + 1;  -- dry run: would change
    end if;
  end loop;

  return jsonb_build_object('changed', n_changed, 'unchanged', n_unchanged, 'held', n_held, 'missing', n_missing);
end $$;

revoke all on function public.vendor_apply_prices(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.vendor_apply_prices(uuid, jsonb) to service_role;

-- 0009_upi_amount_editable.sql
alter table public.shops add column if not exists upi_amount_editable boolean not null default false;

drop function if exists public.get_shop(uuid);
create or replace function public.get_shop(p_shop_id uuid)
returns table (id uuid, name text, active boolean, rate_bw numeric, rate_color numeric,
  collect_payment boolean, upi_id text, upi_owner_name text, upi_qr_path text,
  upi_amount_editable boolean, is_open boolean, open_time time, close_time time, closed_message text)
language sql stable security definer set search_path = '' as $$
  select s.id, s.name, s.active, s.rate_bw, s.rate_color,
    s.collect_payment, s.upi_id, s.upi_owner_name, s.upi_qr_path,
    s.upi_amount_editable, s.is_open, s.open_time, s.close_time, s.closed_message
  from public.shops s where s.id = p_shop_id;
$$;

create or replace function public.update_shop_payment_settings(
  p_collect_payment boolean, p_upi_id text, p_upi_owner_name text, p_upi_qr_path text, p_upi_amount_editable boolean
) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer; v_upi text;
begin
  v_upi := nullif(trim(coalesce(p_upi_id, '')), '');
  if v_upi is not null and v_upi !~ '^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$' then
    raise exception 'UPI ID must look like name@bank.' using errcode = 'P0001';
  end if;
  update public.shops set
    collect_payment = coalesce(p_collect_payment, collect_payment),
    upi_id = v_upi,
    upi_owner_name = nullif(trim(coalesce(p_upi_owner_name, '')), ''),
    upi_qr_path = nullif(trim(coalesce(p_upi_qr_path, '')), ''),
    upi_amount_editable = coalesce(p_upi_amount_editable, upi_amount_editable)
  where owner_id = auth.uid() and active;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

revoke all on function public.get_shop(uuid) from public;
revoke all on function public.update_shop_payment_settings(boolean, text, text, text, boolean) from public;
grant execute on function public.get_shop(uuid) to anon, authenticated;
grant execute on function public.update_shop_payment_settings(boolean, text, text, text, boolean) to authenticated;
-- 0010_paid_on_orders.sql
alter table public.orders add column if not exists paid boolean not null default false;
alter table public.orders add column if not exists paid_at timestamptz;

create or replace function public.set_payment_status(p_request_id uuid, p_paid boolean) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.requests r join public.shops s on s.id = r.shop_id where r.request_id = p_request_id and s.owner_id = auth.uid() and s.active) then
    return false;
  end if;
  update public.requests set
    paid = coalesce(p_paid, false),
    paid_at = case when coalesce(p_paid, false) then now() else null end
  where request_id = p_request_id;
  update public.orders set
    paid = coalesce(p_paid, false),
    paid_at = case when coalesce(p_paid, false) then now() else null end
  where request_id = p_request_id;
  return true;
end;
$$;

revoke all on function public.set_payment_status(uuid, boolean) from public;
grant execute on function public.set_payment_status(uuid, boolean) to authenticated;
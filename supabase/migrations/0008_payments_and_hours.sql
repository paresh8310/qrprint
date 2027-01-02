-- 0008_payments_and_hours.sql
-- Payment settings and shop open/close hours.
-- Run after 0007_per_file_extras.sql.

alter table public.shops
  add column if not exists collect_payment boolean not null default false,
  add column if not exists upi_id text,
  add column if not exists upi_owner_name text,
  add column if not exists upi_qr_path text,
  add column if not exists is_open boolean not null default true,
  add column if not exists open_time time,
  add column if not exists close_time time,
  add column if not exists closed_message text;

alter table public.requests
  add column if not exists paid boolean not null default false,
  add column if not exists paid_at timestamptz;

alter table public.shops drop constraint if exists shops_upi_id_format;
alter table public.shops add constraint shops_upi_id_format check (upi_id is null or upi_id ~ '^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$');

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('shop-assets', 'shop-assets', true, 2097152, array['image/png','image/jpeg','image/webp'])
on conflict (id) do update set public = true;

drop policy if exists "public read shop assets" on storage.objects;
create policy "public read shop assets" on storage.objects
  for select to anon, authenticated using (bucket_id = 'shop-assets');

drop policy if exists "owners write shop assets" on storage.objects;
create policy "owners write shop assets" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'shop-assets' and (storage.foldername(name))[1] in (select id::text from public.shops where owner_id = auth.uid()));

drop policy if exists "owners update shop assets" on storage.objects;
create policy "owners update shop assets" on storage.objects
  for update to authenticated
  using (bucket_id = 'shop-assets' and (storage.foldername(name))[1] in (select id::text from public.shops where owner_id = auth.uid()))
  with check (bucket_id = 'shop-assets' and (storage.foldername(name))[1] in (select id::text from public.shops where owner_id = auth.uid()));

drop policy if exists "owners delete shop assets" on storage.objects;
create policy "owners delete shop assets" on storage.objects
  for delete to authenticated
  using (bucket_id = 'shop-assets' and (storage.foldername(name))[1] in (select id::text from public.shops where owner_id = auth.uid()));

drop function if exists public.get_shop(uuid);
create or replace function public.get_shop(p_shop_id uuid)
returns table (id uuid, name text, active boolean, rate_bw numeric, rate_color numeric,
  collect_payment boolean, upi_id text, upi_owner_name text, upi_qr_path text,
  is_open boolean, open_time time, close_time time, closed_message text)
language sql stable security definer set search_path = '' as $$
  select s.id, s.name, s.active, s.rate_bw, s.rate_color,
    s.collect_payment, s.upi_id, s.upi_owner_name, s.upi_qr_path,
    s.is_open, s.open_time, s.close_time, s.closed_message
  from public.shops s where s.id = p_shop_id;
$$;

create or replace function public.update_shop_payment_settings(
  p_collect_payment boolean, p_upi_id text, p_upi_owner_name text, p_upi_qr_path text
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
    upi_qr_path = nullif(trim(coalesce(p_upi_qr_path, '')), '')
  where owner_id = auth.uid() and active;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

create or replace function public.update_shop_hours(
  p_is_open boolean, p_open_time time, p_close_time time, p_closed_message text
) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_open_time is not null and p_close_time is not null and p_open_time >= p_close_time then
    raise exception 'Open time must be before close time.' using errcode = 'P0001';
  end if;
  update public.shops set
    is_open = coalesce(p_is_open, is_open),
    open_time = p_open_time,
    close_time = p_close_time,
    closed_message = nullif(trim(coalesce(p_closed_message, '')), '')
  where owner_id = auth.uid() and active;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

create or replace function public.set_payment_status(p_request_id uuid, p_paid boolean) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer;
begin
  if not exists (select 1 from public.requests r join public.shops s on s.id = r.shop_id where r.request_id = p_request_id and s.owner_id = auth.uid() and s.active) then
    return false;
  end if;
  update public.requests set
    paid = coalesce(p_paid, false),
    paid_at = case when coalesce(p_paid, false) then now() else null end
  where request_id = p_request_id;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

drop function if exists public.get_request(uuid);
create or replace function public.get_request(p_request_id uuid)
returns table (request_id uuid, request_no bigint, customer_name text, copies integer, color_mode text, sides text, created_at timestamptz, total_pages bigint, file_index integer, file_name text, pages integer, print_pages integer, page_range text, note text, is_card boolean, status text, order_id uuid, bill_amount numeric, rate_used numeric, paid boolean, paid_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select o.request_id, o.request_no, o.customer_name, o.copies, o.color_mode, o.sides, o.created_at,
    (select sum(o2.print_pages) from public.orders o2 where o2.request_id = o.request_id) as total_pages,
    o.file_index, o.file_name, o.pages, o.print_pages, o.page_range, o.note, o.is_card, o.status, o.id,
    o.bill_amount, o.rate_used, r.paid, r.paid_at
  from public.orders o
  left join public.requests r on r.request_id = o.request_id
  where o.request_id = p_request_id
  order by o.file_index;
$$;

revoke all on function public.get_shop(uuid) from public;
revoke all on function public.update_shop_payment_settings(boolean, text, text, text) from public;
revoke all on function public.update_shop_hours(boolean, time, time, text) from public;
revoke all on function public.set_payment_status(uuid, boolean) from public;
revoke all on function public.get_request(uuid) from public;

grant execute on function public.get_shop(uuid) to anon, authenticated;
grant execute on function public.update_shop_payment_settings(boolean, text, text, text) to authenticated;
grant execute on function public.update_shop_hours(boolean, time, time, text) to authenticated;
grant execute on function public.set_payment_status(uuid, boolean) to authenticated;
grant execute on function public.get_request(uuid) to anon, authenticated;
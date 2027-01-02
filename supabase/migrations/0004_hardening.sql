-- 0004_hardening.sql
-- Idempotency keys, simple rate limits, batch request finish and backup bucket.
-- Run after 0003_pricing.sql.

-- Idempotency keys: one row per (shop, client key) -> request id.
create table if not exists public.idempotency_keys (
  shop_id uuid not null references public.shops(id) on delete cascade,
  key text not null,
  request_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (shop_id, key)
);
alter table public.idempotency_keys enable row level security;
revoke all on public.idempotency_keys from anon, authenticated;

-- Private bucket for automatic daily backups (written by cleanup edge function).
insert into storage.buckets (id, name, public)
values ('backups', 'backups', false)
on conflict (id) do nothing;

-- create_order: same as 0003 plus idempotency key and per-shop rate limit.
drop function if exists public.create_order(uuid, text, text, text, text, integer, integer, text, text);

create or replace function public.create_order(
  p_shop_id uuid, p_customer_name text, p_file_path text, p_file_name text,
  p_mime_type text, p_pages integer, p_copies integer, p_color_mode text, p_sides text,
  p_idempotency_key text default null
) returns table (id uuid, order_no bigint, status text, created_at timestamptz, request_id uuid, request_no bigint, rate_used numeric, bill_amount numeric)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_existing uuid;
  v_request_no bigint;
  v_request_id uuid;
  v_rate numeric;
  v_bill numeric;
  v_bw numeric;
  v_color numeric;
  v_key text;
begin
  if not exists (select 1 from public.shops s where s.id = p_shop_id and s.active) then
    raise exception 'Shop not found or switched off.' using errcode = 'P0001';
  end if;
  if p_customer_name is null or char_length(trim(p_customer_name)) not between 1 and 80 then
    raise exception 'Enter the customer name.' using errcode = 'P0001';
  end if;
  if p_file_path is null or p_file_path !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
    raise exception 'Invalid file path.' using errcode = 'P0001';
  end if;
  if p_mime_type is null or p_mime_type not in ('application/pdf','image/png','image/jpeg') then
    raise exception 'Only PDF, JPG and PNG files are supported.' using errcode = 'P0001';
  end if;
  if p_file_name is null or char_length(p_file_name) not between 1 and 200 then
    raise exception 'Invalid file name.' using errcode = 'P0001';
  end if;
  if p_pages is null or p_pages not between 1 and 500 then
    raise exception 'Page count must be from 1 to 500.' using errcode = 'P0001';
  end if;
  if p_copies is null or p_copies not between 1 and 50 then
    raise exception 'Copies must be from 1 to 50.' using errcode = 'P0001';
  end if;
  if p_color_mode is null or p_color_mode not in ('bw','color') then
    raise exception 'Invalid colour option.' using errcode = 'P0001';
  end if;
  if p_sides is null or p_sides not in ('single','duplex') then
    raise exception 'Invalid sides option.' using errcode = 'P0001';
  end if;
  if p_idempotency_key is not null and char_length(p_idempotency_key) > 100 then
    raise exception 'Invalid request key.' using errcode = 'P0001';
  end if;

  v_key := nullif(trim(coalesce(p_idempotency_key, '')), '');
  if v_key is not null then
    select k.request_id into v_existing from public.idempotency_keys k
    where k.shop_id = p_shop_id and k.key = v_key;
    if v_existing is not null then
      return query select o.id, o.order_no, o.status, o.created_at, o.request_id, o.request_no, o.rate_used, o.bill_amount
      from public.orders o where o.request_id = v_existing order by o.file_index limit 1;
      return;
    end if;
  end if;

  if (select count(*) from public.orders o where o.shop_id = p_shop_id and o.created_at > now() - interval '1 minute') >= 60 then
    raise exception 'Too many requests. Please wait a minute and try again.' using errcode = 'P0001';
  end if;

  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = p_shop_id;
  v_rate := case when p_color_mode = 'color' then v_color else v_bw end;
  v_bill := p_pages * p_copies * v_rate;

  v_request_id := gen_random_uuid();
  v_request_no := nextval('public.request_no_seq');

  if v_key is not null then
    insert into public.idempotency_keys (shop_id, key, request_id)
    values (p_shop_id, v_key, v_request_id)
    on conflict (shop_id, key) do nothing;
    select k.request_id into v_existing from public.idempotency_keys k
    where k.shop_id = p_shop_id and k.key = v_key;
    if v_existing is distinct from v_request_id then
      return query select o.id, o.order_no, o.status, o.created_at, o.request_id, o.request_no, o.rate_used, o.bill_amount
      from public.orders o where o.request_id = v_existing order by o.file_index limit 1;
      return;
    end if;
  end if;

  insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index, rate_used, bill_amount)
  values (p_shop_id, trim(p_customer_name), p_file_path, p_file_name, p_mime_type, p_pages, p_copies, p_color_mode, p_sides, v_request_id, v_request_no, 1, v_rate, v_bill)
  returning * into v_order;

  return query select v_order.id, v_order.order_no, v_order.status, v_order.created_at, v_order.request_id, v_order.request_no, v_order.rate_used, v_order.bill_amount;
end;
$$;

-- create_request: same as 0003 plus idempotency key and per-shop rate limit.
drop function if exists public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[]);

create or replace function public.create_request(
  p_shop_id uuid, p_customer_name text, p_copies integer, p_color_mode text, p_sides text,
  p_file_paths text[], p_file_names text[], p_mime_types text[], p_pages integer[],
  p_idempotency_key text default null
) returns table (id uuid, order_no bigint, request_id uuid, request_no bigint, file_index integer, status text, created_at timestamptz, rate_used numeric, bill_amount numeric)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_request_no bigint;
  v_request_id uuid;
  v_existing uuid;
  v_n integer;
  v_i integer;
  v_order public.orders%rowtype;
  v_bw numeric;
  v_color numeric;
  v_rate numeric;
  v_bill numeric;
  v_key text;
begin
  if not exists (select 1 from public.shops s where s.id = p_shop_id and s.active) then
    raise exception 'Shop not found or switched off.' using errcode = 'P0001';
  end if;
  if p_customer_name is null or char_length(trim(p_customer_name)) not between 1 and 80 then
    raise exception 'Enter the customer name.' using errcode = 'P0001';
  end if;
  if p_copies is null or p_copies not between 1 and 50 then
    raise exception 'Copies must be from 1 to 50.' using errcode = 'P0001';
  end if;
  if p_color_mode is null or p_color_mode not in ('bw','color') then
    raise exception 'Invalid colour option.' using errcode = 'P0001';
  end if;
  if p_sides is null or p_sides not in ('single','duplex') then
    raise exception 'Invalid sides option.' using errcode = 'P0001';
  end if;
  v_n := coalesce(array_length(p_file_paths, 1), 0);
  if v_n < 1 then raise exception 'No files provided.' using errcode = 'P0001'; end if;
  if array_length(p_file_names,1) is distinct from v_n or array_length(p_mime_types,1) is distinct from v_n or array_length(p_pages,1) is distinct from v_n then
    raise exception 'File arrays mismatch.' using errcode = 'P0001';
  end if;
  if p_idempotency_key is not null and char_length(p_idempotency_key) > 100 then
    raise exception 'Invalid request key.' using errcode = 'P0001';
  end if;

  v_key := nullif(trim(coalesce(p_idempotency_key, '')), '');
  if v_key is not null then
    select k.request_id into v_existing from public.idempotency_keys k
    where k.shop_id = p_shop_id and k.key = v_key;
    if v_existing is not null then
      return query select o.id, o.order_no, o.request_id, o.request_no, o.file_index, o.status, o.created_at, o.rate_used, o.bill_amount
      from public.orders o where o.request_id = v_existing order by o.file_index;
      return;
    end if;
  end if;

  if (select count(*) from public.orders o where o.shop_id = p_shop_id and o.created_at > now() - interval '1 minute') >= 60 then
    raise exception 'Too many requests. Please wait a minute and try again.' using errcode = 'P0001';
  end if;

  for v_i in 1..v_n loop
    if p_file_paths[v_i] is null or p_file_paths[v_i] !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
      raise exception 'Invalid file path.' using errcode = 'P0001';
    end if;
    if p_mime_types[v_i] is null or p_mime_types[v_i] not in ('application/pdf','image/png','image/jpeg') then
      raise exception 'Only PDF, JPG and PNG files are supported.' using errcode = 'P0001';
    end if;
    if p_file_names[v_i] is null or char_length(p_file_names[v_i]) not between 1 and 200 then
      raise exception 'Invalid file name.' using errcode = 'P0001';
    end if;
    if p_pages[v_i] is null or p_pages[v_i] not between 1 and 500 then
      raise exception 'Page count must be from 1 to 500.' using errcode = 'P0001';
    end if;
  end loop;

  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = p_shop_id;
  v_rate := case when p_color_mode = 'color' then v_color else v_bw end;

  v_request_id := gen_random_uuid();
  v_request_no := nextval('public.request_no_seq');

  if v_key is not null then
    insert into public.idempotency_keys (shop_id, key, request_id)
    values (p_shop_id, v_key, v_request_id)
    on conflict (shop_id, key) do nothing;
    select k.request_id into v_existing from public.idempotency_keys k
    where k.shop_id = p_shop_id and k.key = v_key;
    if v_existing is distinct from v_request_id then
      return query select o.id, o.order_no, o.request_id, o.request_no, o.file_index, o.status, o.created_at, o.rate_used, o.bill_amount
      from public.orders o where o.request_id = v_existing order by o.file_index;
      return;
    end if;
  end if;

  for v_i in 1..v_n loop
    v_bill := p_pages[v_i] * p_copies * v_rate;
    insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index, rate_used, bill_amount)
    values (p_shop_id, trim(p_customer_name), p_file_paths[v_i], p_file_names[v_i], p_mime_types[v_i], p_pages[v_i], p_copies, p_color_mode, p_sides, v_request_id, v_request_no, v_i, v_rate, v_bill)
    returning * into v_order;
    id := v_order.id;
    order_no := v_order.order_no;
    request_id := v_order.request_id;
    request_no := v_order.request_no;
    file_index := v_order.file_index;
    status := v_order.status;
    created_at := v_order.created_at;
    rate_used := v_order.rate_used;
    bill_amount := v_order.bill_amount;
    return next;
  end loop;
end;
$$;

-- Batch finish for a whole request (desktop browser print flow).
create or replace function public.finish_request(p_request_id uuid, p_result text, p_error text default null)
returns table (id uuid, file_path text)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_result is null or p_result not in ('printed', 'cancelled', 'failed') then
    raise exception 'Invalid print result.' using errcode = 'P0001';
  end if;
  return query
  with updated as (
    update public.orders o
    set status = case p_result when 'printed' then 'printed' when 'cancelled' then 'denied' else 'failed' end,
        printed_at = case when p_result = 'printed' then now() else null end,
        denied_at = case when p_result = 'cancelled' then now() else o.denied_at end,
        error = case when p_result = 'failed' then left(coalesce(p_error, 'Print failed'), 500) else null end
    where o.request_id = p_request_id and o.status = 'printing' and o.claimed_at is not null
      and exists (select 1 from public.shops s where s.id = o.shop_id and s.owner_id = auth.uid() and s.active)
    returning o.id, o.file_path
  )
  select u.id, u.file_path from updated u;
end;
$$;

-- Mark all deleted files of a request in one call.
create or replace function public.mark_request_files_deleted(p_request_id uuid) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer;
begin
  update public.orders o set file_deleted_at = now()
  where o.request_id = p_request_id and o.file_deleted_at is null
    and (o.status in ('printed','denied','expired') or o.created_at < now() - interval '24 hours')
    and exists (select 1 from public.shops s where s.id = o.shop_id and s.owner_id = auth.uid());
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Grants
revoke all on function public.create_order(uuid, text, text, text, text, integer, integer, text, text, text) from public;
revoke all on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[], text) from public;
revoke all on function public.finish_request(uuid, text, text) from public;
revoke all on function public.mark_request_files_deleted(uuid) from public;

grant execute on function public.create_order(uuid, text, text, text, text, integer, integer, text, text, text) to anon, authenticated;
grant execute on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[], text) to anon, authenticated;
grant execute on function public.finish_request(uuid, text, text) to authenticated;
grant execute on function public.mark_request_files_deleted(uuid) to authenticated;

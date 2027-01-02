-- 0005_scale.sql
-- Scale safety: request summary table, server-side dashboard paging/search/stats,
-- indexes for cleanup and search, file-count cap and request-based rate limit.
-- Run after 0004_hardening.sql.

create extension if not exists pg_trgm;

-- One row per request. Keeps dashboard paging and search fast when orders grow.
create table if not exists public.requests (
  request_id uuid primary key,
  shop_id uuid not null references public.shops(id) on delete cascade,
  request_no bigint not null,
  customer_name text not null,
  created_at timestamptz not null default now()
);

insert into public.requests (request_id, shop_id, request_no, customer_name, created_at)
select o.request_id, o.shop_id, min(o.request_no), min(o.customer_name), min(o.created_at)
from public.orders o
group by o.request_id, o.shop_id
on conflict (request_id) do nothing;

alter table public.requests enable row level security;
revoke all on public.requests from anon, authenticated;

create index if not exists requests_shop_created_idx on public.requests (shop_id, created_at desc);
create unique index if not exists requests_request_no_idx on public.requests (request_no);
create index if not exists requests_customer_trgm_idx on public.requests using gin (customer_name gin_trgm_ops);

-- Search and cleanup indexes.
create index if not exists orders_file_name_trgm_idx on public.orders using gin (file_name gin_trgm_ops);
create index if not exists orders_cleanup_created_idx on public.orders (created_at) where file_deleted_at is null;
create index if not exists orders_cleanup_status_idx on public.orders (status) where file_deleted_at is null;
create index if not exists idempotency_keys_created_idx on public.idempotency_keys (created_at);

-- create_order: same as 0004 plus requests row and request-based rate limit.
drop function if exists public.create_order(uuid, text, text, text, text, integer, integer, text, text, text);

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

  if (select count(*) from public.requests r where r.shop_id = p_shop_id and r.created_at > now() - interval '1 minute') >= 60 then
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

  insert into public.requests (request_id, shop_id, request_no, customer_name, created_at)
  values (v_request_id, p_shop_id, v_request_no, trim(p_customer_name), now());

  insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index, rate_used, bill_amount)
  values (p_shop_id, trim(p_customer_name), p_file_path, p_file_name, p_mime_type, p_pages, p_copies, p_color_mode, p_sides, v_request_id, v_request_no, 1, v_rate, v_bill)
  returning * into v_order;

  return query select v_order.id, v_order.order_no, v_order.status, v_order.created_at, v_order.request_id, v_order.request_no, v_order.rate_used, v_order.bill_amount;
end;
$$;

-- create_request: same as 0004 plus requests row, 20-file cap and request-based rate limit.
drop function if exists public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[], text);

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
  if v_n > 20 then raise exception 'Maximum 20 files per request.' using errcode = 'P0001'; end if;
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

  if (select count(*) from public.requests r where r.shop_id = p_shop_id and r.created_at > now() - interval '1 minute') >= 60 then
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

  insert into public.requests (request_id, shop_id, request_no, customer_name, created_at)
  values (v_request_id, p_shop_id, v_request_no, trim(p_customer_name), now());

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

-- Dashboard data in one call: one page of requests (with files), total count and today stats.
create or replace function public.shop_dashboard(
  p_shop_id uuid,
  p_search text default null,
  p_limit integer default 10,
  p_offset integer default 0,
  p_day_start timestamptz default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_q text := nullif(trim(coalesce(p_search, '')), '');
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_since timestamptz := coalesce(p_day_start, date_trunc('day', now()));
  v_result jsonb;
begin
  if not exists (
    select 1 from public.shops s
    where s.id = p_shop_id and s.owner_id = auth.uid() and s.active
  ) then
    raise exception 'Shop not found or switched off.' using errcode = 'P0001';
  end if;

  with matching as (
    select r.request_id, r.created_at
    from public.requests r
    where r.shop_id = p_shop_id
      and (
        v_q is null
        or r.request_no::text ilike '%' || v_q || '%'
        or r.customer_name ilike '%' || v_q || '%'
        or exists (
          select 1 from public.orders o
          where o.request_id = r.request_id and o.file_name ilike '%' || v_q || '%'
        )
      )
  ),
  total as (
    select count(*)::integer as n from matching
  ),
  page_requests as (
    select m.request_id, m.created_at
    from matching m
    order by m.created_at desc, m.request_id desc
    limit v_limit offset v_offset
  ),
  page_orders as (
    select o.*
    from public.orders o
    join page_requests p on p.request_id = o.request_id
  ),
  orders_json as (
    select coalesce(
      jsonb_agg(to_jsonb(po) order by po.created_at desc, po.request_no desc, po.file_index),
      '[]'::jsonb
    ) as data
    from page_orders po
  ),
  today_requests as (
    select count(*)::integer as n
    from public.requests r
    where r.shop_id = p_shop_id and r.created_at >= v_since
  ),
  today_orders as (
    select
      coalesce(sum(o.pages), 0)::bigint as pages,
      coalesce(sum(coalesce(o.bill_amount, o.pages * o.copies * coalesce(o.rate_used, 0))), 0)::numeric as bill
    from public.orders o
    where o.shop_id = p_shop_id
      and o.created_at >= v_since
      and o.status in ('printing', 'printed')
  )
  select jsonb_build_object(
    'orders', (select data from orders_json),
    'total', (select n from total),
    'today', jsonb_build_object(
      'requests', (select n from today_requests),
      'pages', (select pages from today_orders),
      'bill', (select bill from today_orders)
    )
  ) into v_result;

  return v_result;
end;
$$;

-- Grants
revoke all on function public.create_order(uuid, text, text, text, text, integer, integer, text, text, text) from public;
revoke all on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[], text) from public;
revoke all on function public.shop_dashboard(uuid, text, integer, integer, timestamptz) from public;

grant execute on function public.create_order(uuid, text, text, text, text, integer, integer, text, text, text) to anon, authenticated;
grant execute on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[], text) to anon, authenticated;
grant execute on function public.shop_dashboard(uuid, text, integer, integer, timestamptz) to authenticated;

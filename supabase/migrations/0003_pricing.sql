-- 0003_pricing.sql
-- Shop rates + price snapshot on orders + today collection support.
-- Run after 0002_requests.sql.

-- 1. Shop rates (defaults so existing shops keep working).
alter table public.shops add column if not exists rate_bw numeric(10,2) not null default 2.00;
alter table public.shops add column if not exists rate_color numeric(10,2) not null default 5.00;

-- 2. Price snapshot on orders.
alter table public.orders add column if not exists rate_used numeric(10,2);
alter table public.orders add column if not exists bill_amount numeric(10,2);

-- Backfill existing shops (defaults already applied, but be explicit).
update public.shops set rate_bw = coalesce(rate_bw, 2.00), rate_color = coalesce(rate_color, 5.00);

-- 3. get_shop now returns rates.
create or replace function public.get_shop(p_shop_id uuid)
returns table (id uuid, name text, active boolean, rate_bw numeric, rate_color numeric)
language sql stable security definer set search_path = '' as $$
  select s.id, s.name, s.active, s.rate_bw, s.rate_color from public.shops s where s.id = p_shop_id;
$$;

-- 4. Shop owner can edit rates.
create or replace function public.update_shop_rates(p_rate_bw numeric, p_rate_color numeric) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_rate_bw is null or p_rate_bw < 0 or p_rate_bw > 1000 then
    raise exception 'Invalid black and white rate.' using errcode = 'P0001';
  end if;
  if p_rate_color is null or p_rate_color < 0 or p_rate_color > 1000 then
    raise exception 'Invalid colour rate.' using errcode = 'P0001';
  end if;
  update public.shops set rate_bw = p_rate_bw, rate_color = p_rate_color
  where owner_id = auth.uid() and active;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- 5. create_order snapshots rate_used + bill_amount.
create or replace function public.create_order(
  p_shop_id uuid, p_customer_name text, p_file_path text, p_file_name text,
  p_mime_type text, p_pages integer, p_copies integer, p_color_mode text, p_sides text
) returns table (id uuid, order_no bigint, status text, created_at timestamptz, request_id uuid, request_no bigint, rate_used numeric, bill_amount numeric)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_request_no bigint;
  v_request_id uuid;
  v_rate numeric;
  v_bill numeric;
  v_bw numeric;
  v_color numeric;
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

  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = p_shop_id;
  v_rate := case when p_color_mode = 'color' then v_color else v_bw end;
  v_bill := p_pages * p_copies * v_rate;

  v_request_no := nextval('public.request_no_seq');
  v_request_id := gen_random_uuid();

  insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index, rate_used, bill_amount)
  values (p_shop_id, trim(p_customer_name), p_file_path, p_file_name, p_mime_type, p_pages, p_copies, p_color_mode, p_sides, v_request_id, v_request_no, 1, v_rate, v_bill)
  returning * into v_order;

  return query select v_order.id, v_order.order_no, v_order.status, v_order.created_at, v_order.request_id, v_order.request_no, v_order.rate_used, v_order.bill_amount;
end;
$$;

-- 6. create_request snapshots rate_used + bill_amount (same rate for all files in a request).
create or replace function public.create_request(
  p_shop_id uuid, p_customer_name text, p_copies integer, p_color_mode text, p_sides text,
  p_file_paths text[], p_file_names text[], p_mime_types text[], p_pages integer[]
) returns table (id uuid, order_no bigint, request_id uuid, request_no bigint, file_index integer, status text, created_at timestamptz, rate_used numeric, bill_amount numeric)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_request_no bigint;
  v_request_id uuid;
  v_n integer;
  v_i integer;
  v_order public.orders%rowtype;
  v_bw numeric;
  v_color numeric;
  v_rate numeric;
  v_bill numeric;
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

  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = p_shop_id;
  v_rate := case when p_color_mode = 'color' then v_color else v_bw end;

  v_request_no := nextval('public.request_no_seq');
  v_request_id := gen_random_uuid();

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

-- 7. get_request returns bill_amount too.
create or replace function public.get_request(p_request_id uuid)
returns table (request_id uuid, request_no bigint, customer_name text, copies integer, color_mode text, sides text, created_at timestamptz, total_pages bigint, file_index integer, file_name text, pages integer, status text, order_id uuid, bill_amount numeric, rate_used numeric)
language sql stable security definer set search_path = '' as $$
  select o.request_id, o.request_no, o.customer_name, o.copies, o.color_mode, o.sides, o.created_at,
    (select sum(o2.pages) from public.orders o2 where o2.request_id = o.request_id) as total_pages,
    o.file_index, o.file_name, o.pages, o.status, o.id, o.bill_amount, o.rate_used
  from public.orders o
  where o.request_id = p_request_id
  order by o.file_index;
$$;

-- Grants
revoke all on function public.update_shop_rates(numeric, numeric) from public;
grant execute on function public.update_shop_rates(numeric, numeric) to authenticated;

revoke all on function public.create_order(uuid, text, text, text, text, integer, integer, text, text) from public;
revoke all on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[]) from public;
revoke all on function public.get_request(uuid) from public;
revoke all on function public.get_shop(uuid) from public;

grant execute on function public.create_order(uuid, text, text, text, text, integer, integer, text, text) to anon, authenticated;
grant execute on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[]) to anon, authenticated;
grant execute on function public.get_request(uuid) to anon, authenticated;
grant execute on function public.get_shop(uuid) to anon, authenticated;

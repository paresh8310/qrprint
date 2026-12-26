-- Group several customer files into one request.
-- Each file keeps its own page count, file path and name.
-- Run after 0001_qrprint.sql.

alter table public.orders add column if not exists request_id uuid not null default gen_random_uuid();
alter table public.orders add column if not exists request_no bigint;
alter table public.orders add column if not exists file_index integer not null default 1;

update public.orders set request_no = order_no where request_no is null;
update public.orders set file_index = 1 where file_index is null;

create sequence if not exists public.request_no_seq;
select setval('public.request_no_seq', coalesce((select max(request_no) from public.orders), 0) + 1, false);

create index if not exists orders_request_id_idx on public.orders (request_id);
create index if not exists orders_request_no_idx on public.orders (request_no);

-- create_order: one file becomes its own one-file request.
drop function if exists public.create_order(uuid, text, text, text, text, integer, integer, text, text);

create or replace function public.create_order(
  p_shop_id uuid, p_customer_name text, p_file_path text, p_file_name text,
  p_mime_type text, p_pages integer, p_copies integer, p_color_mode text, p_sides text
) returns table (id uuid, order_no bigint, status text, created_at timestamptz, request_id uuid, request_no bigint)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_request_no bigint;
  v_request_id uuid;
begin
  if not exists (select 1 from public.shops s where s.id = p_shop_id and s.active) then
    raise exception 'Shop not found or switched off.' using errcode = 'P0001';
  end if;
  if p_customer_name is null or char_length(trim(p_customer_name)) not between 1 and 80 then
    raise exception 'Enter the customer name.' using errcode = 'P0001';
  end if;
  if p_file_path is null or p_file_path !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}\\.(pdf|jpg|png)$') then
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

  v_request_no := nextval('public.request_no_seq');
  v_request_id := gen_random_uuid();

  insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index)
  values (p_shop_id, trim(p_customer_name), p_file_path, p_file_name, p_mime_type, p_pages, p_copies, p_color_mode, p_sides, v_request_id, v_request_no, 1)
  returning * into v_order;

  return query select v_order.id, v_order.order_no, v_order.status, v_order.created_at, v_order.request_id, v_order.request_no;
end;
$$;

-- create_request: one request holding several files.
create or replace function public.create_request(
  p_shop_id uuid, p_customer_name text, p_copies integer, p_color_mode text, p_sides text,
  p_file_paths text[], p_file_names text[], p_mime_types text[], p_pages integer[]
) returns table (id uuid, order_no bigint, request_id uuid, request_no bigint, file_index integer, status text, created_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_request_no bigint;
  v_request_id uuid;
  v_n integer;
  v_i integer;
  v_order public.orders%rowtype;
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

  v_request_no := nextval('public.request_no_seq');
  v_request_id := gen_random_uuid();

  for v_i in 1..v_n loop
    if p_file_paths[v_i] is null or p_file_paths[v_i] !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}\\.(pdf|jpg|png)$') then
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
    insert into public.orders (shop_id, customer_name, file_path, file_name, mime_type, pages, copies, color_mode, sides, request_id, request_no, file_index)
    values (p_shop_id, trim(p_customer_name), p_file_paths[v_i], p_file_names[v_i], p_mime_types[v_i], p_pages[v_i], p_copies, p_color_mode, p_sides, v_request_id, v_request_no, v_i)
    returning * into v_order;
    id := v_order.id;
    order_no := v_order.order_no;
    request_id := v_order.request_id;
    request_no := v_order.request_no;
    file_index := v_order.file_index;
    status := v_order.status;
    created_at := v_order.created_at;
    return next;
  end loop;
end;
$$;

create or replace function public.approve_request(p_request_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_waiting integer; v_claimed integer;
begin
  if not exists (select 1 from public.orders o join public.shops s on s.id=o.shop_id
                 where o.request_id=p_request_id and s.owner_id=auth.uid() and s.active) then
    return false;
  end if;
  select count(*) into v_waiting from public.orders where request_id=p_request_id and status='waiting';
  if v_waiting = 0 then return false; end if;
  select count(*) into v_claimed from public.orders where request_id=p_request_id and claimed_at is not null;
  if v_claimed > 0 then
    update public.orders set status='printing', approved_at=now(), error=null
    where request_id=p_request_id and status='waiting';
    return false;
  end if;
  update public.orders set status='printing', approved_at=now(), error=null
  where request_id=p_request_id and status='waiting';
  return true;
end;
$$;

create or replace function public.deny_request(p_request_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_count integer;
begin
  update public.orders o set status='denied', denied_at=now()
  where o.request_id=p_request_id and o.status='waiting'
    and exists (select 1 from public.shops s where s.id=o.shop_id and s.owner_id=auth.uid() and s.active);
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

create or replace function public.claim_request_for_browser(p_request_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_claimed integer;
begin
  if not exists (select 1 from public.orders o join public.shops s on s.id=o.shop_id
                 where o.request_id=p_request_id and s.owner_id=auth.uid() and s.active) then
    return false;
  end if;
  perform 1 from public.orders where request_id=p_request_id for update;
  select count(*) into v_claimed from public.orders where request_id=p_request_id and claimed_at is not null;
  if v_claimed > 0 then return false; end if;
  if exists (select 1 from public.orders where request_id=p_request_id and status<>'printing') then
    return false;
  end if;
  update public.orders set claimed_at=now() where request_id=p_request_id;
  return true;
end;
$$;

create or replace function public.get_request(p_request_id uuid)
returns table (request_id uuid, request_no bigint, customer_name text, copies integer, color_mode text, sides text, created_at timestamptz, total_pages bigint, file_index integer, file_name text, pages integer, status text, order_id uuid)
language sql stable security definer set search_path = '' as $$
  select o.request_id, o.request_no, o.customer_name, o.copies, o.color_mode, o.sides, o.created_at,
    (select sum(o2.pages) from public.orders o2 where o2.request_id = o.request_id) as total_pages,
    o.file_index, o.file_name, o.pages, o.status, o.id
  from public.orders o
  where o.request_id = p_request_id
  order by o.file_index;
$$;

create or replace function public.claim_order() returns setof public.orders
language plpgsql volatile security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  select o.* into v_order
  from public.orders o
  join public.shops s on s.id = o.shop_id
  where s.owner_id = auth.uid() and s.active
    and o.status = 'printing' and o.claimed_at is null
  order by o.approved_at, o.created_at, o.file_index, o.request_id
  limit 1
  for update of o skip locked;
  if not found then
    return;
  end if;
  update public.orders o set claimed_at = now() where o.id = v_order.id returning o.* into v_order;
  return next v_order;
end;
$$;

-- Grants
revoke all on function public.create_order(uuid, text, text, text, text, integer, integer, text, text) from public;
revoke all on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[]) from public;
revoke all on function public.approve_request(uuid) from public;
revoke all on function public.deny_request(uuid) from public;
revoke all on function public.claim_request_for_browser(uuid) from public;
revoke all on function public.get_request(uuid) from public;

grant execute on function public.create_order(uuid, text, text, text, text, integer, integer, text, text) to anon, authenticated;
grant execute on function public.create_request(uuid, text, integer, text, text, text[], text[], text[], integer[]) to anon, authenticated;
grant execute on function public.approve_request(uuid) to authenticated;
grant execute on function public.deny_request(uuid) to authenticated;
grant execute on function public.claim_request_for_browser(uuid) to authenticated;
grant execute on function public.get_request(uuid) to anon, authenticated;

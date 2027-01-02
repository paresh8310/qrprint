-- 0007_per_file_extras.sql
-- Per-file print settings (page range, note, edited image, ID card mode).
-- Run after 0006_file_decisions.sql.

alter table public.orders
  add column if not exists page_range text,
  add column if not exists print_pages integer not null default 1,
  add column if not exists note text,
  add column if not exists edited_path text,
  add column if not exists is_card boolean not null default false,
  add column if not exists card_front_path text,
  add column if not exists card_back_path text,
  add column if not exists card_crops jsonb;

update public.orders set print_pages = pages where print_pages <> pages;

alter table public.orders drop constraint if exists orders_note_len;
alter table public.orders add constraint orders_note_len check (note is null or char_length(note) <= 300);
alter table public.orders drop constraint if exists orders_page_range_len;
alter table public.orders add constraint orders_page_range_len check (page_range is null or char_length(page_range) <= 200);

-- Count the pages selected by a range like '1-3' or '1-2,5'. Empty or 'all' means all pages.
create or replace function public.page_range_count(p_range text, p_total integer) returns integer
language plpgsql immutable set search_path = '' as $$
declare
  v text := nullif(trim(coalesce(p_range, '')), '');
  v_part text;
  v_a integer;
  v_b integer;
  v_seen integer[] := '{}';
  i integer;
begin
  if p_total is null or p_total < 1 then return 0; end if;
  if v is null or lower(v) = 'all' then return p_total; end if;
  if char_length(v) > 200 or v !~ '^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$' then
    raise exception 'Invalid page range. Use a range like 1-3.' using errcode = 'P0001';
  end if;
  foreach v_part in array regexp_split_to_array(v, ',') loop
    if position('-' in v_part) > 0 then
      v_a := split_part(v_part, '-', 1)::integer;
      v_b := split_part(v_part, '-', 2)::integer;
    else
      v_a := v_part::integer;
      v_b := v_a;
    end if;
    if v_a < 1 or v_b < v_a or v_b > p_total then
      raise exception 'Page range is outside 1 to %.', p_total using errcode = 'P0001';
    end if;
    for i in v_a..v_b loop
      if not (i = any(v_seen)) then v_seen := array_append(v_seen, i); end if;
    end loop;
  end loop;
  if coalesce(array_length(v_seen, 1), 0) = 0 then
    raise exception 'Invalid page range.' using errcode = 'P0001';
  end if;
  return array_length(v_seen, 1);
end;
$$;

-- create_request_v2: one request with per-file settings, notes, edits and card data.
create or replace function public.create_request_v2(
  p_shop_id uuid, p_customer_name text,
  p_copies integer[], p_color_modes text[], p_sides text[],
  p_file_paths text[], p_file_names text[], p_mime_types text[], p_pages integer[],
  p_page_ranges text[], p_notes text[], p_edited_paths text[],
  p_is_cards boolean[], p_card_fronts text[], p_card_backs text[], p_card_crops jsonb[],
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
  v_print integer;
  v_note text;
  v_edited text;
  v_front text;
  v_back text;
begin
  if not exists (select 1 from public.shops s where s.id = p_shop_id and s.active) then
    raise exception 'Shop not found or switched off.' using errcode = 'P0001';
  end if;
  if p_customer_name is null or char_length(trim(p_customer_name)) not between 1 and 80 then
    raise exception 'Enter the customer name.' using errcode = 'P0001';
  end if;
  v_n := coalesce(array_length(p_file_paths, 1), 0);
  if v_n < 1 then raise exception 'No files provided.' using errcode = 'P0001'; end if;
  if v_n > 20 then raise exception 'Maximum 20 files per request.' using errcode = 'P0001'; end if;
  if array_length(p_file_names, 1) is distinct from v_n
    or array_length(p_mime_types, 1) is distinct from v_n
    or array_length(p_pages, 1) is distinct from v_n
    or array_length(p_copies, 1) is distinct from v_n
    or array_length(p_color_modes, 1) is distinct from v_n
    or array_length(p_sides, 1) is distinct from v_n
    or array_length(p_page_ranges, 1) is distinct from v_n
    or array_length(p_notes, 1) is distinct from v_n
    or array_length(p_edited_paths, 1) is distinct from v_n
    or array_length(p_is_cards, 1) is distinct from v_n
    or array_length(p_card_fronts, 1) is distinct from v_n
    or array_length(p_card_backs, 1) is distinct from v_n
    or array_length(p_card_crops, 1) is distinct from v_n then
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
    if p_copies[v_i] is null or p_copies[v_i] not between 1 and 50 then
      raise exception 'Copies must be from 1 to 50.' using errcode = 'P0001';
    end if;
    if p_color_modes[v_i] is null or p_color_modes[v_i] not in ('bw','color') then
      raise exception 'Invalid colour option.' using errcode = 'P0001';
    end if;
    if p_sides[v_i] is null or p_sides[v_i] not in ('single','duplex') then
      raise exception 'Invalid sides option.' using errcode = 'P0001';
    end if;
    if p_page_ranges[v_i] is not null and char_length(p_page_ranges[v_i]) > 200 then
      raise exception 'Page range is too long.' using errcode = 'P0001';
    end if;
    v_print := public.page_range_count(p_page_ranges[v_i], p_pages[v_i]);
    v_note := nullif(trim(coalesce(p_notes[v_i], '')), '');
    if v_note is not null and char_length(v_note) > 300 then
      raise exception 'Note is too long. Maximum 300 characters.' using errcode = 'P0001';
    end if;
    v_edited := nullif(trim(coalesce(p_edited_paths[v_i], '')), '');
    if v_edited is not null and v_edited !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
      raise exception 'Invalid edited file path.' using errcode = 'P0001';
    end if;
    v_front := nullif(trim(coalesce(p_card_fronts[v_i], '')), '');
    v_back := nullif(trim(coalesce(p_card_backs[v_i], '')), '');
    if v_front is not null and v_front !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
      raise exception 'Invalid card file path.' using errcode = 'P0001';
    end if;
    if v_back is not null and v_back !~ ('^' || p_shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
      raise exception 'Invalid card file path.' using errcode = 'P0001';
    end if;
    if coalesce(p_is_cards[v_i], false) then
      if p_pages[v_i] <> 1 or p_mime_types[v_i] <> 'image/jpeg' then
        raise exception 'Card file must be one JPEG page.' using errcode = 'P0001';
      end if;
      if v_front is null or v_back is null then
        raise exception 'Card file needs front and back photos.' using errcode = 'P0001';
      end if;
    end if;
  end loop;

  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = p_shop_id;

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
    v_rate := case when p_color_modes[v_i] = 'color' then v_color else v_bw end;
    v_print := public.page_range_count(p_page_ranges[v_i], p_pages[v_i]);
    v_note := nullif(trim(coalesce(p_notes[v_i], '')), '');
    v_edited := nullif(trim(coalesce(p_edited_paths[v_i], '')), '');
    v_front := nullif(trim(coalesce(p_card_fronts[v_i], '')), '');
    v_back := nullif(trim(coalesce(p_card_backs[v_i], '')), '');
    v_bill := v_print * p_copies[v_i] * v_rate;
    insert into public.orders (
      shop_id, customer_name, file_path, file_name, mime_type, pages, print_pages,
      copies, color_mode, sides, page_range, note, edited_path,
      is_card, card_front_path, card_back_path, card_crops,
      request_id, request_no, file_index, rate_used, bill_amount
    ) values (
      p_shop_id, trim(p_customer_name), p_file_paths[v_i], p_file_names[v_i], p_mime_types[v_i], p_pages[v_i], v_print,
      p_copies[v_i], p_color_modes[v_i], p_sides[v_i], nullif(trim(coalesce(p_page_ranges[v_i], '')), ''), v_note, v_edited,
      coalesce(p_is_cards[v_i], false), v_front, v_back, p_card_crops[v_i],
      v_request_id, v_request_no, v_i, v_rate, v_bill
    ) returning * into v_order;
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

-- Owner changes settings, note, edited image or card crop before approval.
create or replace function public.update_order_settings(
  p_order_id uuid, p_copies integer, p_color_mode text, p_sides text,
  p_page_range text, p_note text, p_edited_path text, p_card_crops jsonb default null
) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_print integer;
  v_rate numeric;
  v_bw numeric;
  v_color numeric;
  v_edited text;
  v_note text;
begin
  if not exists (
    select 1 from public.orders o join public.shops s on s.id = o.shop_id
    where o.id = p_order_id and s.owner_id = auth.uid() and s.active
  ) then
    return false;
  end if;
  select o.* into v_order from public.orders o where o.id = p_order_id for update;
  if not found or v_order.status <> 'waiting' then return false; end if;
  if p_copies is null or p_copies not between 1 and 50 then
    raise exception 'Copies must be from 1 to 50.' using errcode = 'P0001';
  end if;
  if p_color_mode is null or p_color_mode not in ('bw','color') then
    raise exception 'Invalid colour option.' using errcode = 'P0001';
  end if;
  if p_sides is null or p_sides not in ('single','duplex') then
    raise exception 'Invalid sides option.' using errcode = 'P0001';
  end if;
  v_print := public.page_range_count(p_page_range, v_order.pages);
  v_note := nullif(trim(coalesce(p_note, '')), '');
  if v_note is not null and char_length(v_note) > 300 then
    raise exception 'Note is too long. Maximum 300 characters.' using errcode = 'P0001';
  end if;
  v_edited := nullif(trim(coalesce(p_edited_path, '')), '');
  if v_edited is not null and v_edited !~ ('^' || v_order.shop_id::text || '/[0-9a-f-]{36}[.](pdf|jpg|png)$') then
    raise exception 'Invalid edited file path.' using errcode = 'P0001';
  end if;
  select s.rate_bw, s.rate_color into v_bw, v_color from public.shops s where s.id = v_order.shop_id;
  v_rate := case when p_color_mode = 'color' then v_color else v_bw end;

  update public.orders set
    copies = p_copies,
    color_mode = p_color_mode,
    sides = p_sides,
    page_range = nullif(trim(coalesce(p_page_range, '')), ''),
    print_pages = v_print,
    note = v_note,
    edited_path = v_edited,
    card_crops = coalesce(p_card_crops, card_crops),
    rate_used = v_rate,
    bill_amount = v_print * p_copies * v_rate
  where id = p_order_id;
  return true;
end;
$$;

drop function if exists public.get_request(uuid);

create or replace function public.get_request(p_request_id uuid)
returns table (request_id uuid, request_no bigint, customer_name text, copies integer, color_mode text, sides text, created_at timestamptz, total_pages bigint, file_index integer, file_name text, pages integer, print_pages integer, page_range text, note text, is_card boolean, status text, order_id uuid)
language sql stable security definer set search_path = '' as $$
  select o.request_id, o.request_no, o.customer_name, o.copies, o.color_mode, o.sides, o.created_at,
    (select sum(o2.print_pages) from public.orders o2 where o2.request_id = o.request_id) as total_pages,
    o.file_index, o.file_name, o.pages, o.print_pages, o.page_range, o.note, o.is_card, o.status, o.id
  from public.orders o
  where o.request_id = p_request_id
  order by o.file_index;
$$;

-- Grants
revoke all on function public.page_range_count(text, integer) from public;
revoke all on function public.create_request_v2(uuid, text, integer[], text[], text[], text[], text[], text[], integer[], text[], text[], text[], boolean[], text[], text[], jsonb[], text) from public;
revoke all on function public.update_order_settings(uuid, integer, text, text, text, text, text, jsonb) from public;
revoke all on function public.get_request(uuid) from public;

grant execute on function public.page_range_count(text, integer) to anon, authenticated;
grant execute on function public.create_request_v2(uuid, text, integer[], text[], text[], text[], text[], text[], integer[], text[], text[], text[], boolean[], text[], text[], jsonb[], text) to anon, authenticated;
grant execute on function public.update_order_settings(uuid, integer, text, text, text, text, text, jsonb) to authenticated;
grant execute on function public.get_request(uuid) to anon, authenticated;

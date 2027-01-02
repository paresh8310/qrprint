-- 0006_file_decisions.sql
-- Per-file approve and deny for bulk requests.
-- File status already lives on each orders row (one row per file).
-- This adds a per-file browser claim and makes the request-level flow ignore
-- denied, expired and already printed files.

-- Approve all remaining waiting files in a request.
-- Return false when the desktop app already claimed a printing file, so the
-- browser does not print the same file twice.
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
  select count(*) into v_claimed from public.orders
    where request_id=p_request_id and status='printing' and claimed_at is not null;
  update public.orders set status='printing', approved_at=now(), error=null
  where request_id=p_request_id and status='waiting';
  return v_claimed = 0;
end;
$$;

-- Request-level browser claim: claim all approved (printing) files.
-- Denied, expired and printed files do not block the claim.
create or replace function public.claim_request_for_browser(p_request_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_printing integer; v_claimed integer;
begin
  if not exists (select 1 from public.orders o join public.shops s on s.id=o.shop_id
                 where o.request_id=p_request_id and s.owner_id=auth.uid() and s.active) then
    return false;
  end if;
  perform 1 from public.orders where request_id=p_request_id and status='printing' for update;
  select count(*) into v_printing from public.orders where request_id=p_request_id and status='printing';
  if v_printing = 0 then return false; end if;
  select count(*) into v_claimed from public.orders
    where request_id=p_request_id and status='printing' and claimed_at is not null;
  if v_claimed > 0 then return false; end if;
  update public.orders set claimed_at=now() where request_id=p_request_id and status='printing';
  return true;
end;
$$;

-- Per-file browser claim: claim one approved (printing) file.
create or replace function public.claim_order_for_browser(p_order_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  if not exists (
    select 1 from public.orders o join public.shops s on s.id=o.shop_id
    where o.id=p_order_id and s.owner_id=auth.uid() and s.active
  ) then
    return false;
  end if;
  select o.* into v_order from public.orders o where o.id=p_order_id for update;
  if not found then return false; end if;
  if v_order.status <> 'printing' or v_order.claimed_at is not null then
    return false;
  end if;
  update public.orders set claimed_at=now() where id=p_order_id;
  return true;
end;
$$;

-- Grants
revoke all on function public.approve_request(uuid) from public;
revoke all on function public.claim_request_for_browser(uuid) from public;
revoke all on function public.claim_order_for_browser(uuid) from public;
revoke all on function public.approve_order(uuid) from public;
revoke all on function public.deny_order(uuid) from public;

grant execute on function public.approve_request(uuid) to authenticated;
grant execute on function public.claim_request_for_browser(uuid) to authenticated;
grant execute on function public.claim_order_for_browser(uuid) to authenticated;
grant execute on function public.approve_order(uuid) to authenticated;
grant execute on function public.deny_order(uuid) to authenticated;

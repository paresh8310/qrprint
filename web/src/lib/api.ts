import { BUCKET, SUPABASE_KEY, SUPABASE_URL, supabase } from '../supabase'

export type ShopPublic = { id: string; name: string; active: boolean; rate_bw: number; rate_color: number }

export type Shop = {
  id: string
  owner_id: string
  name: string
  address: string
  city: string
  login: string
  active: boolean
  created_at: string
  rate_bw: number
  rate_color: number
}

export type OrderStatus = 'waiting' | 'printing' | 'printed' | 'denied' | 'failed' | 'expired'

export type Order = {
  id: string
  order_no: number
  shop_id: string
  customer_name: string
  file_path: string
  file_name: string
  mime_type: string
  pages: number
  copies: number
  color_mode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  status: OrderStatus
  error: string | null
  created_at: string
  approved_at: string | null
  claimed_at: string | null
  printed_at: string | null
  denied_at: string | null
  file_deleted_at: string | null
  request_id: string
  request_no: number
  file_index: number
  rate_used: number | null
  bill_amount: number | null
}

export type RequestGroup = {
  request_id: string
  request_no: number
  customer_name: string
  copies: number
  color_mode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  created_at: string
  total_pages: number
  total_bill: number
  files: Order[]
}

export type CreatedOrder = {
  id: string
  order_no: number
  status: OrderStatus
  created_at: string
}

// Shops log in with an email or a username. A username maps to <name>@qrprint.app.
export function loginToEmail(login: string): string {
  const value = login.trim().toLowerCase()
  return value.includes('@') ? value : `${value}@qrprint.app`
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function rpcError(error: { message: string }): string {
  return error.message || 'Something went wrong. Please try again.'
}

export async function getShop(shopId: string): Promise<ShopPublic | null> {
  const { data, error } = await supabase.rpc('get_shop', { p_shop_id: shopId })
  if (error) throw new Error(rpcError(error))
  const rows = (data ?? []) as ShopPublic[]
  return rows.length ? rows[0] : null
}

export async function createOrder(input: {
  shopId: string
  customerName: string
  filePath: string
  fileName: string
  mimeType: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
}): Promise<CreatedOrder> {
  const { data, error } = await supabase.rpc('create_order', {
    p_shop_id: input.shopId,
    p_customer_name: input.customerName,
    p_file_path: input.filePath,
    p_file_name: input.fileName,
    p_mime_type: input.mimeType,
    p_pages: input.pages,
    p_copies: input.copies,
    p_color_mode: input.colorMode,
    p_sides: input.sides,
  })
  if (error) throw new Error(rpcError(error))
  const created = ((data ?? []) as CreatedOrder[])[0]
  if (!created) throw new Error('Order was not created. Please try again.')
  return created
}

export async function createRequest(input: {
  shopId: string
  customerName: string
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  files: Array<{ filePath: string; fileName: string; mimeType: string; pages: number }>
}): Promise<Array<{ id: string; order_no: number; request_id: string; request_no: number; file_index: number; status: OrderStatus; created_at: string; rate_used: number; bill_amount: number }>> {
  const { data, error } = await supabase.rpc('create_request', {
    p_shop_id: input.shopId,
    p_customer_name: input.customerName,
    p_copies: input.copies,
    p_color_mode: input.colorMode,
    p_sides: input.sides,
    p_file_paths: input.files.map((f) => f.filePath),
    p_file_names: input.files.map((f) => f.fileName),
    p_mime_types: input.files.map((f) => f.mimeType),
    p_pages: input.files.map((f) => f.pages),
  })
  if (error) throw new Error(rpcError(error))
  return (data ?? []) as Array<{ id: string; order_no: number; request_id: string; request_no: number; file_index: number; status: OrderStatus; created_at: string; rate_used: number; bill_amount: number }>
}

export async function approveRequest(requestId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('approve_request', { p_request_id: requestId })
  if (error) throw new Error(rpcError(error))
  return Boolean(data)
}

export async function denyRequest(requestId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('deny_request', { p_request_id: requestId })
  if (error) throw new Error(rpcError(error))
  return Boolean(data)
}

export async function claimRequestForBrowser(requestId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('claim_request_for_browser', { p_request_id: requestId })
  if (error) throw new Error(rpcError(error))
  return Boolean(data)
}

export async function getRequest(requestId: string): Promise<Array<{
  request_id: string
  request_no: number
  customer_name: string
  copies: number
  color_mode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  created_at: string
  total_pages: number
  file_index: number
  file_name: string
  pages: number
  status: OrderStatus
  order_id: string
  bill_amount: number | null
  rate_used: number | null
}> | null> {
  const { data, error } = await supabase.rpc('get_request', { p_request_id: requestId })
  if (error) throw new Error(rpcError(error))
  const rows = (data ?? []) as Array<{
    request_id: string
    request_no: number
    customer_name: string
    copies: number
    color_mode: 'bw' | 'color'
    sides: 'single' | 'duplex'
    created_at: string
    total_pages: number
    file_index: number
    file_name: string
    pages: number
    status: OrderStatus
    order_id: string
    bill_amount: number | null
    rate_used: number | null
  }>
  return rows.length ? rows : null
}

export async function finishOrder(orderId: string, result: 'printed' | 'cancelled' | 'failed', error?: string | null): Promise<boolean> {
  const { data, error: e } = await supabase.rpc('finish_order', { p_order_id: orderId, p_result: result, p_error: error ?? null })
  if (e) throw new Error(rpcError(e))
  return Boolean(data)
}

export async function getOrder(
  orderId: string,
): Promise<{ order_no: number; status: OrderStatus } | null> {
  const { data, error } = await supabase.rpc('get_order', { p_order_id: orderId })
  if (error) throw new Error(rpcError(error))
  const rows = (data ?? []) as { order_no: number; status: OrderStatus }[]
  return rows.length ? rows[0] : null
}

export async function myShop(): Promise<Shop | null> {
  const { data: userData } = await supabase.auth.getUser()
  if (!userData.user) return null
  const { data, error } = await supabase
    .from('shops')
    .select('*')
    .eq('owner_id', userData.user.id)
    .maybeSingle()
  if (error) throw new Error(rpcError(error))
  return (data as Shop | null) ?? null
}

export async function updateShopRates(rate_bw: number, rate_color: number): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('update_shop_rates', { p_rate_bw: rate_bw, p_rate_color: rate_color })
  if (error) throw new Error(rpcError(error))
  return { ok: Boolean(data), error: undefined }
}

export async function listOrders(shopId: string): Promise<Order[]> {
  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('shop_id', shopId)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) throw new Error(rpcError(error))
  return (data ?? []) as Order[]
}

export async function approveOrder(orderId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('approve_order', { p_order_id: orderId })
  if (error) throw new Error(rpcError(error))
  return Boolean(data)
}

export async function denyOrder(orderId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('deny_order', { p_order_id: orderId })
  if (error) throw new Error(rpcError(error))
  return Boolean(data)
}

// Short-lived signed link for a private file (60 seconds).
export async function openFile(filePath: string): Promise<string> {
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(filePath, 60)
  if (error || !data) throw new Error(error ? rpcError(error) : 'Could not open the file.')
  return data.signedUrl
}

// Remove the file from storage, then mark the order record.
export async function deleteOrderFile(orderId: string, filePath: string): Promise<void> {
  const { error } = await supabase.storage.from(BUCKET).remove([filePath])
  if (error) return
  await supabase.rpc('mark_file_deleted', { p_order_id: orderId })
}

export async function adminCall<T>(payload: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY },
    body: JSON.stringify(payload),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error((body as { error?: string }).error || `Request failed (${res.status})`)
  }
  return body as T
}

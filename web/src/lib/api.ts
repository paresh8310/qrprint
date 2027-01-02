import { BUCKET, SUPABASE_KEY, SUPABASE_URL, supabase } from '../supabase'
import { recordTiming } from './metrics'

export type ShopPublic = {
  id: string
  name: string
  active: boolean
  rate_bw: number
  rate_color: number
  collect_payment: boolean
  upi_id: string | null
  upi_owner_name: string | null
  upi_qr_path: string | null
  upi_amount_editable: boolean
  is_open: boolean
  open_time: string | null
  close_time: string | null
  closed_message: string | null
}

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
  collect_payment: boolean
  upi_id: string | null
  upi_owner_name: string | null
  upi_qr_path: string | null
  upi_amount_editable: boolean
  is_open: boolean
  open_time: string | null
  close_time: string | null
  closed_message: string | null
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
  page_range: string | null
  print_pages: number
  note: string | null
  edited_path: string | null
  is_card: boolean
  card_front_path: string | null
  card_back_path: string | null
  card_crops: { front: { x: number; y: number; w: number; h: number; rotate: number; angle: number }; back: { x: number; y: number; w: number; h: number; rotate: number; angle: number } } | null
  paid: boolean
  paid_at: string | null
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

export type TodayStats = {
  requests: number
  pages: number
  bill: number
}

export type DashboardData = {
  orders: Order[]
  total: number
  today: TodayStats
}

const REQUEST_TIMEOUT_MS = 15000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Request timed out. Check your connection and try again.')),
      ms,
    )
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// All API calls get a timeout and a timing sample for the P95 counter.
async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now()
  try {
    return await withTimeout(Promise.resolve().then(run), REQUEST_TIMEOUT_MS)
  } finally {
    recordTiming(name, performance.now() - start)
  }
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

export function getShop(shopId: string): Promise<ShopPublic | null> {
  return timed('get_shop', async () => {
    const { data, error } = await supabase.rpc('get_shop', { p_shop_id: shopId })
    if (error) throw new Error(rpcError(error))
    const rows = (data ?? []) as ShopPublic[]
    return rows.length ? rows[0] : null
  })
}

export function createOrder(input: {
  shopId: string
  customerName: string
  filePath: string
  fileName: string
  mimeType: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  idempotencyKey?: string
}): Promise<CreatedOrder> {
  return timed('create_order', async () => {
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
      p_idempotency_key: input.idempotencyKey ?? null,
    })
    if (error) throw new Error(rpcError(error))
    const created = ((data ?? []) as CreatedOrder[])[0]
    if (!created) throw new Error('Order was not created. Please try again.')
    return created
  })
}

export type RequestFileInput = {
  filePath: string
  fileName: string
  mimeType: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  pageRange: string
  note: string
  editedPath: string | null
  isCard: boolean
  cardFrontPath: string | null
  cardBackPath: string | null
  cardCrops: unknown
}

export function createRequest(input: {
  shopId: string
  customerName: string
  files: RequestFileInput[]
  idempotencyKey?: string
}): Promise<Array<{ id: string; order_no: number; request_id: string; request_no: number; file_index: number; status: OrderStatus; created_at: string; rate_used: number; bill_amount: number }>> {
  return timed('create_request', async () => {
    const { data, error } = await supabase.rpc('create_request_v2', {
      p_shop_id: input.shopId,
      p_customer_name: input.customerName,
      p_copies: input.files.map((f) => f.copies),
      p_color_modes: input.files.map((f) => f.colorMode),
      p_sides: input.files.map((f) => f.sides),
      p_file_paths: input.files.map((f) => f.filePath),
      p_file_names: input.files.map((f) => f.fileName),
      p_mime_types: input.files.map((f) => f.mimeType),
      p_pages: input.files.map((f) => f.pages),
      p_page_ranges: input.files.map((f) => f.pageRange || null),
      p_notes: input.files.map((f) => f.note || null),
      p_edited_paths: input.files.map((f) => f.editedPath),
      p_is_cards: input.files.map((f) => f.isCard),
      p_card_fronts: input.files.map((f) => f.cardFrontPath),
      p_card_backs: input.files.map((f) => f.cardBackPath),
      p_card_crops: input.files.map((f) => f.cardCrops),
      p_idempotency_key: input.idempotencyKey ?? null,
    })
    if (error) throw new Error(rpcError(error))
    return (data ?? []) as Array<{ id: string; order_no: number; request_id: string; request_no: number; file_index: number; status: OrderStatus; created_at: string; rate_used: number; bill_amount: number }>
  })
}

// Owner changes per-file settings, note, edited image or card crop before approval.
export function updateOrderSettings(input: {
  orderId: string
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  pageRange: string
  note: string
  editedPath: string | null
  cardCrops?: unknown
}): Promise<boolean> {
  return timed('update_order_settings', async () => {
    const { data, error } = await supabase.rpc('update_order_settings', {
      p_order_id: input.orderId,
      p_copies: input.copies,
      p_color_mode: input.colorMode,
      p_sides: input.sides,
      p_page_range: input.pageRange || null,
      p_note: input.note || null,
      p_edited_path: input.editedPath,
      p_card_crops: input.cardCrops ?? null,
    })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function approveRequest(requestId: string): Promise<boolean> {
  return timed('approve_request', async () => {
    const { data, error } = await supabase.rpc('approve_request', { p_request_id: requestId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function denyRequest(requestId: string): Promise<boolean> {
  return timed('deny_request', async () => {
    const { data, error } = await supabase.rpc('deny_request', { p_request_id: requestId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function claimRequestForBrowser(requestId: string): Promise<boolean> {
  return timed('claim_request_for_browser', async () => {
    const { data, error } = await supabase.rpc('claim_request_for_browser', { p_request_id: requestId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function claimOrderForBrowser(orderId: string): Promise<boolean> {
  return timed('claim_order_for_browser', async () => {
    const { data, error } = await supabase.rpc('claim_order_for_browser', { p_order_id: orderId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function getRequest(requestId: string): Promise<Array<{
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
  print_pages: number
  page_range: string | null
  note: string | null
  is_card: boolean
  status: OrderStatus
  order_id: string
  bill_amount: number | null
  rate_used: number | null
  paid: boolean
  paid_at: string | null
}> | null> {
  return timed('get_request', async () => {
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
      print_pages: number
      page_range: string | null
      note: string | null
      is_card: boolean
      status: OrderStatus
      order_id: string
      bill_amount: number | null
      rate_used: number | null
      paid: boolean
      paid_at: string | null
    }>
    return rows.length ? rows : null
  })
}

export function finishOrder(orderId: string, result: 'printed' | 'cancelled' | 'failed', error?: string | null): Promise<boolean> {
  return timed('finish_order', async () => {
    const { data, error: e } = await supabase.rpc('finish_order', { p_order_id: orderId, p_result: result, p_error: error ?? null })
    if (e) throw new Error(rpcError(e))
    return Boolean(data)
  })
}

// Finish all files of a request in one RPC call.
export function finishRequest(requestId: string, result: 'printed' | 'cancelled' | 'failed', error?: string | null): Promise<boolean> {
  return timed('finish_request', async () => {
    const { data, error: e } = await supabase.rpc('finish_request', { p_request_id: requestId, p_result: result, p_error: error ?? null })
    if (e) throw new Error(rpcError(e))
    return Array.isArray(data) && data.length > 0
  })
}

export function getOrder(
  orderId: string,
): Promise<{ order_no: number; status: OrderStatus } | null> {
  return timed('get_order', async () => {
    const { data, error } = await supabase.rpc('get_order', { p_order_id: orderId })
    if (error) throw new Error(rpcError(error))
    const rows = (data ?? []) as { order_no: number; status: OrderStatus }[]
    return rows.length ? rows[0] : null
  })
}

export function myShop(): Promise<Shop | null> {
  return timed('my_shop', async () => {
    const { data: userData } = await supabase.auth.getUser()
    if (!userData.user) return null
    const { data, error } = await supabase
      .from('shops')
      .select('*')
      .eq('owner_id', userData.user.id)
      .maybeSingle()
    if (error) throw new Error(rpcError(error))
    return (data as Shop | null) ?? null
  })
}

export function updateShopRates(rate_bw: number, rate_color: number): Promise<{ ok: boolean; error?: string }> {
  return timed('update_shop_rates', async () => {
    const { data, error } = await supabase.rpc('update_shop_rates', { p_rate_bw: rate_bw, p_rate_color: rate_color })
    if (error) throw new Error(rpcError(error))
    return { ok: Boolean(data), error: undefined }
  })
}

export function updateShopPaymentSettings(input: {
  collectPayment: boolean
  upiId: string | null
  upiOwnerName: string | null
  upiQrPath: string | null
  upiAmountEditable: boolean
}): Promise<boolean> {
  return timed('update_shop_payment_settings', async () => {
    const { data, error } = await supabase.rpc('update_shop_payment_settings', {
      p_collect_payment: input.collectPayment,
      p_upi_id: input.upiId,
      p_upi_owner_name: input.upiOwnerName,
      p_upi_qr_path: input.upiQrPath,
      p_upi_amount_editable: input.upiAmountEditable,
    })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function updateShopHours(input: {
  isOpen: boolean
  openTime: string | null
  closeTime: string | null
  closedMessage: string | null
}): Promise<boolean> {
  return timed('update_shop_hours', async () => {
    const { data, error } = await supabase.rpc('update_shop_hours', {
      p_is_open: input.isOpen,
      p_open_time: input.openTime,
      p_close_time: input.closeTime,
      p_closed_message: input.closedMessage,
    })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function setPaymentStatus(requestId: string, paid: boolean): Promise<boolean> {
  return timed('set_payment_status', async () => {
    const { data, error } = await supabase.rpc('set_payment_status', { p_request_id: requestId, p_paid: paid })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

// Dashboard page in one RPC call: one page of requests, total count and today stats.
export function getDashboard(input: {
  shopId: string
  search: string
  limit: number
  offset: number
  dayStart: string
}): Promise<DashboardData> {
  return timed('shop_dashboard', async () => {
    const { data, error } = await supabase.rpc('shop_dashboard', {
      p_shop_id: input.shopId,
      p_search: input.search || null,
      p_limit: input.limit,
      p_offset: input.offset,
      p_day_start: input.dayStart,
    })
    if (error) throw new Error(rpcError(error))
    const raw = (data ?? {}) as Partial<DashboardData>
    return {
      orders: Array.isArray(raw.orders) ? raw.orders : [],
      total: Number(raw.total) || 0,
      today: {
        requests: Number(raw.today?.requests) || 0,
        pages: Number(raw.today?.pages) || 0,
        bill: Number(raw.today?.bill) || 0,
      },
    }
  })
}

export function listOrders(shopId: string): Promise<Order[]> {
  return timed('list_orders', async () => {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('shop_id', shopId)
      .order('created_at', { ascending: false })
      .limit(100)
    if (error) throw new Error(rpcError(error))
    return (data ?? []) as Order[]
  })
}

export function approveOrder(orderId: string): Promise<boolean> {
  return timed('approve_order', async () => {
    const { data, error } = await supabase.rpc('approve_order', { p_order_id: orderId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

export function denyOrder(orderId: string): Promise<boolean> {
  return timed('deny_order', async () => {
    const { data, error } = await supabase.rpc('deny_order', { p_order_id: orderId })
    if (error) throw new Error(rpcError(error))
    return Boolean(data)
  })
}

// Short-lived signed link for a private file (60 seconds).
export function openFile(filePath: string): Promise<string> {
  return timed('signed_url', async () => {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(filePath, 120)
    if (error || !data) throw new Error(error ? rpcError(error) : 'Could not open the file.')
    return data.signedUrl
  })
}

// Get signed links for many files in one storage call (no per-file loop).
export function openFiles(paths: string[]): Promise<Map<string, string>> {
  return timed('signed_urls', async () => {
    const result = new Map<string, string>()
    if (paths.length === 0) return result
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(paths, 120)
    if (error || !data) throw new Error(error ? rpcError(error) : 'Could not open the files.')
    for (const item of data) {
      if (item.path && item.signedUrl) result.set(item.path, item.signedUrl)
    }
    return result
  })
}

// All storage paths that belong to one order (original, edited image, card photos).
export function orderStoragePaths(o: Pick<Order, 'file_path' | 'edited_path' | 'card_front_path' | 'card_back_path'>): string[] {
  return [...new Set([o.file_path, o.edited_path, o.card_front_path, o.card_back_path].filter((p): p is string => Boolean(p)))]
}

// Remove all files of an order from storage, then mark the order record.
export async function deleteOrderFile(orderId: string, filePaths: string[]): Promise<void> {
  const paths = [...new Set(filePaths.filter(Boolean))]
  if (paths.length) {
    const { error } = await supabase.storage.from(BUCKET).remove(paths)
    if (error) return
  }
  await supabase.rpc('mark_file_deleted', { p_order_id: orderId })
}

// Delete all files of a request in one storage call and mark them in one RPC.
export function deleteRequestFiles(requestId: string, filePaths: string[]): Promise<void> {
  return timed('delete_request_files', async () => {
    const paths = filePaths.filter(Boolean)
    if (paths.length) {
      const { error } = await supabase.storage.from(BUCKET).remove(paths)
      if (error) return
    }
    await supabase.rpc('mark_request_files_deleted', { p_request_id: requestId })
  })
}

export function adminCall<T>(payload: Record<string, unknown>): Promise<T> {
  return timed('admin', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const res = await fetch(`${SUPABASE_URL}/functions/v1/admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error((body as { error?: string }).error || `Request failed (${res.status})`)
      }
      return body as T
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw new Error('Request timed out. Please try again.')
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  })
}
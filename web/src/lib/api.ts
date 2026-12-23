import { supabase } from '../supabase'

export type ShopInfo = {
  id: string
  name: string
  price_bw_paise: number
  price_color_paise: number
}

export type OrderRow = {
  id: string
  order_no: number
  shop_id: string
  file_path: string
  file_name: string
  mime_type: string
  pages: number
  copies: number
  color_mode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  amount_paise: number
  status: 'paid' | 'printing' | 'printed' | 'failed'
  error: string | null
  created_at: string
  printed_at: string | null
}

export type OrderStatus = 'paid' | 'printing' | 'printed' | 'failed'

export type CreatedOrder = {
  id: string
  order_no: number
  amount_paise: number
  status: OrderStatus
  created_at: string
}

export function formatRupees(paise: number): string {
  const rupees = paise / 100
  return `₹${Number.isInteger(rupees) ? rupees : rupees.toFixed(2)}`
}

export function rpcErrorMessage(error: { message: string }): string {
  return error.message || 'Something went wrong. Please try again.'
}

export async function getShop(shopId: string): Promise<ShopInfo | null> {
  const { data, error } = await supabase.rpc('print_get_shop', { p_shop_id: shopId })
  if (error) throw new Error(rpcErrorMessage(error))
  const rows = (data ?? []) as ShopInfo[]
  return rows.length ? rows[0] : null
}

export async function getOrderStatus(orderId: string): Promise<{ order_no: number; status: OrderStatus } | null> {
  const { data, error } = await supabase.rpc('print_get_order', { p_order_id: orderId })
  if (error) throw new Error(rpcErrorMessage(error))
  const rows = (data ?? []) as { order_no: number; status: OrderStatus }[]
  return rows.length ? rows[0] : null
}

export async function listOrders(shopId: string, deviceKey: string): Promise<OrderRow[]> {
  const { data, error } = await supabase.rpc('print_owner_list_orders', {
    p_shop_id: shopId,
    p_device_key: deviceKey,
  })
  if (error) throw new Error(rpcErrorMessage(error))
  return (data ?? []) as OrderRow[]
}

export async function setPrices(
  shopId: string,
  deviceKey: string,
  bwPaise: number,
  colorPaise: number,
): Promise<void> {
  const { error } = await supabase.rpc('print_owner_set_prices', {
    p_shop_id: shopId,
    p_device_key: deviceKey,
    p_price_bw_paise: bwPaise,
    p_price_color_paise: colorPaise,
  })
  if (error) throw new Error(rpcErrorMessage(error))
}

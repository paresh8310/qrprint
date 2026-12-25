import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string

if (!url || !key) {
  throw new Error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY.')
}

export const supabase = createClient(url, key)
export const SUPABASE_URL = url
export const SUPABASE_KEY = key
export const BUCKET = 'print-files'
export const MAX_FILE_BYTES = 10 * 1024 * 1024

// Permanent link for a shop. The QR code encodes only this link.
export const shopLink = (shopId: string) => {
  const base = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '')
  return `${window.location.origin}${base}/#/shop/${shopId}`
}

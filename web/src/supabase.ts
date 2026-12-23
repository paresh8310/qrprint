import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string

if (!url || !key) {
  throw new Error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY.')
}

export const supabase = createClient(url, key)
export const DEMO_SHOP_ID = (import.meta.env.VITE_SHOP_ID as string | undefined) ?? ''
export const BUCKET = 'print-files'
export const MAX_FILE_BYTES = 10 * 1024 * 1024

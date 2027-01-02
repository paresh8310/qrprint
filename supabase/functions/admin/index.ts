import { createClient } from 'npm:@supabase/supabase-js@2'

// Admin edge function. Only the app owner uses it from #/admin.
// Secrets (set in Supabase project secrets): ADMIN_USERNAME, ADMIN_PASSWORD.
// The service-role key is provided by Supabase at runtime and never reaches the browser.

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-request-id',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// Simple per-instance rate limit. Supabase may run several instances, so this
// is a first guard, not a hard global limit.
const hits = new Map<string, number[]>()
function rateLimited(ip: string, max: number, windowMs = 60000): boolean {
  const now = Date.now()
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs)
  if (list.length >= max) {
    hits.set(ip, list)
    return true
  }
  list.push(now)
  hits.set(ip, list)
  return false
}

function logEvent(level: string, event: string, requestId: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, requestId, ...fields }))
}

function json(body: unknown, status = 200, requestId = '') {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'x-request-id': requestId },
  })
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function toEmail(login: string) {
  const value = login.trim().toLowerCase()
  return value.includes('@') ? value : `${value}@qrprint.app`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const requestId = req.headers.get('x-request-id') || crypto.randomUUID()
  const started = Date.now()
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  try {
    if (rateLimited(ip, 30)) {
      logEvent('warn', 'rate_limited', requestId, { ip })
      return new Response(JSON.stringify({ error: 'Too many requests. Please wait a minute.' }), {
        status: 429,
        headers: { ...cors, 'Content-Type': 'application/json', 'x-request-id': requestId, 'Retry-After': '60' },
      })
    }
    const body = await req.json()
    const adminUser = Deno.env.get('ADMIN_USERNAME') ?? ''
    const adminPass = Deno.env.get('ADMIN_PASSWORD') ?? ''
    if (
      !adminUser ||
      !adminPass ||
      !safeEqual(String(body.username ?? ''), adminUser) ||
      !safeEqual(String(body.password ?? ''), adminPass)
    ) {
      logEvent('warn', 'admin_login_failed', requestId, { ip })
      return json({ error: 'Wrong admin username or password.' }, 401, requestId)
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } },
    )

    const action = String(body.action ?? '')

    if (action === 'list') {
      const { data, error } = await admin
        .from('shops')
        .select('*')
        .order('created_at', { ascending: false })
      if (error) return json({ error: error.message }, 400, requestId)
      return json({ shops: data }, 200, requestId)
    }

    if (action === 'create') {
      const name = String(body.name ?? '').trim()
      const address = String(body.address ?? '').trim()
      const city = String(body.city ?? '').trim()
      const login = String(body.login ?? '').trim().toLowerCase()
      const shopPassword = String(body.new_password ?? '')
      if (name.length < 1 || name.length > 80) {
        return json({ error: 'Enter a shop name (1 to 80 characters).' }, 400, requestId)
      }
      if (address.length > 200 || city.length > 80) {
        return json({ error: 'Address or city is too long.' }, 400, requestId)
      }
      if (!/^[a-z0-9._-]+(@[a-z0-9.-]+\.[a-z]{2,})?$/.test(login)) {
        return json({ error: 'Login must be a username (letters, numbers, . _ -) or an email.' }, 400, requestId)
      }
      if (shopPassword.length < 6) {
        return json({ error: 'Password must be at least 6 characters.' }, 400, requestId)
      }
      const { data: created, error: userError } = await admin.auth.admin.createUser({
        email: toEmail(login),
        password: shopPassword,
        email_confirm: true,
      })
      if (userError) {
        const message = /already|registered|exists/i.test(userError.message)
          ? 'This login already exists. Use another login.'
          : userError.message
        return json({ error: message }, 400, requestId)
      }
      const { data: shop, error: shopError } = await admin
        .from('shops')
        .insert({ owner_id: created.user.id, name, address, city, login })
        .select()
        .single()
      if (shopError) {
        await admin.auth.admin.deleteUser(created.user.id)
        return json({ error: shopError.message }, 400, requestId)
      }
      logEvent('info', 'shop_created', requestId, { shop_id: shop.id })
      return json({ shop }, 200, requestId)
    }

    const shopId = String(body.shop_id ?? '')
    const { data: shop } = await admin
      .from('shops')
      .select('id, owner_id')
      .eq('id', shopId)
      .maybeSingle()
    if (!shop) return json({ error: 'Shop not found.' }, 404, requestId)

    if (action === 'reset_password') {
      const newPassword = String(body.new_password ?? '')
      if (newPassword.length < 6) {
        return json({ error: 'Password must be at least 6 characters.' }, 400, requestId)
      }
      const { error } = await admin.auth.admin.updateUserById(shop.owner_id, {
        password: newPassword,
      })
      if (error) return json({ error: error.message }, 400, requestId)
      logEvent('info', 'shop_password_reset', requestId, { shop_id: shop.id })
      return json({ ok: true }, 200, requestId)
    }

    if (action === 'set_active') {
      const active = Boolean(body.active)
      const { error: updateError } = await admin.from('shops').update({ active }).eq('id', shop.id)
      if (updateError) return json({ error: updateError.message }, 400, requestId)
      const { error: banError } = await admin.auth.admin.updateUserById(shop.owner_id, {
        ban_duration: active ? 'none' : '876000h',
      })
      if (banError) return json({ error: banError.message }, 400, requestId)
      logEvent('info', 'shop_active_changed', requestId, { shop_id: shop.id, active })
      return json({ ok: true }, 200, requestId)
    }

    if (action === 'delete') {
      // Read all file paths in pages so large shops do not stop at the row cap.
      const paths: string[] = []
      const pageSize = 1000
      for (let from = 0; ; from += pageSize) {
        const { data: orders, error: ordersError } = await admin
          .from('orders')
          .select('file_path')
          .eq('shop_id', shop.id)
          .order('order_no', { ascending: true })
          .range(from, from + pageSize - 1)
        if (ordersError) return json({ error: ordersError.message }, 400, requestId)
        if (!orders || orders.length === 0) break
        for (const o of orders) if (o.file_path) paths.push(o.file_path)
        if (orders.length < pageSize) break
      }
      for (let i = 0; i < paths.length; i += 100) {
        const { error: removeError } = await admin.storage.from('print-files').remove(paths.slice(i, i + 100))
        if (removeError) {
          logEvent('error', 'shop_files_remove_failed', requestId, { shop_id: shop.id, message: removeError.message })
          return json({ error: 'Could not delete shop files. Try again.' }, 500, requestId)
        }
      }
      const { error: deleteError } = await admin.from('shops').delete().eq('id', shop.id)
      if (deleteError) return json({ error: deleteError.message }, 400, requestId)
      const { error: userError } = await admin.auth.admin.deleteUser(shop.owner_id)
      if (userError) return json({ error: userError.message }, 400, requestId)
      logEvent('info', 'shop_deleted', requestId, { shop_id: shop.id })
      return json({ ok: true }, 200, requestId)
    }

    return json({ error: 'Unknown action.' }, 400, requestId)
  } catch (e) {
    logEvent('error', 'admin_error', requestId, { message: e instanceof Error ? e.message : String(e), ms: Date.now() - started })
    return json({ error: e instanceof Error ? e.message : String(e) }, 500, requestId)
  }
})

import { createClient } from 'npm:@supabase/supabase-js@2'

// Cleanup edge function. Called by pg_cron every 10 minutes, or by hand:
//   curl -X POST <project>/functions/v1/cleanup -H "x-cleanup-key: <CLEANUP_KEY>"
// It deletes files that are printed, denied or older than 24 hours, marks the
// order record with file_deleted_at, expires old waiting/printing orders,
// removes old idempotency keys, and writes the daily backup (first run = full,
// later runs = orders from the last 26 hours).

const jsonHeaders = { 'Content-Type': 'application/json' }
const BACKUP_PAGE = 1000
const DELETE_BATCH = 200
const MAX_DELETE_BATCHES = 10
const REMOVE_CHUNK = 100

function logEvent(level: string, event: string, requestId: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, requestId, ...fields }))
}

const hits = new Map<string, number[]>()
function rateLimited(ip: string, max: number, windowMs = 60000): boolean {
  const now = Date.now()
  if (hits.size > 1000) {
    for (const [key, list] of hits) {
      if (!list.some((t) => now - t < windowMs)) hits.delete(key)
    }
  }
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs)
  if (list.length >= max) {
    hits.set(ip, list)
    return true
  }
  list.push(now)
  hits.set(ip, list)
  return false
}

type AdminClient = ReturnType<typeof createClient>

// Daily backup in the private backups bucket.
// The first run backs up all orders. Later runs back up orders from the last
// 26 hours in small NDJSON parts, so backup size grows with daily orders only.
async function runBackup(supabase: AdminClient, requestId: string): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10)
  const marker = `qrprint-${day}.done`
  const { data: doneList } = await supabase.storage.from('backups').list('', { search: marker, limit: 1 })
  if (doneList && doneList.some((f) => f.name === marker)) return false

  const { data: anyBackups } = await supabase.storage.from('backups').list('', { limit: 1 })
  const firstRun = !anyBackups || anyBackups.length === 0
  const since = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString()

  const { data: shops, error: shopsError } = await supabase.from('shops').select('*')
  if (shopsError) throw shopsError
  const shopsName = `qrprint-${day}-shops.json`
  const { error: shopsUploadError } = await supabase.storage
    .from('backups')
    .upload(shopsName, new Blob([JSON.stringify({ created_at: new Date().toISOString(), shops: shops ?? [] })], { type: 'application/json' }), {
      upsert: true,
      contentType: 'application/json',
    })
  if (shopsUploadError) throw shopsUploadError

  let part = 0
  let totalOrders = 0
  let from = 0
  while (true) {
    let query = supabase.from('orders').select('*').order('order_no', { ascending: true }).range(from, from + BACKUP_PAGE - 1)
    if (!firstRun) query = query.gte('created_at', since)
    const { data: rows, error } = await query
    if (error) throw error
    if (!rows || rows.length === 0) break
    part += 1
    const name = `qrprint-${day}-orders-${String(part).padStart(4, '0')}.ndjson`
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
    const { error: uploadError } = await supabase.storage
      .from('backups')
      .upload(name, new Blob([body], { type: 'application/x-ndjson' }), {
        upsert: true,
        contentType: 'application/x-ndjson',
      })
    if (uploadError) throw uploadError
    totalOrders += rows.length
    if (rows.length < BACKUP_PAGE) break
    from += BACKUP_PAGE
  }

  const meta = {
    created_at: new Date().toISOString(),
    mode: firstRun ? 'full' : 'daily',
    since: firstRun ? null : since,
    shops: (shops ?? []).length,
    orders: totalOrders,
    parts: part,
  }
  const { error: markerError } = await supabase.storage
    .from('backups')
    .upload(marker, new Blob([JSON.stringify(meta)], { type: 'application/json' }), {
      upsert: true,
      contentType: 'application/json',
    })
  if (markerError) throw markerError
  logEvent('info', 'backup_written', requestId, meta)
  return true
}

Deno.serve(async (req) => {
  const requestId = req.headers.get('x-request-id') || crypto.randomUUID()
  const started = Date.now()
  const key = Deno.env.get('CLEANUP_KEY') ?? ''
  if (!key || req.headers.get('x-cleanup-key') !== key) {
    logEvent('warn', 'cleanup_forbidden', requestId)
    return new Response(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: { ...jsonHeaders, 'x-request-id': requestId },
    })
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'cron'
  if (rateLimited(ip, 120)) {
    logEvent('warn', 'rate_limited', requestId, { ip })
    return new Response(JSON.stringify({ error: 'Too many requests.' }), {
      status: 429,
      headers: { ...jsonHeaders, 'x-request-id': requestId },
    })
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } },
    )
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    // Old idempotency keys are not needed after 7 days.
    const { error: keyError } = await supabase
      .from('idempotency_keys')
      .delete()
      .lt('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())
    if (keyError) logEvent('error', 'idempotency_cleanup_failed', requestId, { message: keyError.message })

    let deleted = 0
    let expiredCount = 0
    for (let batch = 0; batch < MAX_DELETE_BATCHES; batch++) {
      const [{ data: done, error: doneError }, { data: old, error: oldError }] = await Promise.all([
        supabase
          .from('orders')
          .select('id, file_path, edited_path, card_front_path, card_back_path, status')
          .in('status', ['printed', 'denied', 'expired'])
          .is('file_deleted_at', null)
          .order('id', { ascending: true })
          .limit(DELETE_BATCH),
        supabase
          .from('orders')
          .select('id, file_path, edited_path, card_front_path, card_back_path, status')
          .lt('created_at', cutoff)
          .is('file_deleted_at', null)
          .order('id', { ascending: true })
          .limit(DELETE_BATCH),
      ])
      if (doneError || oldError) {
        const message = (doneError || oldError)!.message
        logEvent('error', 'cleanup_select_failed', requestId, { message })
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: { ...jsonHeaders, 'x-request-id': requestId },
        })
      }

      const byId = new Map<string, { id: string; file_path: string; edited_path: string | null; card_front_path: string | null; card_back_path: string | null; status: string }>()
      for (const row of done ?? []) byId.set(row.id, row)
      for (const row of old ?? []) byId.set(row.id, row)
      const rows = [...byId.values()]
      if (rows.length === 0) break

      const paths = rows.flatMap((r) => [r.file_path, r.edited_path, r.card_front_path, r.card_back_path].filter((p): p is string => Boolean(p)))
      for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
        const { error: removeError } = await supabase.storage.from('print-files').remove(paths.slice(i, i + REMOVE_CHUNK))
        if (removeError) {
          logEvent('error', 'cleanup_remove_failed', requestId, { message: removeError.message })
          return new Response(JSON.stringify({ error: removeError.message }), {
            status: 500,
            headers: { ...jsonHeaders, 'x-request-id': requestId },
          })
        }
      }

      const ids = rows.map((r) => r.id)
      const { error: markError } = await supabase
        .from('orders')
        .update({ file_deleted_at: new Date().toISOString() })
        .in('id', ids)
      if (markError) {
        logEvent('error', 'cleanup_mark_failed', requestId, { message: markError.message })
        return new Response(JSON.stringify({ error: markError.message }), {
          status: 500,
          headers: { ...jsonHeaders, 'x-request-id': requestId },
        })
      }
      const expired = rows
        .filter((r) => r.status === 'waiting' || r.status === 'printing')
        .map((r) => r.id)
      if (expired.length) {
        const { error: expireError } = await supabase.from('orders').update({ status: 'expired' }).in('id', expired)
        if (expireError) logEvent('error', 'cleanup_expire_failed', requestId, { message: expireError.message })
      }
      deleted += rows.length
      expiredCount += expired.length
      if (rows.length < DELETE_BATCH) break
    }

    const backup = await runBackup(supabase, requestId).catch((e) => {
      logEvent('error', 'backup_error', requestId, { message: e instanceof Error ? e.message : String(e) })
      return false
    })

    logEvent('info', 'cleanup_done', requestId, { deleted, expired: expiredCount, backup, ms: Date.now() - started })
    return new Response(JSON.stringify({ deleted, expired: expiredCount, backup }), {
      headers: { ...jsonHeaders, 'x-request-id': requestId },
    })
  } catch (e) {
    logEvent('error', 'cleanup_error', requestId, { message: e instanceof Error ? e.message : String(e) })
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), {
      status: 500,
      headers: { ...jsonHeaders, 'x-request-id': requestId },
    })
  }
})

import { createClient } from 'npm:@supabase/supabase-js@2'

// Cleanup edge function. Called by pg_cron every 10 minutes, or by hand:
//   curl -X POST <project>/functions/v1/cleanup -H "x-cleanup-key: <CLEANUP_KEY>"
// It deletes files that are printed, denied or older than 24 hours, marks the
// order record with file_deleted_at, expires old waiting/printing orders,
// removes old idempotency keys, and writes one daily backup JSON file.

const jsonHeaders = { 'Content-Type': 'application/json' }

function logEvent(level: string, event: string, requestId: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, requestId, ...fields }))
}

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

type AdminClient = ReturnType<typeof createClient>

// One JSON backup per day in the private backups bucket.
async function runBackup(supabase: AdminClient, requestId: string): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10)
  const name = `qrprint-${day}.json`
  const { data: existing } = await supabase.storage.from('backups').list('', { search: name, limit: 1 })
  if (existing && existing.some((f) => f.name === name)) return false
  const [{ data: shops }, { data: orders }] = await Promise.all([
    supabase.from('shops').select('*'),
    supabase.from('orders').select('*'),
  ])
  const payload = JSON.stringify({
    created_at: new Date().toISOString(),
    shops: shops ?? [],
    orders: orders ?? [],
  })
  const { error } = await supabase.storage
    .from('backups')
    .upload(name, new Blob([payload], { type: 'application/json' }), {
      upsert: true,
      contentType: 'application/json',
    })
  if (error) {
    logEvent('error', 'backup_failed', requestId, { message: error.message })
    return false
  }
  logEvent('info', 'backup_written', requestId, { name, shops: (shops ?? []).length, orders: (orders ?? []).length })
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

    const [{ data: done }, { data: old }] = await Promise.all([
      supabase
        .from('orders')
        .select('id, file_path, status')
        .in('status', ['printed', 'denied', 'expired'])
        .is('file_deleted_at', null)
        .limit(100),
      supabase
        .from('orders')
        .select('id, file_path, status')
        .lt('created_at', cutoff)
        .is('file_deleted_at', null)
        .limit(100),
    ])

    const byId = new Map<string, { id: string; file_path: string; status: string }>()
    for (const row of done ?? []) byId.set(row.id, row)
    for (const row of old ?? []) byId.set(row.id, row)
    const rows = [...byId.values()]

    // Old idempotency keys are not needed after 7 days.
    await supabase
      .from('idempotency_keys')
      .delete()
      .lt('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())

    let deleted = 0
    let expiredCount = 0
    if (rows.length > 0) {
      const paths = rows.map((r) => r.file_path).filter(Boolean)
      const { error: removeError } = await supabase.storage.from('print-files').remove(paths)
      if (removeError) {
        logEvent('error', 'cleanup_remove_failed', requestId, { message: removeError.message })
        return new Response(JSON.stringify({ error: removeError.message }), {
          status: 500,
          headers: { ...jsonHeaders, 'x-request-id': requestId },
        })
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
        await supabase.from('orders').update({ status: 'expired' }).in('id', expired)
      }
      deleted = rows.length
      expiredCount = expired.length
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

import { createClient } from 'npm:@supabase/supabase-js@2'

// Cleanup edge function. Called by pg_cron every 10 minutes, or by hand:
//   curl -X POST <project>/functions/v1/cleanup -H "x-cleanup-key: <CLEANUP_KEY>"
// It deletes files that are printed, denied or older than 24 hours, marks the
// order record with file_deleted_at, and expires old waiting/printing orders.

const jsonHeaders = { 'Content-Type': 'application/json' }

Deno.serve(async (req) => {
  const key = Deno.env.get('CLEANUP_KEY') ?? ''
  if (!key || req.headers.get('x-cleanup-key') !== key) {
    return new Response(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: jsonHeaders,
    })
  }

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
  if (rows.length === 0) {
    return new Response(JSON.stringify({ deleted: 0, expired: 0 }), { headers: jsonHeaders })
  }

  const paths = rows.map((r) => r.file_path).filter(Boolean)
  const { error: removeError } = await supabase.storage.from('print-files').remove(paths)
  if (removeError) {
    return new Response(JSON.stringify({ error: removeError.message }), {
      status: 500,
      headers: jsonHeaders,
    })
  }

  const ids = rows.map((r) => r.id)
  const { error: markError } = await supabase
    .from('orders')
    .update({ file_deleted_at: new Date().toISOString() })
    .in('id', ids)
  if (markError) {
    return new Response(JSON.stringify({ error: markError.message }), {
      status: 500,
      headers: jsonHeaders,
    })
  }
  const expired = rows
    .filter((r) => r.status === 'waiting' || r.status === 'printing')
    .map((r) => r.id)
  if (expired.length) {
    await supabase.from('orders').update({ status: 'expired' }).in('id', expired)
  }

  return new Response(JSON.stringify({ deleted: rows.length, expired: expired.length }), {
    headers: jsonHeaders,
  })
})

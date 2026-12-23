// Small Supabase REST helper. No dependencies, so it also runs in plain Node for tests.

async function rpc(config, fn, args) {
  const base = String(config.supabaseUrl || '').replace(/\/+$/, '')
  const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: config.anonKey,
      Authorization: `Bearer ${config.anonKey}`,
    },
    body: JSON.stringify(args || {}),
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (!res.ok) {
    const msg =
      (body && (body.message || body.error_description || body.hint)) ||
      `Request failed (${res.status})`
    throw new Error(msg)
  }
  return body
}

function publicFileUrl(config, filePath) {
  const base = String(config.supabaseUrl || '').replace(/\/+$/, '')
  const encoded = String(filePath)
    .split('/')
    .map(encodeURIComponent)
    .join('/')
  return `${base}/storage/v1/object/public/print-files/${encoded}`
}

module.exports = { rpc, publicFileUrl }

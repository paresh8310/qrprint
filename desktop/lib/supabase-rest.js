// Small Supabase REST helper. No dependencies, so it also runs in plain Node for tests.

function baseUrl(config) {
  return String(config.supabaseUrl || '').replace(/\/+$/, '')
}

function toEmail(login) {
  const value = String(login || '').trim().toLowerCase()
  return value.includes('@') ? value : `${value}@qrprint.app`
}

function headers(config, token) {
  const auth = token || config.anonKey
  return {
    apikey: config.anonKey,
    Authorization: `Bearer ${auth}`,
  }
}

async function parse(res) {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function signIn(config) {
  const res = await fetch(`${baseUrl(config)}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { ...headers(config), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: toEmail(config.login), password: config.password }),
    signal: AbortSignal.timeout(15000),
  })
  const body = await parse(res)
  if (!res.ok) {
    const msg =
      (body && (body.error_description || body.msg || body.message)) || 'Shop login failed.'
    throw new Error(msg)
  }
  return {
    token: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  }
}

async function rpc(config, token, fn, args) {
  const res = await fetch(`${baseUrl(config)}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { ...headers(config, token), 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout(15000),
  })
  const body = await parse(res)
  if (!res.ok) {
    const msg =
      (body && (body.message || body.error_description || body.hint)) ||
      `Request failed (${res.status})`
    throw new Error(msg)
  }
  return body
}

async function getOwnShop(config, token) {
  const res = await fetch(`${baseUrl(config)}/rest/v1/shops?select=id,name,active`, {
    headers: headers(config, token),
    signal: AbortSignal.timeout(15000),
  })
  const body = await parse(res)
  if (!res.ok) throw new Error((body && body.message) || `Request failed (${res.status})`)
  return Array.isArray(body) && body.length ? body[0] : null
}

async function listOrders(config, token) {
  const res = await fetch(
    `${baseUrl(config)}/rest/v1/orders?select=*&order=created_at.desc&limit=30`,
    { headers: headers(config, token), signal: AbortSignal.timeout(15000) },
  )
  const body = await parse(res)
  if (!res.ok) throw new Error((body && body.message) || `Request failed (${res.status})`)
  return Array.isArray(body) ? body : []
}

function encodePath(filePath) {
  return String(filePath)
    .split('/')
    .map(encodeURIComponent)
    .join('/')
}

// Short-lived signed link for a private file.
async function signedFileUrl(config, token, filePath) {
  const res = await fetch(
    `${baseUrl(config)}/storage/v1/object/sign/print-files/${encodePath(filePath)}`,
    {
      method: 'POST',
      headers: { ...headers(config, token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: 120 }),
      signal: AbortSignal.timeout(15000),
    },
  )
  const body = await parse(res)
  if (!res.ok || !body || !body.signedURL) {
    const msg =
      (body && (body.message || body.error)) || `Could not get a signed link (${res.status})`
    throw new Error(msg)
  }
  const url = body.signedURL
  return url.startsWith('http') ? url : `${baseUrl(config)}/storage/v1${url}`
}

async function deleteFile(config, token, filePath) {
  const res = await fetch(
    `${baseUrl(config)}/storage/v1/object/print-files/${encodePath(filePath)}`,
    {
      method: 'DELETE',
      headers: headers(config, token),
      signal: AbortSignal.timeout(15000),
    },
  )
  return res.ok || res.status === 404
}

module.exports = { signIn, rpc, getOwnShop, listOrders, signedFileUrl, deleteFile }

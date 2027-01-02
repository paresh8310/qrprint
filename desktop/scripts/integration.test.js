// Integration tests for the desktop REST helper and order worker.
// They start a local mock HTTP server that speaks the same paths as Supabase.
// Run: node --test desktop/scripts/integration.test.js

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const rest = require('../lib/supabase-rest')
const { OrderWorker } = require('../lib/worker')

function startServer() {
  const calls = []
  let claimCalls = 0

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        body = {}
      }
      calls.push({ method: req.method, path: url.pathname, body })

      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(data))
      }

      if (req.method === 'POST' && url.pathname === '/auth/v1/token') {
        return send(200, { access_token: 'tok-1', expires_in: 3600 })
      }
      if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/claim_order') {
        claimCalls += 1
        if (claimCalls === 1) {
          return send(200, [
            {
              id: 'ord-1',
              order_no: 7,
              request_no: 3,
              file_index: 1,
              file_name: 'notes.pdf',
              file_path: 'shop-1/file.pdf',
              mime_type: 'application/pdf',
              pages: 2,
              copies: 2,
              color_mode: 'bw',
              sides: 'duplex',
              status: 'printing',
            },
          ])
        }
        return send(200, [])
      }
      if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/finish_order') {
        return send(200, true)
      }
      if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/mark_file_deleted') {
        return send(200, true)
      }
      if (req.method === 'POST' && url.pathname === '/rest/v1/shops') {
        return send(200, [{ id: 'shop-1', name: 'Test Shop', active: true }])
      }
      if (req.method === 'GET' && url.pathname === '/rest/v1/shops') {
        return send(200, [{ id: 'shop-1', name: 'Test Shop', active: true }])
      }
      if (req.method === 'GET' && url.pathname === '/rest/v1/orders') {
        return send(200, [{ id: 'ord-1', status: 'printed' }])
      }
      if (req.method === 'POST' && url.pathname.startsWith('/storage/v1/object/sign/')) {
        return send(200, { signedURL: '/file/test.pdf' })
      }
      if (req.method === 'GET' && url.pathname === '/storage/v1/file/test.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' })
        return res.end(Buffer.from('PDFDATA'))
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/storage/v1/object/')) {
        res.writeHead(200)
        return res.end()
      }
      return send(404, { message: 'not found' })
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        server,
        calls,
        config: {
          supabaseUrl: `http://127.0.0.1:${port}`,
          anonKey: 'anon',
          login: 'shop',
          password: 'secret1',
        },
      })
    })
  })
}

test('rest helper signs in, reads shop and lists orders', async () => {
  const { server, calls, config } = await startServer()
  try {
    const session = await rest.signIn(config)
    assert.equal(session.token, 'tok-1')
    const token = session.token
    const shop = await rest.getOwnShop(config, token)
    assert.equal(shop.name, 'Test Shop')
    const orders = await rest.listOrders(config, token)
    assert.equal(orders.length, 1)
    assert.ok(calls.some((c) => c.path === '/auth/v1/token'))
  } finally {
    server.close()
  }
})

test('worker claims an approved order, prints it and deletes the file', async () => {
  const { server, calls, config } = await startServer()
  const seen = []
  try {
    const worker = new OrderWorker(
      { ...config, dryRun: false },
      async (tempFile, order) => {
        seen.push({ tempFile, order })
        return { ok: true }
      },
      () => {},
    )
    const results = await worker.tick()
    assert.equal(results.length, 1)
    assert.equal(results[0].ok, true)
    assert.equal(seen[0].order.copies, 2)
    assert.equal(seen[0].order.pages, 2)
    assert.ok(calls.some((c) => c.path === '/rest/v1/rpc/finish_order'))
    assert.ok(calls.some((c) => c.path === '/rest/v1/rpc/mark_file_deleted'))
    assert.ok(calls.some((c) => c.method === 'DELETE'))
  } finally {
    server.close()
  }
})

import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { shopLink, supabase } from '../supabase'
import {
  approveOrder,
  deleteOrderFile,
  denyOrder,
  errorText,
  listOrders,
  myShop,
  openFile,
  type Order,
  type OrderStatus,
  type Shop,
} from '../lib/api'

const STATUS_LABEL: Record<OrderStatus, string> = {
  waiting: 'Waiting',
  printing: 'Approved - printing',
  printed: 'Printed',
  denied: 'Denied',
  failed: 'Print failed',
  expired: 'Expired',
}

function orderTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function canOpen(o: Order): boolean {
  return !o.file_deleted_at && ['waiting', 'printing', 'failed'].includes(o.status)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }
    return map[c]
  })
}

export default function Dashboard() {
  const [shop, setShop] = useState<Shop | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [qr, setQr] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')

  useEffect(() => {
    let alive = true
    async function start() {
      const { data } = await supabase.auth.getSession()
      if (!data.session) {
        window.location.hash = '#/login'
        return
      }
      try {
        const s = await myShop()
        if (!alive) return
        if (!s || !s.active) {
          await supabase.auth.signOut()
          window.location.hash = '#/login'
          return
        }
        const dataUrl = await QRCode.toDataURL(shopLink(s.id), { width: 720, margin: 2 })
        if (!alive) return
        setShop(s)
        setQr(dataUrl)
        setOrders(await listOrders(s.id))
      } catch (err) {
        if (alive) setError(errorText(err))
      } finally {
        if (alive) setLoading(false)
      }
    }
    start()
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!shop) return
    let alive = true
    const timer = window.setInterval(async () => {
      try {
        const list = await listOrders(shop.id)
        if (alive) setOrders(list)
      } catch {
        // Keep the last list if the network blips.
      }
    }, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [shop])

  async function refresh() {
    if (shop) setOrders(await listOrders(shop.id))
  }

  async function onApprove(o: Order) {
    setError('')
    setNotice('')
    setBusyId(o.id)
    try {
      const ok = await approveOrder(o.id)
      if (!ok) throw new Error('This order changed. Refresh and try again.')
      setNotice(`Order #${o.order_no} approved. Confirm the print in the dialog on the shop computer.`)
      await refresh()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onDeny(o: Order) {
    setError('')
    setNotice('')
    setBusyId(o.id)
    try {
      const ok = await denyOrder(o.id)
      if (!ok) throw new Error('This order changed. Refresh and try again.')
      await deleteOrderFile(o.id, o.file_path)
      setNotice(`Order #${o.order_no} denied and the file was removed.`)
      await refresh()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onOpen(o: Order) {
    setError('')
    try {
      window.open(await openFile(o.file_path), '_blank', 'noopener')
    } catch (err) {
      setError(errorText(err))
    }
  }

  function printQr() {
    if (!shop || !qr) return
    const w = window.open('', '_blank', 'width=720,height=960')
    if (!w) return
    const name = escapeHtml(shop.name)
    w.document.write(
      '<!doctype html><html><head><meta charset="utf-8"><title>' +
        name +
        ' - QR</title><style>' +
        'body{font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#14211f}' +
        'h1{font-size:40px;margin:0 0 8px}p{font-size:22px;color:#5b6b68;margin:0}' +
        'img{width:420px;max-width:100%;margin:28px auto;display:block}' +
        'small{font-size:13px;color:#5b6b68;word-break:break-all}' +
        '</style></head><body><h1>' +
        name +
        '</h1><p>Scan to upload and print</p><img src="' +
        qr +
        '" alt="QR code"><small>' +
        escapeHtml(shopLink(shop.id)) +
        '</small><script>window.onload=function(){window.print()}</script></body></html>',
    )
    w.document.close()
  }

  async function signOut() {
    await supabase.auth.signOut()
    window.location.hash = '#/login'
  }

  if (loading) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="muted">Loading...</p>
        </div>
      </main>
    )
  }

  if (!shop) {
    return (
      <main className="page">
        <div className="wrap">
          {error && <p className="alert error">{error}</p>}
          <a className="btn secondary" href="#/login">
            Go to login
          </a>
        </div>
      </main>
    )
  }

  const link = shopLink(shop.id)
  const downloadName = `${shop.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-qr.png`

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">Shop dashboard</p>
        <h1>{shop.name}</h1>
        <p className="muted">
          {[shop.address, shop.city].filter(Boolean).join(', ') || 'Permanent shop link and orders'}
        </p>

        {error && <p className="alert error">{error}</p>}
        {notice && <p className="alert ok">{notice}</p>}

        <section className="card poster">
          <h2>Counter QR code</h2>
          <p className="muted">This QR is permanent. It keeps working when orders change.</p>
          {qr && <img className="qr" src={qr} alt={`QR code for ${shop.name}`} />}
          <p className="small muted link-text">{link}</p>
          <div className="row">
            <a className="btn secondary" href={qr} download={downloadName}>
              Download QR
            </a>
            <button className="btn secondary" type="button" onClick={printQr}>
              Print QR
            </button>
          </div>
        </section>

        <section className="card">
          <h2>Orders</h2>
          <p className="muted small">Refreshes by itself every 3 seconds.</p>
          {orders.length === 0 ? (
            <p className="muted">No orders yet. Share your QR code with customers.</p>
          ) : (
            <ul className="order-list">
              {orders.map((o) => (
                <li className="order-item" key={o.id}>
                  <div className="order-top">
                    <b>#{o.order_no}</b>
                    <span className={`badge ${o.status}`}>{STATUS_LABEL[o.status]}</span>
                  </div>
                  <div className="order-meta">
                    <b>{o.customer_name}</b>
                  </div>
                  <div className="order-meta">{o.file_name}</div>
                  <div className="order-meta">
                    {o.pages} {o.pages === 1 ? 'page' : 'pages'} × {o.copies}{' '}
                    {o.copies === 1 ? 'copy' : 'copies'} ·{' '}
                    {o.color_mode === 'color' ? 'Colour' : 'Black and white'} ·{' '}
                    {o.sides === 'duplex' ? 'Both sides' : 'One side'}
                  </div>
                  <div className="order-meta">{orderTime(o.created_at)}</div>
                  {o.error && (
                    <div className="order-meta error-text">Print error: {o.error}</div>
                  )}
                  <div className="order-actions">
                    {canOpen(o) && (
                      <button
                        className="btn secondary small-btn"
                        type="button"
                        onClick={() => onOpen(o)}
                      >
                        Open file
                      </button>
                    )}
                    {o.status === 'waiting' && (
                      <>
                        <button
                          className="btn small-btn"
                          type="button"
                          disabled={busyId === o.id}
                          onClick={() => onApprove(o)}
                        >
                          Approve
                        </button>
                        <button
                          className="btn danger small-btn"
                          type="button"
                          disabled={busyId === o.id}
                          onClick={() => onDeny(o)}
                        >
                          Deny
                        </button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="row">
          <a className="btn secondary" href="#/">
            Home
          </a>
          <button className="btn secondary" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
    </main>
  )
}

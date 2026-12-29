import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { shopLink, supabase } from '../supabase'
import { approveRequest, claimRequestForBrowser, getShop, getRequests, setShopRates, type Order, type RequestGroup, type Shop, type ShopPublic } from '../api'
import { Link } from '../router'

function billForOrder(o: Order, rateBw: number, rateColor: number): number {
  if (o.bill_amount != null) return Number(o.bill_amount)
  const rate = o.color ? rateColor : rateBw
  return (o.pages || 0) * (o.copies || 1) * rate
}

export default function Dashboard() {
  const [shop, setShop] = useState<Shop | null>(null)
  const [qr, setQr] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')
  const [requests, setRequests] = useState<RequestGroup[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string>('')
  const [ratesBw, setRatesBw] = useState('2')
  const [ratesColor, setRatesColor] = useState('5')
  const [ratesSaving, setRatesSaving] = useState(false)
  const [rateError, setRateError] = useState('')
  const aliveRef = useRef(true)

  const rateBw = Number(ratesBw) || 0
  const rateColor = Number(ratesColor) || 0

  useEffect(() => {
    aliveRef.current = true
    const alive = true
    ;(async () => {
      try {
        const s = await getShop()
        if (!alive) return
        const dataUrl = await QRCode.toDataURL(shopLink(s.id), { width: 720, margin: 2 })
        if (!alive) return
        setShop(s)
        setQr(dataUrl)
        setRatesBw(String(s.rate_bw ?? 2))
        setRatesColor(String(s.rate_color ?? 5))
      } catch (e: any) {
        if (!alive) return
        setError(e?.message || 'Could not load shop')
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (!shop) return
    let alive = true
    const tick = async () => {
      try {
        const list = await getRequests()
        if (alive) setRequests(list)
      } catch {
        // Keep the last list if the network blips.
      }
    }
    tick()
    const id = setInterval(tick, 3000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [shop])

  const todayGroups = useMemo(() => {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    return requests.filter(g => new Date(g.created_at) >= start)
  }, [requests])

  const approvedToday = useMemo(() => todayGroups.filter(g => g.status === 'printed' || g.status === 'approved'), [todayGroups])
  const todayRequests = todayGroups.length
  const todayPages = approvedToday.reduce((s, g) => s + g.total_pages, 0)
  const todayCollection = approvedToday.reduce((s, g) => s + g.total_bill, 0)

  const printRequest = (g: RequestGroup) => {
    const w = window.open('', '_blank')
    if (!w) return
    const files = g.orders.map(o => ({
      name: o.file_name,
      pages: o.pages,
      copies: o.copies,
      color: o.color,
      sides: o.sides,
      bill: billForOrder(o, rateBw, rateColor)
    }))
    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Print - ${g.id}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 20px; color: #111; }
    h1 { font-size: 18px; margin: 0 0 12px; }
    .meta { color: #555; font-size: 13px; margin-bottom: 16px; }
    .file { border: 1px solid #ddd; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
    .file h2 { font-size: 15px; margin: 0 0 6px; }
    .row { display: flex; justify-content: space-between; font-size: 13px; }
    .total { font-weight: 700; margin-top: 8px; text-align: right; }
    @media print { body { margin: 0; } }
  </style>
</head>
<body>
  <h1>Print job #${g.id.slice(0, 8)}</h1>
  <div class="meta">${g.total_pages} pages · ${g.copies} copies · ${g.color ? 'Colour' : 'B/W'} · ${g.sides === 'duplex' ? 'Both sides' : 'One side'}</div>
  ${files.map(f => `<div class="file"><h2>${f.name}</h2><div class="row"><span>${f.pages} pages × ${f.copies} copies</span><span>₹${f.bill.toFixed(2)}</span></div></div>`).join('')}
  <div class="total">Total: ₹${g.total_bill.toFixed(2)}</div>
  <script>window.onload = () => { setTimeout(() => window.print(), 400) }</script>
</body>
</html>`
    w.document.write(html)
    w.document.close()
  }

  const approve = async (g: RequestGroup) => {
    setBusy(g.id)
    try {
      await approveRequest(g.id)
      const list = await getRequests()
      setRequests(list)
      setNotice('Approved. Print view opened.')
      printRequest(g)
    } catch (e: any) {
      setError(e?.message || 'Could not approve')
    } finally {
      setBusy(null)
    }
  }

  const deny = async (g: RequestGroup) => {
    setBusy(g.id)
    try {
      await claimRequestForBrowser(g.id)
      const list = await getRequests()
      setRequests(list)
      setNotice('Request denied and files removed.')
    } catch (e: any) {
      setError(e?.message || 'Could not deny')
    } finally {
      setBusy(null)
    }
  }

  const saveRates = async () => {
    setRatesSaving(true)
    setRateError('')
    try {
      await setShopRates(Number(ratesBw), Number(ratesColor))
      setNotice('Rates saved successfully.')
    } catch (e: any) {
      setRateError(e?.message || 'Could not save rates')
    } finally {
      setRatesSaving(false)
    }
  }

  if (loading) return <div className="card"><p className="muted">Loading shop…</p></div>
  if (error && !shop) return <div className="card"><p className="error">{error}</p></div>
  if (!shop) return <div className="card"><p className="muted">No shop found.</p></div>

  return (
    <div className="grid">
      <section className="card hero-card">
        <div className="hero-row">
          <div>
            <h1>{shop.name}</h1>
            <p className="muted">Dashboard · manage requests and QR</p>
          </div>
          <div className="pill">Shop ID: {shop.id.slice(0, 8)}</div>
        </div>
      </section>

      <section className="card">
        <h2>Today</h2>
        <div className="today-strip">
          <div className="today-item"><span className="today-label">Requests</span><span className="today-value">{todayRequests}</span></div>
          <div className="today-item"><span className="today-label">Pages</span><span className="today-value">{todayPages}</span></div>
          <div className="today-item"><span className="today-label">Collection</span><span className="today-value">₹{todayCollection.toFixed(2)}</span></div>
        </div>
      </section>

      <section className="card">
        <h2>Shop rates</h2>
        <p className="muted small">Per page pricing used for new orders.</p>
        <div className="rates-row">
          <label className="rate-field">
            <span>B/W (₹/page)</span>
            <input type="number" min="0" step="0.5" value={ratesBw} onChange={e => setRatesBw(e.target.value)} />
          </label>
          <label className="rate-field">
            <span>Colour (₹/page)</span>
            <input type="number" min="0" step="0.5" value={ratesColor} onChange={e => setRatesColor(e.target.value)} />
          </label>
          <button className="btn btn-primary" onClick={saveRates} disabled={ratesSaving}>{ratesSaving ? 'Saving…' : 'Save rates'}</button>
        </div>
        {rateError && <p className="error small">{rateError}</p>}
      </section>

      <section className="card">
        <h2>QR code</h2>
        <p className="muted small">Customers scan this to open your shop page.</p>
        {qr && <img src={qr} alt="Shop QR code" className="qr-img" />}
        <div className="qr-actions">
          <a className="btn btn-secondary" href={qr} download={`qr-${shop.id}.png`}>Download QR</a>
          <button className="btn btn-secondary" onClick={() => window.print()}>Print QR</button>
        </div>
        <p className="muted small">Shop link: <code>{shopLink(shop.id)}</code></p>
      </section>

      <section className="card">
        <h2>Pending requests</h2>
        {requests.filter(g => g.status === 'pending').length === 0 && <p className="muted">No pending requests.</p>}
        {requests.filter(g => g.status === 'pending').map(g => (
          <div key={g.id} className="request-card">
            <div className="request-head">
              <span className="request-id">#{g.id.slice(0, 8)}</span>
              <span className="status-badge status-pending">Pending</span>
            </div>
            <div className="request-meta">
              <span>{g.total_pages} pages</span>
              <span>{g.copies} copies</span>
              <span>{g.color ? 'Colour' : 'B/W'}</span>
              <span>{g.sides === 'duplex' ? 'Both sides' : 'One side'}</span>
            </div>
            <div className="order-meta">
              <b style={{ color: 'var(--brand)' }}>Bill: ₹{g.total_bill}</b>
            </div>
            <div className="order-meta">{new Date(g.created_at).toLocaleString()}</div>
            <div className="request-actions">
              <button className="btn btn-primary" onClick={() => approve(g)} disabled={busy === g.id}>{busy === g.id ? 'Working…' : 'Approve & Print'}</button>
              <button className="btn btn-danger" onClick={() => deny(g)} disabled={busy === g.id}>Deny</button>
            </div>
          </div>
        ))}
      </section>

      <section className="card">
        <h2>Recent requests</h2>
        {requests.filter(g => g.status !== 'pending').length === 0 && <p className="muted">No recent requests.</p>}
        {requests.filter(g => g.status !== 'pending').map(g => (
          <div key={g.id} className="request-card">
            <div className="request-head">
              <span className="request-id">#{g.id.slice(0, 8)}</span>
              <span className={`status-badge status-${g.status}`}>{g.status}</span>
            </div>
            <div className="request-meta">
              <span>{g.total_pages} pages</span>
              <span>{g.copies} copies</span>
              <span>{g.color ? 'Colour' : 'B/W'}</span>
              <span>{g.sides === 'duplex' ? 'Both sides' : 'One side'}</span>
            </div>
            <div className="order-meta">
              <b style={{ color: 'var(--brand)' }}>Bill: ₹{g.total_bill}</b>
            </div>
            <div className="order-meta">{new Date(g.created_at).toLocaleString()}</div>
          </div>
        ))}
      </section>
    </div>
  )
}

import { useEffect, useState, type FormEvent } from 'react'
import {
  formatRupees,
  getShop,
  listOrders,
  setPrices,
  type OrderRow,
  type ShopInfo,
} from '../lib/api'

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function orderTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function isToday(iso: string): boolean {
  const d = new Date(iso)
  const now = new Date()
  return (
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  )
}

export default function Owner({ initialShopId, initialKey }: { initialShopId: string; initialKey: string }) {
  const [shopId, setShopId] = useState(
    initialShopId || localStorage.getItem('qrprint_owner_shop') || '',
  )
  const [deviceKey, setDeviceKey] = useState(
    initialKey || sessionStorage.getItem('qrprint_owner_key') || '',
  )
  const [authed, setAuthed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [shop, setShop] = useState<ShopInfo | null>(null)
  const [orders, setOrders] = useState<OrderRow[]>([])
  const [error, setError] = useState('')
  const [bwRupees, setBwRupees] = useState('')
  const [colorRupees, setColorRupees] = useState('')
  const [priceMsg, setPriceMsg] = useState('')

  async function open(e: FormEvent) {
    e.preventDefault()
    setError('')
    setPriceMsg('')
    setLoading(true)
    const id = shopId.trim()
    const key = deviceKey.trim()
    try {
      const s = await getShop(id)
      if (!s) throw new Error('Shop not found. Check the shop ID.')
      await listOrders(id, key)
      localStorage.setItem('qrprint_owner_shop', id)
      sessionStorage.setItem('qrprint_owner_key', key)
      setBwRupees(String(s.price_bw_paise / 100))
      setColorRupees(String(s.price_color_paise / 100))
      setShop(s)
      setAuthed(true)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!authed) return
    const id = shopId.trim()
    const key = deviceKey.trim()
    let alive = true
    const load = async () => {
      try {
        const list = await listOrders(id, key)
        if (alive) setOrders(list)
      } catch {
        // Keep the last list if the network blips.
      }
    }
    load()
    const timer = window.setInterval(load, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [authed, shopId, deviceKey])

  async function savePrices(e: FormEvent) {
    e.preventDefault()
    setError('')
    setPriceMsg('')
    const bw = Math.round(Number(bwRupees) * 100)
    const color = Math.round(Number(colorRupees) * 100)
    if (
      !Number.isFinite(bw) ||
      !Number.isFinite(color) ||
      bw < 0 ||
      color < 0 ||
      bw > 100000 ||
      color > 100000
    ) {
      setError('Enter prices from 0 to 1000 rupees.')
      return
    }
    try {
      await setPrices(shopId.trim(), deviceKey.trim(), bw, color)
      const s = await getShop(shopId.trim())
      if (s) setShop(s)
      setPriceMsg('Prices saved. New orders use these prices.')
    } catch (err) {
      setError(errorText(err))
    }
  }

  function signOut() {
    sessionStorage.removeItem('qrprint_owner_key')
    setAuthed(false)
    setOrders([])
    setShop(null)
  }

  if (!authed || !shop) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">Shop owner</p>
          <h1>Orders dashboard</h1>
          <p className="muted">Enter the shop ID and device key from your desktop app setup.</p>

          {error && <p className="alert error">{error}</p>}

          <form className="card" onSubmit={open}>
            <div className="field">
              <label htmlFor="shop-id">Shop ID</label>
              <input
                id="shop-id"
                type="text"
                value={shopId}
                onChange={(e) => setShopId(e.target.value)}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                autoComplete="off"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="device-key">Device key</label>
              <input
                id="device-key"
                type="password"
                value={deviceKey}
                onChange={(e) => setDeviceKey(e.target.value)}
                autoComplete="off"
                required
              />
            </div>
            <button className="btn" type="submit" disabled={loading}>
              {loading ? 'Checking...' : 'Open dashboard'}
            </button>
          </form>

          <p className="small muted footer-link">
            <a href="#/">Back to home</a>
          </p>
        </div>
      </main>
    )
  }

  const todayOrders = orders.filter((o) => isToday(o.created_at))
  const todayEarn = todayOrders
    .filter((o) => o.status !== 'failed')
    .reduce((sum, o) => sum + o.amount_paise, 0)
  const waiting = orders.filter((o) => o.status === 'paid' || o.status === 'printing').length
  const shopUrl = `${window.location.origin}${window.location.pathname}#/shop/${shop.id}`

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">Shop owner</p>
        <h1>{shop.name}</h1>
        <p className="muted">
          Customer page: <a href={`#/shop/${shop.id}`}>{shopUrl}</a>
        </p>

        {error && <p className="alert error">{error}</p>}

        <div className="stats">
          <div className="stat">
            <b>{todayOrders.length}</b>
            <span>Orders today</span>
          </div>
          <div className="stat">
            <b>{formatRupees(todayEarn)}</b>
            <span>Demo earnings today</span>
          </div>
          <div className="stat">
            <b>{waiting}</b>
            <span>Waiting to print</span>
          </div>
          <div className="stat">
            <b>{orders.length}</b>
            <span>Orders in last 100</span>
          </div>
        </div>

        <form className="card" onSubmit={savePrices}>
          <h2>Price per page</h2>
          <p className="muted small">In rupees. Applies to new orders.</p>
          <div className="row">
            <div className="field">
              <label htmlFor="price-bw">Black and white</label>
              <input
                id="price-bw"
                type="number"
                min="0"
                max="1000"
                step="0.5"
                value={bwRupees}
                onChange={(e) => setBwRupees(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="price-color">Colour</label>
              <input
                id="price-color"
                type="number"
                min="0"
                max="1000"
                step="0.5"
                value={colorRupees}
                onChange={(e) => setColorRupees(e.target.value)}
                required
              />
            </div>
          </div>
          {priceMsg && <p className="alert ok">{priceMsg}</p>}
          <button className="btn secondary" type="submit">
            Save prices
          </button>
        </form>

        <section className="card">
          <h2>Orders</h2>
          <p className="muted small">Refreshes by itself every 3 seconds.</p>
          {orders.length === 0 ? (
            <p className="muted">No orders yet. Open the customer page and pay for a test file.</p>
          ) : (
            <ul className="order-list">
              {orders.map((o) => (
                <li className="order-item" key={o.id}>
                  <div className="order-top">
                    <b>#{o.order_no}</b>
                    <span className={`badge ${o.status}`}>{o.status}</span>
                  </div>
                  <div className="order-meta">{o.file_name}</div>
                  <div className="order-meta">
                    {o.pages} {o.pages === 1 ? 'page' : 'pages'} × {o.copies}{' '}
                    {o.copies === 1 ? 'copy' : 'copies'} · {o.color_mode === 'color' ? 'Colour' : 'Black and white'} ·{' '}
                    {o.sides === 'duplex' ? 'Both sides' : 'One side'}
                  </div>
                  <div className="order-meta">
                    {formatRupees(o.amount_paise)} · {orderTime(o.created_at)}
                  </div>
                  {o.error && <div className="order-meta" style={{ color: '#b42318' }}>{o.error}</div>}
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="row">
          <a className="btn secondary" href="#/">
            Counter QR page
          </a>
          <button className="btn secondary" onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
    </main>
  )
}

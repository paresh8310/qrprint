import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import * as pdfjs from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { shopLink, supabase } from '../supabase'
import {
  approveRequest,
  claimRequestForBrowser,
  deleteRequestFiles,
  denyRequest,
  errorText,
  finishRequest,
  getDashboard,
  myShop,
  openFile,
  openFiles,
  updateShopRates,
  type Order,
  type OrderStatus,
  type RequestGroup,
  type Shop,
  type TodayStats,
} from '../lib/api'
import { CircuitBreaker } from '../lib/breaker'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

const STATUS_LABEL: Record<OrderStatus, string> = {
  waiting: 'Waiting',
  printing: 'Approved - printing',
  printed: 'Printed',
  denied: 'Denied',
  failed: 'Print failed',
  expired: 'Expired',
}

type GroupStatus = OrderStatus | 'partial'

function groupLabel(status: GroupStatus): string {
  if (status === 'partial') return 'Partly done'
  return STATUS_LABEL[status]
}

function orderTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function money(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return `₹${rounded.toFixed(2).replace(/\.00$/, '')}`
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

function orderBill(o: Order): number {
  if (o.bill_amount != null) return Number(o.bill_amount)
  if (o.rate_used != null) return o.pages * o.copies * Number(o.rate_used)
  return 0
}

function groupOrders(orders: Order[]): RequestGroup[] {
  const map = new Map<string, RequestGroup>()
  for (const o of orders) {
    const key = o.request_id || o.id
    let g = map.get(key)
    if (!g) {
      g = {
        request_id: key,
        request_no: o.request_no || o.order_no,
        customer_name: o.customer_name,
        copies: o.copies,
        color_mode: o.color_mode,
        sides: o.sides,
        created_at: o.created_at,
        total_pages: 0,
        total_bill: 0,
        files: [],
      }
      map.set(key, g)
    }
    g.files.push(o)
    g.total_pages += o.pages
    g.total_bill += orderBill(o)
  }
  const groups = [...map.values()]
  for (const g of groups) {
    g.files.sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
  }
  groups.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  return groups
}

function groupStatus(g: RequestGroup): GroupStatus {
  const s = g.files.map((f) => f.status)
  if (s.every((x) => x === 'waiting')) return 'waiting'
  if (s.some((x) => x === 'printing')) return 'printing'
  if (s.every((x) => x === 'printed')) return 'printed'
  if (s.every((x) => x === 'denied')) return 'denied'
  if (s.every((x) => x === 'expired')) return 'expired'
  if (s.some((x) => x === 'failed')) return 'failed'
  return 'partial'
}

async function pdfPageImages(url: string): Promise<string[]> {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Could not load the PDF.')
  const data = await res.arrayBuffer()
  const doc = await pdfjs.getDocument({ data }).promise
  const images: string[] = []
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      const base = page.getViewport({ scale: 1 })
      const scale = Math.min(3, Math.max(2, 2000 / base.width))
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.floor(viewport.width)
      canvas.height = Math.floor(viewport.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not draw the PDF page.')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvasContext: ctx, viewport }).promise
      images.push(canvas.toDataURL('image/jpeg', 0.95))
    }
  } finally {
    await doc.destroy()
  }
  return images
}

// Convert the generated QR image to WebP when the browser supports it.
function toWebp(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')
        if (!ctx) return resolve(dataUrl)
        ctx.drawImage(img, 0, 0)
        const webp = canvas.toDataURL('image/webp', 0.95)
        resolve(webp.startsWith('data:image/webp') ? webp : dataUrl)
      } catch {
        resolve(dataUrl)
      }
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

const PAGE_SIZE = 10

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function localDayStart(): string {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.toISOString()
}

export default function Dashboard() {
  const [shop, setShop] = useState<Shop | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [qr, setQr] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')
  const [rateBw, setRateBw] = useState('2')
  const [rateColor, setRateColor] = useState('5')
  const [savingRates, setSavingRates] = useState(false)
  const [rateError, setRateError] = useState('')
  const pendingPrintRef = useRef<{ requestId: string; files: Order[] } | null>(null)

  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [page, setPage] = useState(1)
  const [totalRequests, setTotalRequests] = useState(0)
  const [today, setToday] = useState<TodayStats>({ requests: 0, pages: 0, bill: 0 })
  const [listLoading, setListLoading] = useState(true)
  const listBreaker = useRef(new CircuitBreaker())
  const fetchSeq = useRef(0)

  const groups = useMemo(() => groupOrders(orders), [orders])

  // Wait 300 ms after the last key press before searching.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim().toLowerCase()), 300)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    setPage(1)
  }, [debouncedQuery])

  const loadPage = useCallback(async (opts?: { silent?: boolean }) => {
    if (!shop) return
    const seq = ++fetchSeq.current
    const silent = Boolean(opts?.silent)
    if (!silent) setListLoading(true)
    try {
      const data = await getDashboard({
        shopId: shop.id,
        search: debouncedQuery,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        dayStart: localDayStart(),
      })
      if (seq !== fetchSeq.current) return
      const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE))
      if (page > pages) {
        setPage(pages)
        return
      }
      setOrders(data.orders)
      setTotalRequests(data.total)
      setToday(data.today)
      listBreaker.current.success()
    } catch (err) {
      if (seq === fetchSeq.current) {
        if (!silent) setError(errorText(err))
        listBreaker.current.failure()
      }
    } finally {
      if (seq === fetchSeq.current && !silent) setListLoading(false)
    }
  }, [shop, debouncedQuery, page])

  useEffect(() => {
    loadPage()
  }, [loadPage])

  const pageCount = Math.max(1, Math.ceil(totalRequests / PAGE_SIZE))
  const safePage = Math.min(page, pageCount)
  const pagedGroups = groups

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
        const webp = await toWebp(dataUrl)
        if (!alive) return
        setShop(s)
        setQr(webp)
        setRateBw(String(s.rate_bw ?? 2))
        setRateColor(String(s.rate_color ?? 5))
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
    const timer = window.setInterval(() => {
      if (document.hidden || !listBreaker.current.canPass()) return
      loadPage({ silent: true })
    }, 3000)
    const onVisibility = () => {
      if (!document.hidden) loadPage({ silent: true })
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [shop, loadPage])

  // The print window sends a message after the print dialog closes.
  useEffect(() => {
    async function onMessage(e: MessageEvent) {
      const data = e.data as { type?: string; requestId?: string } | null
      if (!data || data.type !== 'qrprint-printed' || !data.requestId) return
      const pending = pendingPrintRef.current
      if (!pending || pending.requestId !== data.requestId) return
      pendingPrintRef.current = null
      try {
        await finishRequest(pending.requestId, 'printed')
        await deleteRequestFiles(pending.requestId, pending.files.map((f) => f.file_path))
      } catch {
        // The files stay for cleanup if this fails.
      }
      await loadPage({ silent: true })
      setNotice('Request printed and files removed.')
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [loadPage])

  async function refresh() {
    await loadPage({ silent: true })
  }

  async function onSaveRates() {
    setRateError('')
    setNotice('')
    const bw = Number(rateBw)
    const color = Number(rateColor)
    if (!Number.isFinite(bw) || bw < 0 || bw > 1000 || !Number.isFinite(color) || color < 0 || color > 1000) {
      setRateError('Enter a rate from 0 to 1000.')
      return
    }
    setSavingRates(true)
    try {
      await updateShopRates(bw, color)
      if (shop) setShop({ ...shop, rate_bw: bw, rate_color: color })
      setNotice('Rates saved. New requests use these rates.')
    } catch (err) {
      setRateError(errorText(err))
    } finally {
      setSavingRates(false)
    }
  }

  async function onApprove(g: RequestGroup) {
    setError('')
    setNotice('')
    setBusyId(g.request_id)
    const before = orders
    setOrders((prev) =>
      prev.map((o) =>
        o.request_id === g.request_id && o.status === 'waiting'
          ? { ...o, status: 'printing' as OrderStatus }
          : o,
      ),
    )

    // Open the print window now (inside the click) so the browser does not block it.
    const printWin = window.open('', '_blank')
    try {
      const immediate = await approveRequest(g.request_id)
      if (!immediate) {
        if (printWin) printWin.close()
        setNotice(`Request #${g.request_no} approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      // Give the desktop app a moment to claim the request on the shop PC.
      await wait(2500)
      const claimed = await claimRequestForBrowser(g.request_id)
      if (!claimed) {
        if (printWin) printWin.close()
        setNotice(`Request #${g.request_no} approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      await refresh()

      if (!printWin) {
        setNotice(`Request #${g.request_no} approved, but the print window was blocked. Allow pop-ups and press Print again.`)
        return
      }

      pendingPrintRef.current = { requestId: g.request_id, files: g.files }
      await writePrintView(printWin, g)
      setNotice(`Request #${g.request_no} approved. Confirm the print in the print dialog.`)
    } catch (err) {
      if (printWin && !printWin.closed) printWin.close()
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function writePrintView(win: Window, g: RequestGroup) {
    const files = [...g.files].sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
    const views: string[] = []
    const urls = await openFiles(files.map((f) => f.file_path)).catch(() => new Map<string, string>())
    for (const f of files) {
      const url = urls.get(f.file_path) || ''
      if (!url) {
        views.push('<section class="file"><p>File not available. It may have been deleted.</p></section>')
        continue
      }
      if (f.mime_type === 'application/pdf') {
        try {
          const pages = await pdfPageImages(url)
          for (const img of pages) {
            views.push(`<section class="file"><img src="${img}" alt=""></section>`)
          }
        } catch {
          views.push('<section class="file"><p>Could not load this PDF. Close this window and approve again.</p></section>')
        }
      } else {
        views.push(`<section class="file"><img src="${escapeHtml(url)}" alt="" loading="lazy" decoding="async"></section>`)
      }
    }

    const html =
      '<!doctype html><html><head><meta charset="utf-8"><title></title><style>' +
      '@page{margin:0;size:auto}html,body{margin:0;padding:0;background:#fff}' +
      '.btn{position:fixed;top:12px;right:12px;z-index:2;padding:10px 18px;background:#0f766e;color:#fff;border:0;border-radius:8px;font-size:16px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.2)}' +
      '.file{page-break-after:always;break-after:page}' +
      '.file:last-of-type{page-break-after:auto;break-after:auto}' +
      '.file img{width:100%;height:auto;display:block}' +
      '@media print{.btn{display:none}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}' +
      '</style></head><body>' +
      '<button class="btn" id="print-btn" type="button">Print</button>' +
      views.join('') +
      '<script>' +
      'var printed=false;' +
      'function doPrint(){window.print()}' +
      'window.onload=function(){var b=document.getElementById("print-btn");if(b)b.onclick=doPrint;setTimeout(doPrint,1500)};' +
      'window.onafterprint=function(){if(printed)return;printed=true;if(window.opener)window.opener.postMessage({type:"qrprint-printed",requestId:' +
      JSON.stringify(g.request_id) +
      '}, "*")};' +
      '</script></body></html>'

    win.document.open()
    win.document.write(html)
    win.document.close()
  }

  async function onDeny(g: RequestGroup) {
    setError('')
    setNotice('')
    setBusyId(g.request_id)
    const before = orders
    setOrders((prev) =>
      prev.map((o) =>
        o.request_id === g.request_id && o.status === 'waiting'
          ? { ...o, status: 'denied' as OrderStatus }
          : o,
      ),
    )
    try {
      const ok = await denyRequest(g.request_id)
      if (!ok) throw new Error('This request changed. Refresh and try again.')
      await deleteRequestFiles(g.request_id, g.files.map((f) => f.file_path))
      setNotice(`Request #${g.request_no} denied and the files were removed.`)
      await refresh()
    } catch (err) {
      setOrders(before)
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
          <p className="eyebrow">Shop dashboard</p>
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-sub" />
          <section className="card">
            <div className="skeleton skeleton-qr" />
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line short" />
          </section>
          <section className="card">
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line short" />
          </section>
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
  const qrExt = qr.startsWith('data:image/webp') ? 'webp' : 'png'
  const downloadName = `${shop.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-qr.${qrExt}`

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

        <section className="card">
          <h2>Today</h2>
          <div className="today-strip">
            <div className="today-item">
              <span className="today-label">Requests</span>
              <b className="today-value">{today.requests}</b>
            </div>
            <div className="today-item">
              <span className="today-label">Pages</span>
              <b className="today-value">{today.pages}</b>
            </div>
            <div className="today-item">
              <span className="today-label">Collection</span>
              <b className="today-value">{money(today.bill)}</b>
            </div>
          </div>
          <p className="muted small">Pages and money count when you approve a request.</p>
        </section>

        <section className="card">
          <h2>Print rates</h2>
          <p className="muted">Price per page. Customers see the bill before they send files.</p>
          <div className="rates-row">
            <label className="rate-field">
              <span>Black and white</span>
              <input
                type="number"
                min="0"
                max="1000"
                step="0.5"
                value={rateBw}
                onChange={(e) => setRateBw(e.currentTarget.value)}
                inputMode="decimal"
              />
            </label>
            <label className="rate-field">
              <span>Colour</span>
              <input
                type="number"
                min="0"
                max="1000"
                step="0.5"
                value={rateColor}
                onChange={(e) => setRateColor(e.currentTarget.value)}
                inputMode="decimal"
              />
            </label>
            <button className="btn small-btn" type="button" onClick={onSaveRates} disabled={savingRates}>
              {savingRates ? 'Saving...' : 'Save rates'}
            </button>
          </div>
          {rateError && <p className="alert error">{rateError}</p>}
        </section>

        <section className="card poster">
          <h2>Counter QR code</h2>
          <p className="muted">This QR is permanent. It keeps working when orders change.</p>
          {qr && (
            <img
              className="qr"
              src={qr}
              alt={`QR code for ${shop.name}`}
              width={720}
              height={720}
              loading="lazy"
              decoding="async"
            />
          )}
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
          <h2>Requests</h2>
          <p className="muted small">Refreshes by itself every 3 seconds.</p>
          <div className="field" style={{ marginBottom: 10 }}>
            <label htmlFor="request-search">Search requests</label>
            <input
              id="request-search"
              type="search"
              className="search-input"
              placeholder="Request no, customer or file name"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {listLoading && groups.length === 0 ? (
            <>
              <div className="skeleton skeleton-line" />
              <div className="skeleton skeleton-line short" />
            </>
          ) : groups.length === 0 ? (
            <p className="muted">
              {debouncedQuery ? 'No requests match your search.' : 'No requests yet. Share your QR code with customers.'}
            </p>
          ) : (
            <ul className="order-list">
              {pagedGroups.map((g) => {
                const status = groupStatus(g)
                const busy = busyId === g.request_id
                const hasWaiting = g.files.some((f) => f.status === 'waiting')
                return (
                  <li className="order-item" key={g.request_id}>
                    <div className="order-top">
                      <b>#{g.request_no}</b>
                      <span className={`badge ${status === 'partial' ? 'printing' : status}`}>
                        {groupLabel(status)}
                      </span>
                    </div>
                    <div className="order-meta">
                      <b>{g.customer_name}</b>
                    </div>
                    <div className="order-meta">
                      {g.total_pages} {g.total_pages === 1 ? 'page' : 'pages'} · {g.copies}{' '}
                      {g.copies === 1 ? 'copy' : 'copies'} ·{' '}
                      {g.color_mode === 'color' ? 'Colour' : 'Black and white'} ·{' '}
                      {g.sides === 'duplex' ? 'Both sides' : 'One side'}
                    </div>
                    <div className="order-meta">
                      <b className="bill-text">Bill: {money(g.total_bill)}</b>
                    </div>
                    <div className="order-meta">{orderTime(g.created_at)}</div>
                    {g.files.some((f) => f.error) && (
                      <div className="order-meta error-text">
                        Print error: {g.files.find((f) => f.error)?.error}
                      </div>
                    )}
                    <ul className="order-list" style={{ marginTop: 8 }}>
                      {g.files.map((f) => (
                        <li className="order-item" key={f.id} style={{ padding: 8 }}>
                          <div className="order-top">
                            <span className="file-name">
                              {g.request_no}.{f.file_index || 1} {f.file_name}
                            </span>
                            <span className={`badge ${f.status}`}>{STATUS_LABEL[f.status]}</span>
                          </div>
                          <div className="order-meta">
                            {f.pages} {f.pages === 1 ? 'page' : 'pages'}
                          </div>
                          <div className="order-actions">
                            {canOpen(f) && (
                              <button
                                className="btn secondary small-btn"
                                type="button"
                                onClick={() => onOpen(f)}
                              >
                                Open file
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                    <div className="order-actions">
                      {hasWaiting && (
                        <>
                          <button
                            className="btn small-btn"
                            type="button"
                            disabled={busy}
                            onClick={() => onApprove(g)}
                          >
                            Approve
                          </button>
                          <button
                            className="btn danger small-btn"
                            type="button"
                            disabled={busy}
                            onClick={() => onDeny(g)}
                          >
                            Deny
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {pageCount > 1 && (
            <div className="pager">
              <button
                className="btn secondary small-btn"
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <span className="small muted">
                Page {safePage} of {pageCount}
              </span>
              <button
                className="btn secondary small-btn"
                type="button"
                disabled={safePage >= pageCount}
                onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              >
                Next
              </button>
            </div>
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

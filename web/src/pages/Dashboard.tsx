import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { shopLink, supabase } from '../supabase'
import {
  approveRequest,
  claimRequestForBrowser,
  deleteOrderFile,
  denyRequest,
  errorText,
  finishOrder,
  listOrders,
  myShop,
  openFile,
  updateShopRates,
  type Order,
  type OrderStatus,
  type RequestGroup,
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

function canOpen(o: Order): boolean {
  return !o.file_deleted_at && ['waiting', 'printing', 'failed'].includes(o.status)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>\"']/g, (c) => {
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

function billForOrder(o: Order, rateBw: number, rateColor: number): number {
  if (o.bill_amount != null) return Number(o.bill_amount)
  const rate = o.color_mode === 'color' ? rateColor : rateBw
  return o.pages * o.copies * rate
}

function groupOrders(orders: Order[], rateBw: number, rateColor: number): RequestGroup[] {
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
    g.total_bill += billForOrder(o, rateBw, rateColor)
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

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export default function Dashboard() {
  const [shop, setShop] = useState<Shop | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [qr, setQr] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')
  const pendingPrintRef = useRef<{ requestId: string; files: Order[] } | null>(null)

  const [rateBw, setRateBw] = useState('2')
  const [rateColor, setRateColor] = useState('5')
  const [ratesBusy, setRatesBusy] = useState(false)
  const [ratesNotice, setRatesNotice] = useState('')

  const rateBwNum = shop ? Number(shop.rate_bw) : 2
  const rateColorNum = shop ? Number(shop.rate_color) : 5

  const groups = useMemo(() => groupOrders(orders, rateBwNum, rateColorNum), [orders, rateBwNum, rateColorNum])

  const todayStr = new Date().toDateString()
  const todayGroups = groups.filter((g) => new Date(g.created_at).toDateString() === todayStr)
  const todayRequests = todayGroups.length
  const approvedToday = todayGroups.filter((g) => {
    const s = groupStatus(g)
    return s === 'printing' || s === 'printed' || s === 'partial'
  })
  const todayPages = approvedToday.reduce((s, g) => s + g.total_pages, 0)
  const todayCollection = approvedToday.reduce((s, g) => s + g.total_bill, 0)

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
    setRateBw(String(shop.rate_bw))
    setRateColor(String(shop.rate_color))
  }, [shop])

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

  // The print window sends a message after the print dialog closes.
  useEffect(() => {
    async function onMessage(e: MessageEvent) {
      const data = e.data as { type?: string; requestId?: string } | null
      if (!data || data.type !== 'qrprint-printed' || !data.requestId) return
      const pending = pendingPrintRef.current
      if (!pending || pending.requestId !== data.requestId) return
      pendingPrintRef.current = null
      for (const f of pending.files) {
        try {
          await finishOrder(f.id, 'printed')
          await deleteOrderFile(f.id, f.file_path)
        } catch {
          // The file stays for cleanup if this fails.
        }
      }
      if (shop) {
        try {
          setOrders(await listOrders(shop.id))
        } catch {
          // ignore
        }
      }
      setNotice(`Request printed and files removed.`)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [shop])

  async function refresh() {
    if (shop) setOrders(await listOrders(shop.id))
  }

  async function onApprove(g: RequestGroup) {
    setError('')
    setNotice('')
    setBusyId(g.request_id)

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
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function writePrintView(win: Window, g: RequestGroup) {
    const files = [...g.files].sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
    const views: string[] = []
    for (const f of files) {
      let url = ''
      try {
        url = await openFile(f.file_path)
      } catch {
        url = ''
      }
      const label = `${g.request_no}.${f.file_index || 1} ${f.file_name}`
      if (!url) {
        views.push(`<section class=\"file\"><h2>${escapeHtml(label)}</h2><p>File not available. It may have been deleted.</p></section>`)
        continue
      }
      if (f.mime_type === 'application/pdf') {
        views.push(
          `<section class=\"file\"><h2>${escapeHtml(label)}</h2><p class=\"meta\">${f.pages} ${f.pages === 1 ? 'page' : 'pages'}</p><iframe src=\"${escapeHtml(url)}\"></iframe></section>`,
        )
      } else {
        views.push(
          `<section class=\"file\"><h2>${escapeHtml(label)}</h2><p class=\"meta\">${f.pages} ${f.pages === 1 ? 'page' : 'pages'}</p><img src=\"${escapeHtml(url)}\" alt=\"${escapeHtml(f.file_name)}\"></section>`,
        )
      }
    }

    const copies = g.copies
    const colour = g.color_mode === 'color' ? 'Colour' : 'Black and white'
    const sides = g.sides === 'duplex' ? 'Both sides' : 'One side'
    const html =
      '<!doctype html><html><head><meta charset=\"utf-8\"><title>Print request #' +
      g.request_no +
      '</title><style>' +
      '@page{margin:10mm}html,body{margin:0;padding:0;font-family:system-ui,sans-serif;color:#14211f}' +
      'h1{font-size:20px;margin:0 0 4px}.meta{color:#5b6b68;margin:2px 0}' +
      '.bar{padding:12px 16px;border-bottom:1px solid #d9e2e0;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}' +
      '.vals{font-size:16px;font-weight:600}.vals span{margin-right:14px}' +
      '.btn{padding:10px 18px;background:#0f766e;color:#fff;border:0;border-radius:8px;font-size:16px;cursor:pointer}' +
      '.file{padding:12px 16px;page-break-before:always;break-before:page}' +
      '.file:first-of-type{page-break-before:auto;break-before:auto}' +
      '.file h2{font-size:15px;margin:0 0 2px}' +
      '.file img{max-width:100%;height:auto;display:block;margin:8px 0}' +
      '.file iframe{width:100%;height:900px;border:1px solid #d9e2e0}' +
      '@media print{.bar{position:static}.btn{display:none}}' +
      '</style></head><body>' +
      '<div class=\"bar\"><div><h1>Request #' +
      g.request_no +
      ' - ' +
      escapeHtml(g.customer_name) +
      '</h1><div class=\"vals\"><span>Copies: ' +
      copies +
      '</span><span>Colour: ' +
      colour +
      '</span><span>Sides: ' +
      sides +
      '</span><span>Total pages: ' +
      g.total_pages +
      '</span></div></div><button class=\"btn\" id=\"print-btn\" type=\"button\">Print</button></div>' +
      views.join('') +
      '<script>' +
      'var printed=false;' +
      'function doPrint(){window.print()}' +
      'window.onload=function(){var b=document.getElementById(\"print-btn\");if(b)b.onclick=doPrint;setTimeout(doPrint,1500)};' +
      'window.onafterprint=function(){if(printed)return;printed=true;if(window.opener)window.opener.postMessage({type:\"qrprint-printed\",requestId:' +
      JSON.stringify(g.request_id) +
      '}, \"*\")};' +
      '</script></body></html>'

    win.document.open()
    win.document.write(html)
    win.document.close()
  }

  async function onDeny(g: RequestGroup) {
    setError('')
    setNotice('')
    setBusyId(g.request_id)
    try {
      const ok = await denyRequest(g.request_id)
      if (!ok) throw new Error('This request changed. Refresh and try again.')
      for (const f of g.files) {
        await deleteOrderFile(f.id, f.file_path)
      }
      setNotice(`Request #${g.request_no} denied and the files were removed.`)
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
      '<!doctype html><html><head><meta charset=\"utf-8\"><title>' +
        name +
        ' - QR</title><style>' +
        'body{font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#14211f}' +
        'h1{font-size:40px;margin:0 0 8px}p{font-size:22px;color:#5b6b68;margin:0}' +
        'img{width:420px;max-width:100%;margin:28px auto;display:block}' +
        'small{font-size:13px;color:#5b6b68;word-break:break-all}' +
        '</style></head><body><h1>' +
        name +
        '</h1><p>Scan to upload and print</p><img src=\"' +
        qr +
        '\" alt=\"QR code\"><small>' +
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
      <main className=\"page\">
        <div className=\"wrap\">
          <p className=\"muted\">Loading...</p>
        </div>
      </main>
    )
  }

  if (!shop) {
    return (
      <main className=\"page\">
        <div className=\"wrap\">
          {error && <p className=\"alert error\">{error}</p>}
          <a className=\"btn secondary\" href=\"#/login\">
            Go to login
          </a>
        </div>
      </main>
    )
  }

  const link = shopLink(shop.id)
  const downloadName = `${shop.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-qr.png`

  return (
    <main className=\"page\">
      <div className=\"wrap\">
        <p className=\"eyebrow\">Shop dashboard</p>
        <h1>{shop.name}</h1>
        <p className=\"muted\">
          {[shop.address, shop.city].filter(Boolean).join(', ') || 'Permanent shop link and orders'}
        </p>

        {error && <p className=\"alert error\">{error}</p>}
        {notice && <p className=\"alert ok\">{notice}</p>}

        <section className=\"card poster\">
          <h2>Counter QR code</h2>
          <p className=\"muted\">This QR is permanent. It keeps working when orders change.</p>
          {qr && <img className=\"qr\" src={qr} alt={`QR code for ${shop.name}`} />}
          <p className=\"small muted link-text\">{link}</p>
          <div className=\"row\">
            <a className=\"btn secondary\" href={qr} download={downloadName}>
              Download QR
            </a>
            <button className=\"btn secondary\" type=\"button\" onClick={printQr}>
              Print QR
            </button>
          </div>
        </section>

        {/* Today summary */}
        <section className=\"card\" style={{ marginBottom: 20 }}>
          <h2>Today</h2>
          <div style={{ display: 'flex', justifyContent: 'space-around', textAlign: 'center' }}>
            <div>
              <span className=\"muted\">Requests</span>
              <div style={{ fontWeight: 800, fontSize: '1.4rem' }}>{todayRequests}</div>
            </div>
            <div>
              <span className=\"muted\">Pages</span>
              <div style={{ fontWeight: 800, fontSize: '1.4rem' }}>{todayPages}</div>
            </div>
            <div>
              <span className=\"muted\">Collection</span>
              <div style={{ fontWeight: 800, fontSize: '1.4rem', color: 'var(--brand)' }}>₹{todayCollection}</div>
            </div>
          </div>
        </section>

        <section className=\"card\" style={{ marginBottom: 20 }}>
          <h2>Shop rates</h2>
          <p className=\"muted\">Price per page. Changes apply to new requests.</p>
          <div className=\"field\" style={{ marginBottom: 8 }}>
            <label>Black and white</label>
            <input
              type=\"number\"
              value={rateBw}
              onChange={(e) => setRateBw(e.target.value)}
              min=\"0\"
              max=\"1000\"
              step=\"1\"
            />
            <span className=\"muted\">₹</span>
          </div>
          <div className=\"field\" style={{ marginBottom: 8 }}>
            <label>Colour</label>
            <input
              type=\"number\"
              value={rateColor}
              onChange={(e) => setRateColor(e.target.value)}
              min=\"0\"
              max=\"1000\"
              step=\"1\"
            />
            <span className=\"muted\">₹</span>
          </div>
          <button
            className={ratesBusy ? 'btn secondary' : 'btn'}
            type=\"button\"
            disabled={ratesBusy}
            onClick={() => {
              setRatesBusy(true)
              updateShopRates(Number(rateBw), Number(rateColor))
                .then(() => {
                  setRatesNotice('Rates saved successfully.')
                  setRateBw(String(Number(rateBw)))
                  setRateColor(String(Number(rateColor)))
                  setNotice(`Rates updated to ₹${Number(rateBw)} (BW) / ₹${Number(rateColor)} (Colour)`)
                  setRatesNotice('Rates saved successfully.')
                  setRatesBusy(false)
                })
                .catch((err: unknown) => {
                  setRatesNotice(errorText(err))
                  setRatesBusy(false)
                })
            }}
          >
            Save rates
          </button>
          {ratesNotice && <p className=\"alert ok\" style={{ marginTop: 8 }}>{ratesNotice}</p>}
        </section>

        <section className=\"card\">
          <h2>Requests</h2>
          <p className=\"muted small\">Refreshes by itself every 3 seconds.</p>
          {groups.length === 0 ? (
            <p className=\"muted\">No requests yet. Share your QR code with customers.</p>
          ) : (
            <ul className=\"order-list\">
              {groups.map((g) => {
                const status = groupStatus(g)
                const busy = busyId === g.request_id
                const hasWaiting = g.files.some((f) => f.status === 'waiting')
                return (
                  <li className=\"order-item\" key={g.request_id}>
                    <div className=\"order-top\">
                      <b>#{g.request_no}</b>
                      <span className={`badge ${status === 'partial' ? 'printing' : status}`}>
                        {groupLabel(status)}
                      </span>
                    </div>
                    <div className=\"order-meta\">
                      <b>{g.customer_name}</b>
                    </div>
                    <div className=\"order-meta\">
                      {g.total_pages} {g.total_pages === 1 ? 'page' : 'pages'} · {g.copies}{' '}
                      {g.copies === 1 ? 'copy' : 'copies'} ·{' '}
                      {g.color_mode === 'color' ? 'Colour' : 'Black and white'} ·{' '}
                      {g.sides === 'duplex' ? 'Both sides' : 'One side'}
                    </div>
                    <div className=\"order-meta\">
                      <b style={{ color: 'var(--brand)' }}>Bill: ₹{g.total_bill}</b>
                    </div>
                    <div className=\"order-meta\">{orderTime(g.created_at)}</div>
                    {g.files.some((f) => f.error) && (
                      <div className=\"order-meta error-text\">
                        Print error: {g.files.find((f) => f.error)?.error}
                      </div>
                    )}
                    <ul className=\"order-list\" style={{ marginTop: 8 }}>
                      {g.files.map((f) => (
                        <li className=\"order-item\" key={f.id} style={{ padding: 8 }}>
                          <div className=\"order-top\">
                            <span className=\"file-name\">
                              {g.request_no}.{f.file_index || 1} {f.file_name}
                            </span>
                            <span className={`badge ${f.status}`}>{STATUS_LABEL[f.status]}</span>
                          </div>
                          <div className=\"order-meta\">
                            {f.pages} {f.pages === 1 ? 'page' : 'pages'}
                          </div>
                          <div className=\"order-actions\">
                            {canOpen(f) && (
                              <button
                                className=\"btn secondary small-btn\"
                                type=\"button\"
                                onClick={() => onOpen(f)}
                              >
                                Open file
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                    <div className=\"order-actions\">
                      {hasWaiting && (
                        <>
                          <button
                            className=\"btn small-btn\"
                            type=\"button\"
                            disabled={busy}
                            onClick={() => onApprove(g)}
                          >
                            Approve
                          </button>
                          <button
                            className=\"btn danger small-btn\"
                            type=\"button\"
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
        </section>

        <div className=\"row\">
          <a className=\"btn secondary\" href=\"#/\">
            Home
          </a>
          <button className=\"btn secondary\" type=\"button\" onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
    </main>
  )
}

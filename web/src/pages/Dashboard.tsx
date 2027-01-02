import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { BUCKET, shopLink, supabase } from '../supabase'
import {
  approveOrder,
  approveRequest,
  claimOrderForBrowser,
  claimRequestForBrowser,
  deleteOrderFile,
  deleteRequestFiles,
  denyOrder,
  denyRequest,
  errorText,
  finishOrder,
  finishRequest,
  getDashboard,
  myShop,
  openFile,
  openFiles,
  orderStoragePaths,
  updateOrderSettings,
  updateShopHours,
  updateShopPaymentSettings,
  updateShopRates,
  setPaymentStatus,
  type Order,
  type OrderStatus,
  type RequestGroup,
  type Shop,
  type TodayStats,
} from '../lib/api'
import { CircuitBreaker } from '../lib/breaker'
import { parsePageRange, type CardCrops, type ImageEdits } from '../lib/imaging'
import ImageEditor from '../components/ImageEditor'
import CardEditor from '../components/CardEditor'
import { IconClipboard, IconDocument, IconCoin, IconSearch, IconCopy, IconShare, IconDownload, IconPrinter, IconFilter } from '../components/Icons'

const STATUS_LABEL: Record<OrderStatus, string> = {
  waiting: 'Waiting',
  printing: 'Approved - printing',
  printed: 'Approved - printed',
  denied: 'Denied',
  failed: 'Print failed',
  expired: 'Expired',
}

type GroupStatus = OrderStatus | 'partial'

function groupLabel(status: GroupStatus): string {
  if (status === 'partial') return 'Partly approved / denied'
  if (status === 'printing') return 'Fully approved - printing'
  if (status === 'printed') return 'Fully approved - printed'
  if (status === 'denied') return 'Fully denied'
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

function fileMime(o: Order): string {
  if (o.mime_type) return o.mime_type
  const name = (o.file_name || '').toLowerCase()
  if (name.endsWith('.png')) return 'image/png'
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg'
  if (name.endsWith('.pdf')) return 'application/pdf'
  return ''
}

function isImageFile(o: Order): boolean {
  return fileMime(o).startsWith('image/')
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
  if (o.rate_used != null) return (o.print_pages || o.pages) * o.copies * Number(o.rate_used)
  return 0
}

function printPath(o: Order): string {
  return o.edited_path || o.file_path
}

function pageRangeText(o: Order): string {
  const range = (o.page_range || '').trim()
  if (!range) return ''
  return `pages ${range} (${o.print_pages || o.pages} of ${o.pages})`
}

function fileSettingsText(o: Order): string {
  const pagesText = o.is_card
    ? 'ID card page'
    : `${o.print_pages || o.pages} ${(o.print_pages || o.pages) === 1 ? 'page' : 'pages'}${o.page_range ? ` of ${o.pages} (${o.page_range})` : ''}`
  return `${pagesText} · ${o.copies} ${o.copies === 1 ? 'copy' : 'copies'} · ${o.color_mode === 'color' ? 'Colour' : 'Black and white'} · ${o.sides === 'duplex' ? 'Both sides' : 'One side'}`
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
    g.total_pages += o.print_pages || o.pages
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
  if (s.every((x) => x === 'denied')) return 'denied'
  if (s.every((x) => x === 'expired')) return 'expired'
  if (s.every((x) => x === 'printed')) return 'printed'
  if (s.some((x) => x === 'failed')) return 'failed'
  if (s.every((x) => x === 'printing' || x === 'printed')) {
    return s.some((x) => x === 'printing') ? 'printing' : 'printed'
  }
  return 'partial'
}

function dedupeOrders(list: Order[]): Order[] {
  const map = new Map<string, Order>()
  for (const o of list) map.set(o.id, o)
  return [...map.values()].sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
}

async function pdfPageImages(url: string, pageNumbers?: number[] | null): Promise<string[]> {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Could not load the PDF.')
  const data = await res.arrayBuffer()
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  const doc = await pdfjs.getDocument({ data }).promise
  const images: string[] = []
  try {
    const list = pageNumbers && pageNumbers.length ? pageNumbers : Array.from({ length: doc.numPages }, (_, i) => i + 1)
    for (const n of list) {
      if (n < 1 || n > doc.numPages) continue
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

  const [collectPayment, setCollectPayment] = useState(false)
  const [upiId, setUpiId] = useState('')
  const [upiOwnerName, setUpiOwnerName] = useState('')
  const [upiAmountEditable, setUpiAmountEditable] = useState(false)
  const [upiQrPath, setUpiQrPath] = useState<string | null>(null)
  const [savingPayment, setSavingPayment] = useState(false)
  const [paymentError, setPaymentError] = useState('')

  const [isOpen, setIsOpen] = useState(true)
  const [openTime, setOpenTime] = useState('')
  const [closeTime, setCloseTime] = useState('')
  const [closedMessage, setClosedMessage] = useState('')
  const [savingHours, setSavingHours] = useState(false)
  const [hoursError, setHoursError] = useState('')
  const [rateError, setRateError] = useState('')
  const pendingPrintRef = useRef<
    | { mode: 'request'; requestId: string; filePaths: string[] }
    | { mode: 'order'; orderId: string; filePaths: string[] }
    | null
  >(null)

  const [editSettingsId, setEditSettingsId] = useState('')
  const [previewTarget, setPreviewTarget] = useState<RequestGroup | null>(null)
  const [editCopies, setEditCopies] = useState(1)
  const [editColor, setEditColor] = useState<'bw' | 'color'>('bw')
  const [editSides, setEditSides] = useState<'single' | 'duplex'>('single')
  const [editRange, setEditRange] = useState('')
  const [editNote, setEditNote] = useState('')
  const [ownerImgEditor, setOwnerImgEditor] = useState<{ orderId: string; url: string } | null>(null)
  const [ownerCardEditor, setOwnerCardEditor] = useState<{
    orderId: string
    frontUrl: string
    backUrl: string
    initialCrops: CardCrops | null
  } | null>(null)

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [page, setPage] = useState(1)
  const [totalRequests, setTotalRequests] = useState(0)
  const [today, setToday] = useState<TodayStats>({ requests: 0, pages: 0, bill: 0 })
  const [listLoading, setListLoading] = useState(true)
  const listBreaker = useRef(new CircuitBreaker())
  const fetchSeq = useRef(0)

  const groups = useMemo(() => groupOrders(orders), [orders])
  const filteredGroups = useMemo(() => {
    if (statusFilter === 'all') return groups
    return groups.filter((g) => groupStatus(g) === statusFilter)
  }, [groups, statusFilter])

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
        const { default: QRCode } = await import('qrcode')
        const dataUrl = await QRCode.toDataURL(shopLink(s.id), { width: 512, margin: 2 })
        if (!alive) return
        setShop(s)
        setQr(dataUrl)
        setRateBw(String(s.rate_bw ?? 2))
        setRateColor(String(s.rate_color ?? 5))
        setCollectPayment(Boolean(s.collect_payment))
        setUpiId(s.upi_id || '')
        setUpiOwnerName(s.upi_owner_name || '')
        setUpiAmountEditable(Boolean(s.upi_amount_editable))
        setUpiQrPath(s.upi_qr_path || null)
        setIsOpen(Boolean(s.is_open))
        setOpenTime(s.open_time ? String(s.open_time).slice(0, 5) : '')
        setCloseTime(s.close_time ? String(s.close_time).slice(0, 5) : '')
        setClosedMessage(s.closed_message || '')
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
      const data = e.data as { type?: string; requestId?: string; orderId?: string } | null
      if (!data || data.type !== 'qrprint-printed') return
      const pending = pendingPrintRef.current
      if (!pending) return
      if (pending.mode === 'order') {
        if (data.orderId !== pending.orderId) return
        pendingPrintRef.current = null
        try {
          await finishOrder(pending.orderId, 'printed')
          await deleteOrderFile(pending.orderId, pending.filePaths)
        } catch {
          // The file stays for cleanup if this fails.
        }
        await loadPage({ silent: true })
        setNotice('File printed and removed.')
        return
      }
      if (data.requestId !== pending.requestId) return
      pendingPrintRef.current = null
      try {
        await finishRequest(pending.requestId, 'printed')
        await deleteRequestFiles(pending.requestId, pending.filePaths)
      } catch {
        // The files stay for cleanup if this fails.
      }
      await loadPage({ silent: true })
      setNotice('Approved files printed and removed.')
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
    const targets = g.files.filter((f) => f.status === 'waiting')
    if (targets.length === 0) return
    setBusyId(g.request_id)
    const before = orders
    setOrders((prev) =>
      prev.map((o) =>
        o.request_id === g.request_id && o.status === 'waiting'
          ? { ...o, status: 'printing' as OrderStatus }
          : o,
      ),
    )

    // Only approved files go to the print dialog.
    const printFiles = dedupeOrders([
      ...g.files.filter((f) => !f.file_deleted_at && f.status === 'printing'),
      ...targets.map((f) => ({ ...f, status: 'printing' as OrderStatus })),
    ]).filter((f) => !f.file_deleted_at)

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

      pendingPrintRef.current = {
        mode: 'request',
        requestId: g.request_id,
        filePaths: printFiles.flatMap((f) => orderStoragePaths(f)),
      }
      await writePrintView(printWin, { requestId: g.request_id, files: printFiles })
      setNotice(
        targets.length === 1
          ? `File ${g.request_no}.${targets[0].file_index || 1} approved. Confirm the print in the print dialog.`
          : `Approved files of request #${g.request_no}. Confirm the print in the print dialog.`,
      )
    } catch (err) {
      if (printWin && !printWin.closed) printWin.close()
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onApproveFile(g: RequestGroup, f: Order) {
    setError('')
    setNotice('')
    setBusyId(f.id)
    const before = orders
    setOrders((prev) =>
      prev.map((o) => (o.id === f.id && o.status === 'waiting' ? { ...o, status: 'printing' as OrderStatus } : o)),
    )

    // Open the print window now (inside the click) so the browser does not block it.
    const printWin = window.open('', '_blank')
    try {
      const ok = await approveOrder(f.id)
      if (!ok) throw new Error('This file changed. Refresh and try again.')

      await wait(2500)
      const claimed = await claimOrderForBrowser(f.id)
      if (!claimed) {
        if (printWin) printWin.close()
        setNotice(`File ${g.request_no}.${f.file_index || 1} approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      await refresh()

      if (!printWin) {
        setNotice(`File ${g.request_no}.${f.file_index || 1} approved, but the print window was blocked. Allow pop-ups and press Approve on the file again.`)
        return
      }

      const approvedFile = { ...f, status: 'printing' as OrderStatus }
      pendingPrintRef.current = { mode: 'order', orderId: f.id, filePaths: orderStoragePaths(f) }
      await writePrintView(printWin, { requestId: g.request_id, orderId: f.id, files: [approvedFile] })
      setNotice(`File ${g.request_no}.${f.file_index || 1} approved. Confirm the print in the print dialog.`)
    } catch (err) {
      if (printWin && !printWin.closed) printWin.close()
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function writePrintView(
    win: Window,
    opts: { requestId: string; orderId?: string; files: Order[] },
  ) {
    // Only approved files are ever sent to the print dialog.
    const files = [...opts.files]
      .filter((f) => ['printing', 'printed'].includes(f.status) && !f.file_deleted_at)
      .sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
    const views: string[] = []
    const infoLines: string[] = []
    const urls = await openFiles(files.map((f) => printPath(f))).catch(() => new Map<string, string>())
    for (const f of files) {
      const url = urls.get(printPath(f)) || ''
      const range = (f.page_range || '').trim()
      const pagesText = f.is_card
        ? 'ID card A4 page'
        : range
          ? `${f.print_pages || f.pages} of ${f.pages} pages (${range})`
          : `${f.pages} ${f.pages === 1 ? 'page' : 'pages'}`
      infoLines.push(
        `${f.request_no}.${f.file_index || 1} ${f.file_name} - ${pagesText}, ${f.copies} ${f.copies === 1 ? 'copy' : 'copies'}, ${f.color_mode === 'color' ? 'Colour' : 'Black and white'}, ${f.sides === 'duplex' ? 'Both sides' : 'One side'}${f.note ? `, note: ${f.note}` : ''}`,
      )
      const meta =
        ` data-order-id="${escapeHtml(f.id)}" data-pages="${f.print_pages || f.pages}" data-copies="${f.copies}"` +
        ` data-color="${f.color_mode}" data-sides="${f.sides}"` +
        ` data-page-range="${escapeHtml(range)}" data-print-path="${escapeHtml(printPath(f))}"` +
        (f.note ? ` data-note="${escapeHtml(f.note)}"` : '')
      if (!url) {
        views.push(`<section class="file"${meta}><p>File not available. It may have been deleted.</p></section>`)
        continue
      }
      if (f.mime_type === 'application/pdf') {
        const pageList = parsePageRange(range, f.pages)
        if (!pageList) {
          views.push(`<section class="file"${meta}><p>Page range is not valid for this file. Close this window and fix the settings before printing.</p></section>`)
          continue
        }
        try {
          const pages = await pdfPageImages(url, pageList)
          for (const img of pages) {
            views.push(`<section class="file"${meta}><img src="${img}" alt=""></section>`)
          }
        } catch {
          views.push(`<section class="file"${meta}><p>Could not load this PDF. Close this window and approve again.</p></section>`)
        }
      } else {
        views.push(`<section class="file${f.is_card ? ' card-page' : ''}"${meta}><img src="${escapeHtml(url)}" alt="" decoding="async"></section>`)
      }
    }

    const info = infoLines.map((line) => `<div>${escapeHtml(line)}</div>`).join('')
    const post = JSON.stringify({ type: 'qrprint-printed', requestId: opts.requestId, orderId: opts.orderId ?? null })
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><title></title><style>' +
      '@page{margin:0;size:auto}html,body{margin:0;padding:0;background:#fff}' +
      '.btn{position:fixed;top:12px;right:12px;z-index:2;padding:10px 18px;background:#0f766e;color:#fff;border:0;border-radius:8px;font-size:16px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.2)}' +
      '.info{position:fixed;top:12px;left:12px;right:120px;z-index:2;max-height:45vh;overflow:auto;padding:8px 12px;background:#f1f5f9;border:1px solid #cbd5e1;border-radius:8px;font:13px/1.4 system-ui,sans-serif;color:#0f172a}' +
      '.file{page-break-after:always;break-after:page}' +
      '.file:last-of-type{page-break-after:auto;break-after:auto}' +
      '.file img{width:100%;height:auto;display:block}' +
      '@media print{.btn,.info{display:none}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}' +
      '</style></head><body>' +
      '<button class="btn" id="print-btn" type="button">Print</button>' +
      (info ? `<div class="info">${info}</div>` : '') +
      views.join('') +
      '<script>' +
      'var printed=false;' +
      'function doPrint(){window.print()}' +
      'window.onload=function(){var b=document.getElementById("print-btn");if(b)b.onclick=doPrint;setTimeout(doPrint,1500)};' +
      'window.onafterprint=function(){if(printed)return;printed=true;if(window.opener)window.opener.postMessage(' +
      post +
      ', "*")};' +
      '</script></body></html>'

    win.document.open()
    win.document.write(html)
    win.document.close()
  }

  function startEditSettings(f: Order) {
    setEditSettingsId(f.id)
    setEditCopies(f.copies)
    setEditColor(f.color_mode)
    setEditSides(f.sides)
    setEditRange(f.page_range || '')
    setEditNote(f.note || '')
  }

  async function saveEditSettings(f: Order) {
    setError('')
    setNotice('')
    if (f.pages > 1 && parsePageRange(editRange, f.pages) === null) {
      setError(`Page range must be inside 1 to ${f.pages}, for example 1-3.`)
      return
    }
    setBusyId(f.id)
    try {
      const ok = await updateOrderSettings({
        orderId: f.id,
        copies: editCopies,
        colorMode: editColor,
        sides: editSides,
        pageRange: f.pages > 1 ? editRange.trim() : '',
        note: editNote.trim(),
        editedPath: f.edited_path,
        cardCrops: f.card_crops,
      })
      if (!ok) throw new Error('This file changed. Refresh and try again.')
      setEditSettingsId('')
      setNotice(`Settings saved for ${f.request_no}.${f.file_index || 1}.`)
      await refresh()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function openOwnerImage(f: Order) {
    setError('')
    try {
      if (isImageFile(f)) {
        const path = f.file_path || f.edited_path
        if (!path) {
          setError('Image file is missing for this request.')
          return
        }
        // Download the file instead of using a signed URL. A blob URL is same-origin,
        // so the editor canvas is never tainted and saving always works.
        const { data, error: downloadError } = await supabase.storage.from(BUCKET).download(path)
        if (downloadError || !data) {
          throw new Error(downloadError ? downloadError.message : 'Could not open the file.')
        }
        setOwnerImgEditor({ orderId: f.id, url: URL.createObjectURL(data) })
        return
      }
      // Scanned PDF page: render the first page to an image so the owner can edit it.
      if (fileMime(f) === 'application/pdf' && (f.pages || 1) === 1) {
        const path = f.file_path || f.edited_path
        if (!path) {
          setError('PDF file is missing for this request.')
          return
        }
        const url = await openFile(path)
        const res = await fetch(url)
        if (!res.ok) throw new Error('Could not load the PDF.')
        const data = await res.arrayBuffer()
        const pdfjs = await import('pdfjs-dist')
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
        const doc = await pdfjs.getDocument({ data }).promise
        const page = await doc.getPage(1)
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
        await doc.destroy()
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95))
        if (!blob) throw new Error('Could not read the PDF page.')
        setOwnerImgEditor({ orderId: f.id, url: URL.createObjectURL(blob) })
        return
      }
      setError('Editing is only available for images and single-page PDFs.')
    } catch (err) {
      const msg = errorText(err)
      if (/not found|400|object/i.test(msg)) {
        setError('This file is no longer available. It may have been removed.')
      } else {
        setError(msg)
      }
    }
  }

  async function applyOwnerImage(blob: Blob, _edits: ImageEdits) {
    const editor = ownerImgEditor
    if (!editor || !shop) return
    const f = orders.find((o) => o.id === editor.orderId)
    if (!f) {
      setOwnerImgEditor(null)
      return
    }
    setError('')
    setNotice('')
    setBusyId(f.id)
    try {
      const newPath = `${shop.id}/${crypto.randomUUID()}.jpg`
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(newPath, blob, { contentType: 'image/jpeg', upsert: false })
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)
      const ok = await updateOrderSettings({
        orderId: f.id,
        copies: f.copies,
        colorMode: f.color_mode,
        sides: f.sides,
        pageRange: f.page_range || '',
        note: f.note || '',
        editedPath: newPath,
        cardCrops: f.card_crops,
      })
      if (!ok) {
        await supabase.storage.from(BUCKET).remove([newPath]).catch(() => {})
        throw new Error('This file changed. Refresh and try again.')
      }
      if (f.edited_path && f.edited_path !== newPath) {
        await supabase.storage.from(BUCKET).remove([f.edited_path]).catch(() => {})
      }
      setOwnerImgEditor(null)
      setNotice(`Edited image saved for ${f.request_no}.${f.file_index || 1}. Printing will use the edited image.`)
      await refresh()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function openOwnerCard(f: Order) {
    if (!f.card_front_path || !f.card_back_path) {
      setError('Card photos are missing for this file.')
      return
    }
    setError('')
    try {
      const urls = await openFiles([f.card_front_path, f.card_back_path])
      const frontUrl = urls.get(f.card_front_path)
      const backUrl = urls.get(f.card_back_path)
      if (!frontUrl || !backUrl) throw new Error('Could not open the card photos.')
      setOwnerCardEditor({ orderId: f.id, frontUrl, backUrl, initialCrops: f.card_crops })
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function applyOwnerCard(blob: Blob, crops: CardCrops) {
    const editor = ownerCardEditor
    if (!editor || !shop) return
    const f = orders.find((o) => o.id === editor.orderId)
    if (!f) {
      setOwnerCardEditor(null)
      return
    }
    setError('')
    setNotice('')
    setBusyId(f.id)
    try {
      const newPath = `${shop.id}/${crypto.randomUUID()}.jpg`
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(newPath, blob, { contentType: 'image/jpeg', upsert: false })
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)
      const ok = await updateOrderSettings({
        orderId: f.id,
        copies: f.copies,
        colorMode: f.color_mode,
        sides: f.sides,
        pageRange: f.page_range || '',
        note: f.note || '',
        editedPath: newPath,
        cardCrops: crops,
      })
      if (!ok) {
        await supabase.storage.from(BUCKET).remove([newPath]).catch(() => {})
        throw new Error('This file changed. Refresh and try again.')
      }
      if (f.edited_path && f.edited_path !== newPath) {
        await supabase.storage.from(BUCKET).remove([f.edited_path]).catch(() => {})
      }
      setOwnerCardEditor(null)
      setNotice(`Card page updated for ${f.request_no}.${f.file_index || 1}.`)
      await refresh()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onDeny(g: RequestGroup) {
    setError('')
    setNotice('')
    const targets = g.files.filter((f) => f.status === 'waiting')
    if (targets.length === 0) return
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
      for (const t of targets) {
        await deleteOrderFile(t.id, orderStoragePaths(t))
      }
      setNotice(
        targets.length === 1
          ? `File ${g.request_no}.${targets[0].file_index || 1} denied and the file was removed.`
          : `Pending files of request #${g.request_no} denied and removed.`,
      )
      await refresh()
    } catch (err) {
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onDenyFile(g: RequestGroup, f: Order) {
    setError('')
    setNotice('')
    setBusyId(f.id)
    const before = orders
    setOrders((prev) =>
      prev.map((o) => (o.id === f.id && o.status === 'waiting' ? { ...o, status: 'denied' as OrderStatus } : o)),
    )
    try {
      const ok = await denyOrder(f.id)
      if (!ok) throw new Error('This file changed. Refresh and try again.')
      await deleteOrderFile(f.id, orderStoragePaths(f))
      setNotice(`File ${g.request_no}.${f.file_index || 1} denied and the file was removed.`)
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

  async function downloadQr() {
    if (!shop || !qr) return
    try {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('Could not load QR.'))
        img.src = qr
      })
      const pad = 40
      const titleHeight = 60
      const footerHeight = 40
      const width = img.width + pad * 2
      const height = img.height + pad * 2 + titleHeight + footerHeight
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not draw QR.')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = '#0f172a'
      ctx.font = 'bold 36px system-ui, -apple-system, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(shop.name, width / 2, pad + 40)
      ctx.drawImage(img, pad, pad + titleHeight, img.width, img.height)
      ctx.font = '16px system-ui, -apple-system, sans-serif'
      ctx.fillStyle = '#475569'
      ctx.fillText('Scan to upload and print', width / 2, height - 16)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('Could not create PNG.')
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${shop.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-qr.png`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      setNotice('QR code downloaded as PNG.')
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function onSavePayment() {
    if (!shop) return
    setPaymentError('')
    setNotice('')
    const trimmedUpi = upiId.trim()
    if (collectPayment && trimmedUpi && !/^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/.test(trimmedUpi)) {
      setPaymentError('UPI ID must look like name@bank.')
      return
    }
    setSavingPayment(true)
    try {
      const ok = await updateShopPaymentSettings({
        collectPayment,
        upiId: trimmedUpi || null,
        upiOwnerName: upiOwnerName.trim() || null,
        upiQrPath,
        upiAmountEditable,
      })
      if (!ok) throw new Error('Could not save payment settings.')
      setShop({
        ...shop,
        collect_payment: collectPayment,
        upi_id: trimmedUpi || null,
        upi_owner_name: upiOwnerName.trim() || null,
        upi_qr_path: upiQrPath,
        upi_amount_editable: upiAmountEditable,
      })
      setNotice('Payment settings saved.')
    } catch (err) {
      setPaymentError(errorText(err))
    } finally {
      setSavingPayment(false)
    }
  }

  async function onUpiQrChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (!shop) return
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setNotice('')
    const ext = file.name.split('.').pop()?.toLowerCase() || 'png'
    const safeExt = ['png', 'jpg', 'jpeg', 'webp'].includes(ext) ? ext : 'png'
    const path = `${shop.id}/upi-qr.${safeExt}`
    try {
      const { error: uploadError } = await supabase.storage
        .from('shop-assets')
        .upload(path, file, { upsert: true, contentType: file.type || 'image/png' })
      if (uploadError) throw new Error(uploadError.message)
      setUpiQrPath(path)
      setNotice('UPI QR uploaded. Save payment settings to apply.')
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function onToggleOpen() {
    if (!shop) return
    const next = !isOpen
    setIsOpen(next)
    setHoursError('')
    try {
      const ok = await updateShopHours({
        isOpen: next,
        openTime: openTime || null,
        closeTime: closeTime || null,
        closedMessage: closedMessage || null,
      })
      if (!ok) throw new Error('Could not update shop status.')
      setShop({ ...shop, is_open: next })
      setNotice(next ? 'Shop marked open.' : 'Shop marked closed.')
    } catch (err) {
      setIsOpen(!next)
      setHoursError(errorText(err))
    }
  }

  async function onSaveHours() {
    if (!shop) return
    setHoursError('')
    setNotice('')
    if (openTime && closeTime && openTime >= closeTime) {
      setHoursError('Open time must be before close time.')
      return
    }
    setSavingHours(true)
    try {
      const ok = await updateShopHours({
        isOpen,
        openTime: openTime || null,
        closeTime: closeTime || null,
        closedMessage: closedMessage || null,
      })
      if (!ok) throw new Error('Could not save hours.')
      setShop({
        ...shop,
        is_open: isOpen,
        open_time: openTime || null,
        close_time: closeTime || null,
        closed_message: closedMessage || null,
      })
      setNotice('Shop hours saved.')
    } catch (err) {
      setHoursError(errorText(err))
    } finally {
      setSavingHours(false)
    }
  }

  async function onMarkPaid(requestId: string, paidValue: boolean) {
    setError('')
    setNotice('')
    try {
      const ok = await setPaymentStatus(requestId, paidValue)
      if (!ok) throw new Error('Could not update payment status.')
      setOrders((prev) => prev.map((o) => (o.request_id === requestId ? { ...o, paid: paidValue } : o)))
      setNotice(paidValue ? 'Payment marked received.' : 'Payment marked unpaid.')
    } catch (err) {
      setError(errorText(err))
    }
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

  return (
    <main className="page">
      <div className="wrap wrap-wide">
        <div className="dash-top">
          <div>
            <p className="eyebrow">Shop dashboard</p>
            <h1>{shop.name}</h1>
            <p className="muted">
              {[shop.address, shop.city].filter(Boolean).join(', ') || 'Permanent shop link and orders'}
            </p>
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`badge ${isOpen ? 'open' : 'closed'}`}>{isOpen ? 'Open' : 'Closed'}</span>
              <button type="button" className={`btn small-btn ${isOpen ? 'danger' : ''}`} onClick={onToggleOpen}>
                {isOpen ? 'Close shop' : 'Open shop'}
              </button>
            </div>
          </div>
          <div className="dash-today">
            <div className="dash-today-item"><span>Requests</span><b>{today.requests}</b></div>
            <div className="dash-today-item"><span>Pages</span><b>{today.pages}</b></div>
            <div className="dash-today-item"><span>Today</span><b>{money(today.bill)}</b></div>
          </div>
        </div>

        {error && <p className="alert error">{error}</p>}
        {notice && <p className="alert ok">{notice}</p>}

        <section className="card dash-stats-card">
          <div className="dash-stats">
            <div className="stat-card">
              <span className="stat-icon"><IconClipboard size={22} /></span>
              <b className="stat-value">{today.requests}</b>
              <span className="stat-label">Requests today</span>
            </div>
            <div className="stat-card">
              <span className="stat-icon"><IconDocument size={22} /></span>
              <b className="stat-value">{today.pages}</b>
              <span className="stat-label">Pages today</span>
            </div>
            <div className="stat-card">
              <span className="stat-icon"><IconCoin size={22} /></span>
              <b className="stat-value">{money(today.bill)}</b>
              <span className="stat-label">Collection today</span>
            </div>
          </div>

        </section>

        <section className="card">
          <h2>Requests</h2>
          <p className="muted small">Refreshes by itself every 3 seconds.</p>
          <p className="muted small" style={{ margin: '0 0 6px', display: 'flex', alignItems: 'center', gap: 4 }}>
            <IconFilter size={14} /> Filter by status
          </p>
          <div className="status-filter">
            {['all', 'waiting', 'printing', 'printed', 'denied'].map((s) => (
              <button
                key={s}
                type="button"
                className={`status-chip ${statusFilter === s ? 'active' : ''}`}
                onClick={() => setStatusFilter(s)}
              >
                {s === 'all' ? 'All' : STATUS_LABEL[s as OrderStatus] || s}
              </button>
            ))}
          </div>
          <div className="field" style={{ marginBottom: 10 }}>
            <label htmlFor="request-search"><IconSearch size={14} /> Search requests</label>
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
          ) : filteredGroups.length === 0 ? (
            <p className="muted">
              {debouncedQuery || statusFilter !== 'all' ? 'No requests match your filters.' : 'No requests yet. Share your QR code with customers.'}
            </p>
          ) : (
            <ul className="order-list">
              {filteredGroups.map((g) => {
                const status = groupStatus(g)
                const busy = busyId !== ''
                const hasWaiting = g.files.some((f) => f.status === 'waiting')
                return (
                  <li className="order-item" key={g.request_id}>
                    <div className="order-top">
                      <b>#{g.request_no}</b>
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() => {
                          navigator.clipboard?.writeText(String(g.request_no))
                          setNotice(`Copied request number ${g.request_no}.`)
                        }}
                      >
                        <IconCopy size={14} /> Copy
                      </button>
                      <span className={`badge ${status}`}>
                        {groupLabel(status)}
                      </span>
                    </div>
                    <div className="order-meta">
                      <b>{g.customer_name}</b>
                    </div>
                    <div className="order-meta">
                      {g.files.length} {g.files.length === 1 ? 'file' : 'files'} · {g.total_pages}{' '}
                      {g.total_pages === 1 ? 'page' : 'pages'} total · settings per file below
                    </div>
                    <div className="order-meta">
                      <b className="bill-text">Bill: {money(g.total_bill)}</b>
                    </div>
                    {shop.collect_payment && shop.upi_id && (
                      <div className="order-meta">
                        Payment:{' '}
                        <span className={`badge ${g.files[0]?.paid ? 'paid' : 'unpaid'}`}>
                          {g.files[0]?.paid ? 'Paid' : 'Unpaid'}
                        </span>
                        {!g.files[0]?.paid && (
                          <button
                            className="btn small-btn"
                            type="button"
                            style={{ marginLeft: 8 }}
                            onClick={() => onMarkPaid(g.request_id, true)}
                          >
                            Payment received
                          </button>
                        )}
                        {g.files[0]?.paid && (
                          <button
                            className="btn secondary small-btn"
                            type="button"
                            style={{ marginLeft: 8 }}
                            onClick={() => onMarkPaid(g.request_id, false)}
                          >
                            Mark unpaid
                          </button>
                        )}
                      </div>
                    )}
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
                            {fileSettingsText(f)}
                            {f.edited_path && <> · Edited image</>}
                            {f.is_card && <> · ID card</>}
                          </div>
                          {f.page_range && !f.is_card && (
                            <div className="order-meta">Selected pages: {pageRangeText(f)}</div>
                          )}
                          {f.note && <div className="order-meta">Note: {f.note}</div>}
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
                            {f.status === 'waiting' && (
                              <button
                                className="btn secondary small-btn"
                                type="button"
                                disabled={busy}
                                onClick={() => (editSettingsId === f.id ? setEditSettingsId('') : startEditSettings(f))}
                              >
                                {editSettingsId === f.id ? 'Close settings' : 'Edit settings'}
                              </button>
                            )}
                            {f.status === 'waiting' && isImageFile(f) && !f.is_card && (
                              <button
                                className="btn secondary small-btn"
                                type="button"
                                disabled={busy}
                                onClick={() => openOwnerImage(f)}
                              >
                                Edit image
                              </button>
                            )}
                            {f.status === 'waiting' && fileMime(f) === 'application/pdf' && (f.pages || 1) === 1 && !f.is_card && (
                              <button
                                className="btn secondary small-btn"
                                type="button"
                                disabled={busy}
                                onClick={() => openOwnerImage(f)}
                              >
                                Edit page
                              </button>
                            )}
                            {f.status === 'waiting' && f.is_card && (
                              <button
                                className="btn secondary small-btn"
                                type="button"
                                disabled={busy}
                                onClick={() => openOwnerCard(f)}
                              >
                                Adjust card crop
                              </button>
                            )}
                            {g.files.length > 1 && f.status === 'waiting' && (
                              <>
                                <button
                                  className="btn small-btn"
                                  type="button"
                                  disabled={busy}
                                  onClick={() => onApproveFile(g, f)}
                                >
                                  Approve file
                                </button>
                                <button
                                  className="btn danger small-btn"
                                  type="button"
                                  disabled={busy}
                                  onClick={() => onDenyFile(g, f)}
                                >
                                  Deny file
                                </button>
                              </>
                            )}
                          </div>
                          {editSettingsId === f.id && (
                            <div className="file-settings">
                              <div className="field">
                                <label>Copies for this file</label>
                                <div className="stepper">
                                  <button type="button" aria-label="Fewer copies" onClick={() => setEditCopies((c) => Math.max(1, c - 1))}>
                                    −
                                  </button>
                                  <span>{editCopies}</span>
                                  <button type="button" aria-label="More copies" onClick={() => setEditCopies((c) => Math.min(50, c + 1))}>
                                    +
                                  </button>
                                </div>
                              </div>
                              <div className="field">
                                <label>Colour</label>
                                <div className="seg">
                                  <button type="button" className={editColor === 'bw' ? 'active' : ''} onClick={() => setEditColor('bw')}>
                                    Black and white
                                  </button>
                                  <button type="button" className={editColor === 'color' ? 'active' : ''} onClick={() => setEditColor('color')}>
                                    Colour
                                  </button>
                                </div>
                              </div>
                              <div className="field">
                                <label>Sides</label>
                                <div className="seg">
                                  <button type="button" className={editSides === 'single' ? 'active' : ''} onClick={() => setEditSides('single')}>
                                    One side
                                  </button>
                                  <button type="button" className={editSides === 'duplex' ? 'active' : ''} onClick={() => setEditSides('duplex')}>
                                    Both sides
                                  </button>
                                </div>
                              </div>
                              {f.pages > 1 && !f.is_card && (
                                <div className="field">
                                  <label htmlFor={`edit-range-${f.id}`}>Pages (all pages, or a range like 1-3)</label>
                                  <input
                                    id={`edit-range-${f.id}`}
                                    type="text"
                                    value={editRange}
                                    placeholder={`All pages (1-${f.pages})`}
                                    maxLength={200}
                                    onChange={(e) => setEditRange(e.currentTarget.value)}
                                  />
                                  <span className="small muted">{f.pages} pages in this file.</span>
                                </div>
                              )}
                              <div className="field">
                                <label htmlFor={`edit-note-${f.id}`}>Note from the customer</label>
                                <input
                                  id={`edit-note-${f.id}`}
                                  type="text"
                                  value={editNote}
                                  maxLength={300}
                                  onChange={(e) => setEditNote(e.currentTarget.value)}
                                />
                              </div>
                              <div className="order-actions">
                                <button className="btn small-btn" type="button" disabled={busy} onClick={() => saveEditSettings(f)}>
                                  Save settings
                                </button>
                                <button className="btn secondary small-btn" type="button" onClick={() => setEditSettingsId('')}>
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}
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
                            onClick={() => setPreviewTarget(g)}
                          >
                            {g.files.length > 1 ? 'Approve all pending' : 'Approve'}
                          </button>
                          <button
                            className="btn danger small-btn"
                            type="button"
                            disabled={busy}
                            onClick={() => onDeny(g)}
                          >
                            {g.files.length > 1 ? 'Deny all pending' : 'Deny'}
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

        <div className="dash-side">
          <section className="card">
            <h2>Shop status and hours</h2>
            <p className="muted small">Set opening hours. The shop follows them automatically.</p>
            <div className="field">
              <label>Open time</label>
              <input type="time" value={openTime} onChange={(e) => setOpenTime(e.target.value)} />
            </div>
            <div className="field">
              <label>Close time</label>
              <input type="time" value={closeTime} onChange={(e) => setCloseTime(e.target.value)} />
            </div>
            <div className="field">
              <label>Closed message</label>
              <input type="text" value={closedMessage} onChange={(e) => setClosedMessage(e.target.value)} placeholder="We are closed right now." maxLength={200} />
            </div>
            {hoursError && <p className="alert error">{hoursError}</p>}
            <button className="btn small-btn" type="button" onClick={onSaveHours} disabled={savingHours}>
              {savingHours ? 'Saving...' : 'Save hours'}
            </button>
          </section>

          <section className="card">
            <h2>Payments</h2>
            <p className="muted small">Collect UPI payment after printing.</p>
            <div className="field">
              <label>
                <input type="checkbox" checked={collectPayment} onChange={(e) => setCollectPayment(e.target.checked)} /> Collect payment on QR
              </label>
            </div>
            <div className="field">
              <label>UPI ID</label>
              <input type="text" value={upiId} onChange={(e) => setUpiId(e.target.value)} placeholder="name@bank" maxLength={256} />
            </div>
            <div className="field">
              <label>Owner name for display</label>
              <input type="text" value={upiOwnerName} onChange={(e) => setUpiOwnerName(e.target.value)} placeholder="Shop owner" maxLength={80} />
            </div>
            <div className="field">
              <label>
                <input type="checkbox" checked={upiAmountEditable} onChange={(e) => setUpiAmountEditable(e.target.checked)} /> Allow customer to edit amount
              </label>
            </div>
            <div className="field">
              <label>Owner UPI QR image (optional)</label>
              <input type="file" accept="image/png,image/jpeg,image/webp" onChange={onUpiQrChange} />
              {upiQrPath && <p className="small muted">Uploaded: {upiQrPath}</p>}
            </div>
            {paymentError && <p className="alert error">{paymentError}</p>}
            <button className="btn small-btn" type="button" onClick={onSavePayment} disabled={savingPayment}>
              {savingPayment ? 'Saving...' : 'Save payment settings'}
            </button>
          </section>

          <section className="card">
            <h2>Print rates</h2>
            <p className="muted">Price per page. Customers see the bill before they send files.</p>
            <div className="rate-presets">
              {[
                { label: 'A4 B&W', bw: 2, color: 5 },
                { label: 'A4 Colour', bw: 2, color: 8 },
                { label: 'A3', bw: 5, color: 12 },
                { label: 'Card', bw: 10, color: 15 },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="rate-preset"
                  onClick={() => {
                    setRateBw(String(p.bw))
                    setRateColor(String(p.color))
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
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
                width={220}
                height={220}
                loading="lazy"
                decoding="async"
              />
            )}
            <p className="small muted link-text">{link}</p>
            <div className="row">
              <button className="btn secondary small-btn" type="button" onClick={downloadQr}>
                <IconDownload size={16} /> Download QR
              </button>
              <button className="btn secondary small-btn" type="button" onClick={printQr}>
                <IconPrinter size={16} /> Print QR
              </button>
            </div>
            <div className="share-row">
              <a
                className="btn secondary small-btn"
                href={`https://wa.me/?text=${encodeURIComponent(`Print at ${shop.name}: ${link}`)}`}
                target="_blank"
                rel="noopener"
              >
                <IconShare size={16} /> Share on WhatsApp
              </a>
            </div>
          </section>
        </div>

        <div className="row">
          <a className="btn secondary" href="#/">
            Home
          </a>
          <button className="btn secondary" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
      {previewTarget && (
        <div className="modal-back" onClick={() => setPreviewTarget(null)}>
          <div className="preview-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>Print preview</h2>
              <button type="button" className="btn secondary small-btn" onClick={() => setPreviewTarget(null)}>Close</button>
            </div>
            <p className="muted small">Request #{previewTarget.request_no} · {previewTarget.customer_name}</p>
            {previewTarget.files.filter((f) => f.status === 'waiting').map((f) => (
              <div className="preview-row" key={f.id}>
                <span>{f.file_name}</span>
                <span>{f.print_pages || f.pages} pages · {f.copies} copies · {f.color_mode === 'color' ? 'Colour' : 'B&W'} · {f.sides === 'duplex' ? 'Both sides' : 'One side'}</span>
              </div>
            ))}
            <div className="order-actions" style={{ marginTop: 12 }}>
              <button
                className="btn small-btn"
                type="button"
                disabled={busyId !== ''}
                onClick={() => {
                  const g = previewTarget
                  setPreviewTarget(null)
                  onApprove(g)
                }}
              >
                Approve and print
              </button>
              <button className="btn secondary small-btn" type="button" onClick={() => setPreviewTarget(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {ownerImgEditor && (
        <ImageEditor
          src={ownerImgEditor.url}
          title="Edit image before printing"
          onCancel={() => {
            try { URL.revokeObjectURL(ownerImgEditor.url) } catch {}
            setOwnerImgEditor(null)
          }}
          onApply={async (blob, edits) => {
            try { URL.revokeObjectURL(ownerImgEditor.url) } catch {}
            await applyOwnerImage(blob, edits)
          }}
        />
      )}
      {ownerCardEditor && (
        <CardEditor
          frontSrc={ownerCardEditor.frontUrl}
          backSrc={ownerCardEditor.backUrl}
          initialCrops={ownerCardEditor.initialCrops}
          title="Adjust ID card crop"
          onCancel={() => setOwnerCardEditor(null)}
          onApply={applyOwnerCard}
        />
      )}
    </main>
  )
}
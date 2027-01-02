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
    : `${o.print_pages || o.pages} ${ (o.print_pages || o.pages) === 1 ? 'page' : 'pages' }${o.page_range ? ` of ${o.pages} (${o.page_range})` : ''}`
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

deasync function pdfPageImages(url: string, pageNumbers?: number[] | null): Promise<string[]> {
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
  const [rateError, setRateError] = useState('')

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
      if (seq !== fetchSeq.current) return
      if (!silent) setError(errorText(err))
      listBreaker.current.failure()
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
    } catch (err) {
      setOrders(before)
      if (printWin) printWin.close()
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onApproveOrder(o: Order) {
    setError('')
    setNotice('')
    if (o.status !== 'waiting') return
    setBusyId(o.id)
    const before = orders
    setOrders((prev) =>
      prev.map((x) => (x.id === o.id ? { ...x, status: 'printing' as OrderStatus } : x)),
    )

    const printWin = window.open('', '_blank')
    try {
      const immediate = await approveOrder(o.id)
      if (!immediate) {
        if (printWin) printWin.close()
        setNotice(`Order approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      await wait(2500)
      const claimed = await claimOrderForBrowser(o.id)
      if (!claimed) {
        if (printWin) printWin.close()
        setNotice(`Order approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      await refresh()

      if (!printWin) {
        setNotice(`Order approved, but the print window was blocked. Allow pop-ups and press Print again.`)
        return
      }

      pendingPrintRef.current = {
        mode: 'order',
        orderId: o.id,
        filePaths: orderStoragePaths(o),
      }
      await writePrintView(printWin, { orderId: o.id, files: [o] })
    } catch (err) {
      setOrders(before)
      if (printWin) printWin.close()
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
      for (const f of targets) await denyOrder(f.id)
      await refresh()
      setNotice(`Request #${g.request_no} denied.`)
    } catch (err) {
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onDenyOrder(o: Order) {
    setError('')
    setNotice('')
    if (o.status !== 'waiting') return
    setBusyId(o.id)
    const before = orders
    setOrders((prev) => prev.map((x) => (x.id === o.id ? { ...x, status: 'denied' as OrderStatus } : x)))
    try {
      await denyOrder(o.id)
      await refresh()
      setNotice('Order denied.')
    } catch (err) {
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onDenyFile(o: Order) {
    setError('')
    setNotice('')
    if (o.status !== 'waiting') return
    setBusyId(o.id)
    const before = orders
    setOrders((prev) => prev.map((x) => (x.id === o.id ? { ...x, status: 'denied' as OrderStatus } : x)))
    try {
      await denyOrder(o.id)
      await refresh()
    } catch (err) {
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function onApproveFile(o: Order) {
    setError('')
    setNotice('')
    if (o.status !== 'waiting') return
    setBusyId(o.id)
    const before = orders
    setOrders((prev) => prev.map((x) => (x.id === o.id ? { ...x, status: 'printing' as OrderStatus } : x)))
    try {
      const immediate = await approveOrder(o.id)
      if (!immediate) {
        setNotice('Approved. Printing on the shop computer.')
        await refresh()
        return
      }
      await refresh()
      setNotice('Approved. Press Print to print now.')
    } catch (err) {
      setOrders(before)
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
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

  async function onSavePayment() {
    setPaymentError('')
    setNotice('')
    const trimmed = upiId.trim()
    if (collectPayment && trimmed && !/^[A-Za-z0-9._-]+@[A-Za-z]{2,}$/.test(trimmed)) {
      setPaymentError('UPI ID must look like name@bank.')
      return
    }
    setSavingPayment(true)
    try {
      const ok = await updateShopPaymentSettings(collectPayment, trimmed || null, upiOwnerName.trim() || null, upiQrPath, upiAmountEditable)
      if (!ok) throw new Error('Could not save payment settings.')
      if (shop) setShop({ ...shop, collect_payment: collectPayment, upi_id: trimmed || null, upi_owner_name: upiOwnerName.trim() || null, upi_qr_path: upiQrPath, upi_amount_editable: upiAmountEditable })
      setNotice('Payment settings saved.')
    } catch (err) {
      setPaymentError(errorText(err))
    } finally {
      setSavingPayment(false)
    }
  }

  async function onUploadQr(file: File | null) {
    if (!file || !shop) return
    setPaymentError('')
    const ext = (file.name.split('.').pop() || 'png').toLowerCase()
    const path = `${shop.id}/${Date.now()}.${ext}`
    const { error: upErr } = await supabase.storage.from('shop-assets').upload(path, file, { upsert: true })
    if (upErr) {
      setPaymentError(upErr.message)
      return
    }
    setUpiQrPath(path)
  }

  async function onSaveHours() {
    setHoursError('')
    setNotice('')
    setSavingHours(true)
    try {
      const ok = await updateShopHours(isOpen, openTime || null, closeTime || null, closedMessage.trim() || null)
      if (!ok) throw new Error('Could not save hours.')
      if (shop) setShop({ ...shop, is_open: isOpen, open_time: openTime || null, close_time: closeTime || null, closed_message: closedMessage.trim() || null })
      setNotice('Shop hours saved.')
    } catch (err) {
      setHoursError(errorText(err))
    } finally {
      setSavingHours(false)
    }
  }

  async function onToggleOpen() {
    const next = !isOpen
    setIsOpen(next)
    setSavingHours(true)
    setHoursError('')
    try {
      const ok = await updateShopHours(next, openTime || null, closeTime || null, closedMessage.trim() || null)
      if (!ok) throw new Error('Could not update shop status.')
      if (shop) setShop({ ...shop, is_open: next })
      setNotice(next ? 'Shop is now open.' : 'Shop is now closed.')
    } catch (err) {
      setIsOpen(!next)
      setHoursError(errorText(err))
    } finally {
      setSavingHours(false)
    }
  }

  async function onMarkPaid(requestId: string, paid: boolean) {
    setError('')
    setNotice('')
    setBusyId(requestId)
    try {
      const ok = await setPaymentStatus(requestId, paid)
      if (!ok) throw new Error('Could not update payment status.')
      setOrders((prev) => prev.map((o) => (o.request_id === requestId ? { ...o, paid } : o)))
      setNotice(paid ? 'Payment marked as received.' : 'Payment marked as unpaid.')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  if (loading) {
    return (
      <div className="page center">
        <p className="muted">Loading dashboard…</p>
      </div>
    )
  }

  if (!shop) {
    return (
      <div className="page center">
        <p className="error">{error || 'Could not load shop.'}</p>
      </div>
    )
  }

  return (
    <>
      <div className="page dashboard">
        <header className="dash-header">
          <div>
            <p className="eyebrow">SHOP DASHBOARD</p>
            <h1>{shop.name}</h1>
            <p className="muted">{shop.address || ''}</p>
          </div>
          <div className="dash-status">
            <span className={isOpen ? 'badge open' : 'badge closed'}>{isOpen ? 'Open' : 'Closed'}</span>
            <button className="btn" onClick={onToggleOpen} disabled={savingHours}>
              {isOpen ? 'Close shop' : 'Open shop'}
            </button>
          </div>
        </header>

        <section className="stats">
          <div className="stat">
            <span className="stat-value">{today.requests}</span>
            <span className="stat-label">Requests today</span>
          </div>
          <div className="stat">
            <span className="stat-value">{today.pages}</span>
            <span className="stat-label">Pages today</span>
          </div>
          <div className="stat">
            <span className="stat-value">{money(today.bill)}</span>
            <span className="stat-label">Collection today</span>
          </div>
        </section>

        {notice && <p className="notice">{notice}</p>}
        {error && <p className="error">{error}</p>}

        <section className="panel">
          <div className="panel-head">
            <h2>Requests</h2>
            <p className="muted">Refreshes by itself every 3 seconds.</p>
          </div>
          <div className="filter-row">
            <label>Filter by status</label>
            <div className="filter-buttons">
              {(['all', 'waiting', 'printing', 'printed', 'denied'] as const).map((s) => (
                <button
                  key={s}
                  className={statusFilter === s ? 'btn btn-primary' : 'btn'}
                  onClick={() => setStatusFilter(s)}
                >
                  {s === 'all' ? 'All' : s === 'waiting' ? 'Waiting' : s === 'printing' ? 'Approved - printing' : s === 'printed' ? 'Approved - printed' : 'Denied'}
                </button>
              ))}
            </div>
          </div>
          <div className="search-row">
            <label htmlFor="search">Search requests</label>
            <input
              id="search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, number, file…"
            />
          </div>

          {listLoading ? (
            <p className="muted">Loading requests…</p>
          ) : filteredGroups.length === 0 ? (
            <p className="muted">No requests yet.</p>
          ) : (
            <ul className="request-list">
              {filteredGroups.map((g) => {
                const status = groupStatus(g)
                const paid = g.files[0]?.paid
                return (
                  <li key={g.request_id} className="request-card">
                    <div className="request-head">
                      <div>
                        <span className="request-no">#{g.request_no}</span>
                        <button className="btn btn-small" onClick={() => navigator.clipboard.writeText(String(g.request_no))}>
                          Copy
                        </button>
                        <span className={`status-pill ${status}`}>{groupLabel(status)}</span>
                      </div>
                      <div className="request-meta">
                        <span>{g.customer_name}</span>
                        <span>{g.files.length} {g.files.length === 1 ? 'file' : 'files'}</span>
                        <span>·</span>
                        <span>{g.total_pages} {g.total_pages === 1 ? 'page' : 'pages'}</span>
                        <span>total · settings per file below</span>
                      </div>
                      <div className="request-bill">
                        <span>Bill:</span>
                        <strong>{money(g.total_bill)}</strong>
                        {shop.collect_payment && shop.upi_id && (
                          <>
                            <span>Payment:</span>
                            <span className={paid ? 'badge paid' : 'badge unpaid'}>{paid ? 'Paid' : 'Unpaid'}</span>
                            {!paid && (
                              <button
                                className="btn btn-small"
                                disabled={busyId === g.request_id}
                                onClick={() => onMarkPaid(g.request_id, true)}
                              >
                                Payment received
                              </button>
                            )}
                            {paid && (
                              <button
                                className="btn btn-small"
                                disabled={busyId === g.request_id}
                                onClick={() => onMarkPaid(g.request_id, false)}
                              >
                                Mark unpaid
                              </button>
                            )}
                          </>
                        )}
                      </div>
                      <span className="request-time">{orderTime(g.created_at)}</span>
                    </div>
                    <ul className="file-list">
                      {g.files.map((o) => (
                        <li key={o.id} className="file-row">
                          <div className="file-info">
                            <span className="file-name">{o.file_index}. {o.file_name}</span>
                            <span className={`status-pill ${o.status}`}>{STATUS_LABEL[o.status]}</span>
                            <span className="file-detail">{fileSettingsText(o)}</span>
                            {pageRangeText(o) && <span className="file-detail">{pageRangeText(o)}</span>}
                            {o.note && <span className="file-note">Note: {o.note}</span>}
                          </div>
                          <div className="file-actions">
                            {canOpen(o) && (
                              <button className="btn btn-small" onClick={() => openFile(o.id)}>
                                Open file
                              </button>
                            )}
                            {o.status === 'waiting' && (
                              <>
                                <button className="btn btn-small" onClick={() => {
                                  setEditSettingsId(o.id)
                                  setEditCopies(o.copies)
                                  setEditColor(o.color_mode)
                                  setEditSides(o.sides)
                                  setEditRange(o.page_range || '')
                                  setEditNote(o.note || '')
                                }}>
                                  Edit settings
                                </button>
                                {isImageFile(o) && !o.is_card && (
                                  <button className="btn btn-small" onClick={() => setOwnerImgEditor({ orderId: o.id, url: printPath(o) })}>
                                    Edit image
                                  </button>
                                )}
                                {o.is_card && (
                                  <button className="btn btn-small" onClick={() => setOwnerCardEditor({ orderId: o.id, frontUrl: o.card_front_path || '', backUrl: o.card_back_path || '', initialCrops: o.card_crops })}>
                                    Adjust card crop
                                  </button>
                                )}
                                <button className="btn btn-small btn-primary" disabled={busyId === o.id} onClick={() => onApproveFile(o)}>
                                  Approve file
                                </button>
                                <button className="btn btn-small" disabled={busyId === o.id} onClick={() => onDenyFile(o)}>
                                  Deny file
                                </button>
                              </>
                            )}
                            {o.status === 'printing' && (
                              <button className="btn btn-small" disabled={busyId === o.id} onClick={() => onDenyFile(o)}>
                                Deny file
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                    {status === 'waiting' && (
                      <div className="group-actions">
                        <button className="btn btn-primary" disabled={busyId === g.request_id} onClick={() => onApprove(g)}>
                          Approve
                        </button>
                        <button className="btn" disabled={busyId === g.request_id} onClick={() => onDeny(g)}>
                          Deny
                        </button>
                      </div>
                    )}
                    {status === 'partial' && g.files.some((f) => f.status === 'waiting') && (
                      <div className="group-actions">
                        <button className="btn btn-primary" disabled={busyId === g.request_id} onClick={() => onApprove(g)}>
                          Approve all pending
                        </button>
                        <button className="btn" disabled={busyId === g.request_id} onClick={() => onDeny(g)}>
                          Deny all pending
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {totalRequests > PAGE_SIZE && (
            <div className="pager">
              <button className="btn" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Prev
              </button>
              <span>
                Page {safePage} of {pageCount}
              </span>
              <button className="btn" disabled={safePage >= pageCount} onClick={() => setPage((p) => Math.min(pageCount, p + 1))}>
                Next
              </button>
            </div>
          )}
        </section>

        <section className="panel">
          <h2>Shop status and hours</h2>
          <p className="muted">Set opening hours. The shop follows them automatically.</p>
          <div className="form-row">
            <label>Open time</label>
            <input type="time" value={openTime} onChange={(e) => setOpenTime(e.target.value)} />
          </div>
          <div className="form-row">
            <label>Close time</label>
            <input type="time" value={closeTime} onChange={(e) => setCloseTime(e.target.value)} />
          </div>
          <div className="form-row">
            <label>Closed message</label>
            <input value={closedMessage} onChange={(e) => setClosedMessage(e.target.value)} placeholder="We are closed right now." />
          </div>
          <button className="btn" onClick={onSaveHours} disabled={savingHours}>
            Save hours
          </button>
          {hoursError && <p className="error">{hoursError}</p>}
        </section>

        <section className="panel">
          <h2>Payments</h2>
          <p className="muted">Collect UPI payment after printing.</p>
          <div className="form-row">
            <label>
              <input type="checkbox" checked={collectPayment} onChange={(e) => setCollectPayment(e.target.checked)} />
              Collect payment on QR
            </label>
          </div>
          <div className="form-row">
            <label>UPI ID</label>
            <input value={upiId} onChange={(e) => setUpiId(e.target.value)} placeholder="name@bank" />
          </div>
          <div className="form-row">
            <label>Owner name for display</label>
            <input value={upiOwnerName} onChange={(e) => setUpiOwnerName(e.target.value)} placeholder="Shop owner" />
          </div>
          <div className="form-row">
            <label>
              <input type="checkbox" checked={upiAmountEditable} onChange={(e) => setUpiAmountEditable(e.target.checked)} />
              Allow customer to edit amount
            </label>
          </div>
          <div className="form-row">
            <label>Owner UPI QR image (optional)</label>
            <input type="file" accept="image/*" onChange={(e) => onUploadQr(e.target.files?.[0] || null)} />
            {upiQrPath && <span className="muted">Uploaded: {upiQrPath}</span>}
          </div>
          <button className="btn" onClick={onSavePayment} disabled={savingPayment}>
            Save payment settings
          </button>
          {paymentError && <p className="error">{paymentError}</p>}
        </section>

        <section className="panel">
          <h2>Print rates</h2>
          <p className="muted">Price per page. Customers see the bill before they send files.</p>
          <div className="rate-tabs">
            <button className="btn btn-small">A4 B&W</button>
            <button className="btn btn-small">A4 Colour</button>
            <button className="btn btn-small">A3</button>
            <button className="btn btn-small">Card</button>
          </div>
          <div className="form-row">
            <label>Black and white</label>
            <input type="number" value={rateBw} onChange={(e) => setRateBw(e.target.value)} />
          </div>
          <div className="form-row">
            <label>Colour</label>
            <input type="number" value={rateColor} onChange={(e) => setRateColor(e.target.value)} />
          </div>
          <button className="btn" onClick={onSaveRates} disabled={savingRates}>
            Save rates
          </button>
          {rateError && <p className="error">{rateError}</p>}
        </section>

        <section className="panel">
          <h2>Counter QR code</h2>
          <p className="muted">This QR is permanent. It keeps working when orders change.</p>
          {qr && <img src={qr} alt={`QR code for ${shop.name}`} className="qr-image" />}
          <p className="muted small">{shopLink(shop.id)}</p>
          <div className="qr-actions">
            <button className="btn" onClick={() => { const a = document.createElement('a'); a.href = qr; a.download = 'shop-qr.png'; a.click() }}>Download QR</button>
            <button className="btn" onClick={() => window.print()}>Print QR</button>
            <a className="btn" href={`https://wa.me/?text=${encodeURIComponent(shopLink(shop.id))}`} target="_blank" rel="noreferrer">Share on WhatsApp</a>
          </div>
        </section>
      </div>

      <footer className="site-footer">
        <a href="#/">Home</a>
        <button className="btn btn-link" onClick={() => supabase.auth.signOut().then(() => { window.location.hash = '#/login' })}>Sign out</button>
      </footer>
    </>
  )
}

async function writePrintView(win: Window, payload: { requestId?: string; orderId?: string; files: Order[] }) {
  // ... (print view writing logic)
  const html = `<!DOCTYPE html><html><head><title>Print</title></head><body><h1>Print</h1></body></html>`
  win.document.write(html)
  win.document.close()
  win.print()
}

function dedupeOrders(orders: Order[]): Order[] {
  const map = new Map<string, Order>()
  for (const o of orders) map.set(o.id, o)
  return [...map.values()]
}

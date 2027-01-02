import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { CircuitBreaker } from '../lib/breaker'
import { BUCKET, MAX_FILE_BYTES, supabase } from '../supabase'
import {
  createRequest,
  errorText,
  getRequest,
  getShop,
  type OrderStatus,
  type ShopPublic,
} from '../lib/api'
import { parsePageRange, type CardCrops, type ImageEdits } from '../lib/imaging'
import ImageEditor from '../components/ImageEditor'
import CardEditor from '../components/CardEditor'
import { IconUpload, IconCheck, IconPrinter, IconCheck as IconReady } from '../components/Icons'

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FILES = 20

type Stage = 'form' | 'sending' | 'sent'

type SavedFile = {
  name: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  pageRange: string
  note: string
  isCard: boolean
}

type SavedOrder = {
  customerName: string
  totalPages: number
  files: SavedFile[]
  requestId: string
  requestNo: number
  billAmount: number
}

type Item = {
  key: string
  kind: 'file' | 'card'
  original: File | null
  name: string
  mime: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  pageRange: string
  note: string
  editedBlob: Blob | null
  edits: ImageEdits | null
  cardFront: File | null
  cardBack: File | null
  cardBlob: Blob | null
  cardCrops: CardCrops | null
}

type CardEditorState = {
  key: string | null // null = new card
  front: File
  back: File
  frontUrl: string
  backUrl: string
  initialCrops: CardCrops | null
}

function savedKey(shopId: string): string {
  return `qrprint_order_${shopId}`
}

function loadSaved(shopId: string): SavedOrder | null {
  try {
    return JSON.parse(sessionStorage.getItem(savedKey(shopId)) || 'null') as SavedOrder | null
  } catch {
    return null
  }
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function statusLine(status: OrderStatus): string {
  if (status === 'printing') return 'Approved. Printing now.'
  if (status === 'printed') return 'Approved and printed. Collect your pages at the counter.'
  if (status === 'denied') return 'Denied by the shop.'
  if (status === 'failed') return 'Print failed. Please ask the shop.'
  if (status === 'expired') return 'Order expired. Please ask the shop.'
  return 'Waiting for the shop.'
}

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random())
}

function pagesLabel(file: SavedFile): string {
  if (file.isCard) return 'ID card page'
  const range = file.pageRange.trim()
  return `${file.pages} ${file.pages === 1 ? 'page' : 'pages'}${range ? ` (pages ${range})` : ''}`
}

function isShopOpenNow(shop: ShopPublic | null): boolean {
  if (!shop) return false
  if (!shop.is_open) return false
  if (shop.open_time && shop.close_time) {
    const now = new Date()
    const mins = now.getHours() * 60 + now.getMinutes()
    const [oh, om] = shop.open_time.split(':').map(Number)
    const [ch, cm] = shop.close_time.split(':').map(Number)
    const openMins = oh * 60 + om
    const closeMins = ch * 60 + cm
    if (mins < openMins || mins >= closeMins) return false
  }
  return true
}

function shortTime(value: string | null): string {
  return value ? value.slice(0, 5) : ''
}

export default function Shop({ shopId }: { shopId: string }) {
  const [shop, setShop] = useState<ShopPublic | null>(null)
  const [loadingShop, setLoadingShop] = useState(true)

  const [customerName, setCustomerName] = useState('')
  const [items, setItems] = useState<Item[]>([])

  const [stage, setStage] = useState<Stage>('form')
  const [error, setError] = useState('')
  const [fileError, setFileError] = useState('')
  const [requestId, setRequestId] = useState('')
  const [requestNo, setRequestNo] = useState(0)
  const [statuses, setStatuses] = useState<OrderStatus[]>([])
  const [savedFiles, setSavedFiles] = useState<SavedFile[]>([])
  const [billAmount, setBillAmount] = useState(0)
  const [paid, setPaid] = useState(false)
  const [payAmount, setPayAmount] = useState('')
  const [upiQr, setUpiQr] = useState('')
  const [savedTotalPages, setSavedTotalPages] = useState(0)
  const idemRef = useRef<string | null>(null)
  const pollBreaker = useRef(new CircuitBreaker())

  const overall = useMemo<OrderStatus | 'partial'>(() => {
    if (statuses.length === 0) return 'waiting'
    if (statuses.every((s) => s === 'waiting')) return 'waiting'
    if (statuses.every((s) => s === 'denied')) return 'denied'
    if (statuses.every((s) => s === 'expired')) return 'expired'
    if (statuses.every((s) => s === 'printed')) return 'printed'
    if (statuses.some((s) => s === 'failed')) return 'failed'
    if (statuses.every((s) => s === 'printing' || s === 'printed')) return statuses.some((s) => s === 'printing') ? 'printing' : 'printed'
    return 'partial'
  }, [statuses])

  const [imgEditor, setImgEditor] = useState<{ key: string; url: string } | null>(null)
  const [cardEditor, setCardEditor] = useState<CardEditorState | null>(null)

  useEffect(() => {
    let alive = true
    if (!UUID_RE.test(shopId)) {
      setLoadingShop(false)
      return
    }
    getShop(shopId)
      .then((s) => {
        if (!alive) return
        setShop(s)
        const saved = loadSaved(shopId)
        if (saved) {
          setCustomerName(saved.customerName)
          setSavedTotalPages(saved.totalPages || 0)
          setRequestId(saved.requestId || '')
          setRequestNo(saved.requestNo || 0)
          setSavedFiles(saved.files || [])
          setBillAmount(saved.billAmount || 0)
          setStage('sent')
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(errorText(e))
      })
      .finally(() => {
        if (alive) setLoadingShop(false)
      })
    return () => {
      alive = false
    }
  }, [shopId])

  useEffect(() => {
    if (billAmount > 0 && !payAmount) setPayAmount(String(billAmount))
  }, [billAmount, payAmount])

  useEffect(() => {
    if (!(shop?.collect_payment && shop?.upi_id) || overall !== 'printed') {
      setUpiQr('')
      return
    }
    let alive = true
    const link = `upi://pay?pa=${encodeURIComponent(shop.upi_id)}&pn=${encodeURIComponent(shop.upi_owner_name || shop.name)}&am=${Number(payAmount || billAmount).toFixed(2)}&cu=INR`
    ;(async () => {
      const { default: QRCode } = await import('qrcode')
      const url = await QRCode.toDataURL(link, { width: 180, margin: 1 })
      if (alive) setUpiQr(url)
    })().catch(() => {})
    return () => {
      alive = false
    }
  }, [shop, overall, payAmount, billAmount])

  useEffect(() => {
    if (!requestId) return
    let alive = true
    const refresh = async () => {
      if (document.hidden || !pollBreaker.current.canPass()) return
      try {
        const rows = await getRequest(requestId)
        pollBreaker.current.success()
        if (!rows) return
        const sorted = [...rows].sort((a, b) => a.file_index - b.file_index)
        if (alive) {
          setStatuses(sorted.map((r) => r.status))
          const totalBill = sorted.reduce((sum, r) => sum + (r.bill_amount || 0), 0)
          if (totalBill > 0) setBillAmount(totalBill)
          setPaid(Boolean(sorted[0]?.paid))
        }
      } catch {
        // Keep the last known status if the network blips.
        pollBreaker.current.failure()
      }
    }
    const onVisibility = () => {
      if (!document.hidden) refresh()
    }
    refresh()
    const timer = window.setInterval(refresh, 3000)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [requestId])

  // Release object URLs when the editors close.
  useEffect(() => {
    return () => {
      if (imgEditor) URL.revokeObjectURL(imgEditor.url)
    }
  }, [imgEditor])

  useEffect(() => {
    return () => {
      if (cardEditor) {
        URL.revokeObjectURL(cardEditor.frontUrl)
        URL.revokeObjectURL(cardEditor.backUrl)
      }
    }
  }, [cardEditor])

  function newItem(patch: Partial<Item>): Item {
    return {
      key: newKey(),
      kind: 'file',
      original: null,
      name: '',
      mime: '',
      pages: 1,
      copies: 1,
      colorMode: 'bw',
      sides: 'single',
      pageRange: '',
      note: '',
      editedBlob: null,
      edits: null,
      cardFront: null,
      cardBack: null,
      cardBlob: null,
      cardCrops: null,
      ...patch,
    }
  }

  function updateItem(key: string, patch: Partial<Item>) {
    setItems((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }

  function moveItem(index: number, direction: -1 | 1) {
    setItems((prev) => {
      const target = index + direction
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  function removeItem(key: string) {
    setItems((prev) => prev.filter((item) => item.key !== key))
  }

  async function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const picked = Array.from(input.files || [])
    input.value = ''
    setError('')
    setFileError('')
    if (picked.length === 0) return

    const remaining = Math.max(0, MAX_FILES - items.length)
    const added: Item[] = []
    let skippedForLimit = false

    for (const file of picked) {
      if (added.length >= remaining) {
        skippedForLimit = true
        continue
      }
      const pickedMime = MIME_BY_EXT[extOf(file.name)]
      if (!pickedMime) {
        setFileError(`Please choose valid files only. '${file.name}' is not a PDF, JPG or PNG.`)
        continue
      }
      if (file.size > MAX_FILE_BYTES) {
        setFileError(`File is too big. Maximum is 10 MB. '${file.name}' skipped.`)
        continue
      }
      try {
        let count = 1
        if (pickedMime === 'application/pdf') {
          const { PDFDocument } = await import('pdf-lib')
          const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true })
          count = doc.getPageCount()
        }
        if (count < 1 || count > 500) {
          setFileError(`This file has too many pages. Maximum is 500. '${file.name}' skipped.`)
          continue
        }
        added.push(
          newItem({
            original: file,
            name: file.name.slice(0, 200),
            mime: pickedMime,
            pages: count,
          }),
        )
      } catch {
        setFileError(`Could not read '${file.name}'. Try another PDF or image.`)
      }
    }

    if (skippedForLimit) setFileError(`Maximum ${MAX_FILES} files per request. Extra files skipped.`)
    if (added.length > 0) setItems((prev) => [...prev, ...added])
  }

  // ID card mode: pick front and back photos, then crop them into one A4 page.
  function onCardPhotos(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const picked = Array.from(input.files || [])
    input.value = ''
    setError('')
    setFileError('')
    if (picked.length === 0) return
    if (items.length >= MAX_FILES) {
      setFileError(`Maximum ${MAX_FILES} files per request.`)
      return
    }
    if (picked.length !== 2) {
      setFileError('Choose two photos for an ID card: first the front, then the back.')
      return
    }
    for (const file of picked) {
      const mime = MIME_BY_EXT[extOf(file.name)]
      if (!mime || mime === 'application/pdf') {
        setFileError('Card photos must be JPG or PNG images.')
        return
      }
      if (file.size > MAX_FILE_BYTES) {
        setFileError(`File is too big. Maximum is 10 MB. '${file.name}' skipped.`)
        return
      }
    }
    setCardEditor({
      key: null,
      front: picked[0],
      back: picked[1],
      frontUrl: URL.createObjectURL(picked[0]),
      backUrl: URL.createObjectURL(picked[1]),
      initialCrops: null,
    })
  }

  function openImageEditor(item: Item) {
    const blob: Blob | null = item.original
    if (!blob) return
    setImgEditor({ key: item.key, url: URL.createObjectURL(blob) })
  }

  function openCardEditor(item: Item) {
    if (!item.cardFront || !item.cardBack) return
    setCardEditor({
      key: item.key,
      front: item.cardFront,
      back: item.cardBack,
      frontUrl: URL.createObjectURL(item.cardFront),
      backUrl: URL.createObjectURL(item.cardBack),
      initialCrops: item.cardCrops,
    })
  }

  function closeImgEditor() {
    if (imgEditor) URL.revokeObjectURL(imgEditor.url)
    setImgEditor(null)
  }

  function closeCardEditor() {
    if (cardEditor) {
      URL.revokeObjectURL(cardEditor.frontUrl)
      URL.revokeObjectURL(cardEditor.backUrl)
    }
    setCardEditor(null)
  }

  async function onImageApply(blob: Blob, edits: ImageEdits) {
    if (!imgEditor) return
    updateItem(imgEditor.key, { editedBlob: blob, edits })
    closeImgEditor()
  }

  async function onCardApply(blob: Blob, crops: CardCrops) {
    if (!cardEditor) return
    if (cardEditor.key) {
      updateItem(cardEditor.key, { cardBlob: blob, cardCrops: crops })
    } else {
      const name = `${cardEditor.front.name} + ${cardEditor.back.name}`.slice(0, 200)
      setItems((prev) => [
        ...prev,
        newItem({
          kind: 'card',
          name,
          mime: 'image/jpeg',
          pages: 1,
          cardFront: cardEditor.front,
          cardBack: cardEditor.back,
          cardBlob: blob,
          cardCrops: crops,
        }),
      ])
    }
    closeCardEditor()
  }

  const totals = useMemo(() => {
    let pages = 0
    let bill = 0
    let bad = ''
    for (const item of items) {
      const selected = item.kind === 'card' ? [1] : parsePageRange(item.pageRange, item.pages)
      if (!selected) {
        bad = `Page range for '${item.name}' is not valid for 1 to ${item.pages} pages.`
        continue
      }
      pages += selected.length
      const rate = item.colorMode === 'color' ? (shop?.rate_color ?? 0) : (shop?.rate_bw ?? 0)
      bill += selected.length * item.copies * rate
    }
    return { pages, bill, bad }
  }, [items, shop])

  async function submit() {
    if (!shop || !customerName.trim() || items.length === 0 || totals.bad) return
    setError('')
    setStage('sending')
    try {
      for (const item of items) {
        if (item.kind === 'card' && !item.cardBlob) throw new Error(`Card '${item.name}' is not ready.`)
        if (item.kind === 'card' && !item.cardCrops) throw new Error(`Card '${item.name}' has no crop.`)
      }
      const uploadedPaths: string[] = []
      const requestFiles = []
      for (const item of items) {
        if (item.kind === 'card') {
          const frontExt = extOf(item.cardFront!.name) === 'jpeg' ? 'jpg' : extOf(item.cardFront!.name)
          const backExt = extOf(item.cardBack!.name) === 'jpeg' ? 'jpg' : extOf(item.cardBack!.name)
          const frontPath = `${shop.id}/${crypto.randomUUID()}.${frontExt}`
          const backPath = `${shop.id}/${crypto.randomUUID()}.${backExt}`
          const composedPath = `${shop.id}/${crypto.randomUUID()}.jpg`
          const uploads = [
            supabase.storage.from(BUCKET).upload(frontPath, item.cardFront!, { contentType: MIME_BY_EXT[frontExt] || 'image/jpeg', upsert: false }),
            supabase.storage.from(BUCKET).upload(backPath, item.cardBack!, { contentType: MIME_BY_EXT[backExt] || 'image/jpeg', upsert: false }),
            supabase.storage.from(BUCKET).upload(composedPath, item.cardBlob!, { contentType: 'image/jpeg', upsert: false }),
          ]
          uploadedPaths.push(frontPath, backPath, composedPath)
          for (const result of await Promise.all(uploads)) {
            if (result.error) throw new Error(`Upload failed: ${result.error.message}`)
          }
          requestFiles.push({
            filePath: composedPath,
            fileName: item.name,
            mimeType: 'image/jpeg',
            pages: 1,
            copies: item.copies,
            colorMode: item.colorMode,
            sides: item.sides,
            pageRange: '',
            note: item.note.trim(),
            editedPath: null,
            isCard: true,
            cardFrontPath: frontPath,
            cardBackPath: backPath,
            cardCrops: item.cardCrops,
          })
        } else {
          const file = item.original!
          const ext = extOf(file.name) === 'jpeg' ? 'jpg' : extOf(file.name)
          const path = `${shop.id}/${crypto.randomUUID()}.${ext}`
          const { error: uploadError } = await supabase.storage
            .from(BUCKET)
            .upload(path, file, { contentType: item.mime, upsert: false })
          if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)
          uploadedPaths.push(path)
          let editedPath: string | null = null
          if (item.editedBlob) {
            editedPath = `${shop.id}/${crypto.randomUUID()}.jpg`
            const { error: editError } = await supabase.storage
              .from(BUCKET)
              .upload(editedPath, item.editedBlob, { contentType: 'image/jpeg', upsert: false })
            if (editError) throw new Error(`Upload failed: ${editError.message}`)
            uploadedPaths.push(editedPath)
          }
          requestFiles.push({
            filePath: path,
            fileName: item.name,
            mimeType: item.mime,
            pages: item.pages,
            copies: item.copies,
            colorMode: item.colorMode,
            sides: item.sides,
            pageRange: item.pageRange.trim(),
            note: item.note.trim(),
            editedPath,
            isCard: false,
            cardFrontPath: null,
            cardBackPath: null,
            cardCrops: null,
          })
        }
      }

      try {
        if (!idemRef.current) idemRef.current = crypto.randomUUID()
        const created = await createRequest({
          shopId: shop.id,
          customerName: customerName.trim(),
          files: requestFiles,
          idempotencyKey: idemRef.current,
        })
        idemRef.current = null

        const rid = created[0]?.request_id || ''
        const rno = created[0]?.request_no || 0
        const totalBill = created.reduce((sum, o) => sum + (o.bill_amount || 0), 0)
        setRequestId(rid)
        setRequestNo(rno)
        setBillAmount(totalBill)
        setPaid(false)
        setPayAmount(String(totalBill))
        setStatuses(created.map((o) => o.status))
        setStage('sent')

        const fileInfo: SavedFile[] = items.map((item) => ({
          name: item.name,
          pages: item.pages,
          copies: item.copies,
          colorMode: item.colorMode,
          sides: item.sides,
          pageRange: item.kind === 'card' ? '' : item.pageRange.trim(),
          note: item.note.trim(),
          isCard: item.kind === 'card',
        }))
        setSavedFiles(fileInfo)
        setSavedTotalPages(totals.pages)
        sessionStorage.setItem(
          savedKey(shop.id),
          JSON.stringify({
            customerName: customerName.trim(),
            totalPages: totals.pages,
            files: fileInfo,
            requestId: rid,
            requestNo: rno,
            billAmount: totalBill,
          }),
        )
      } catch (createErr) {
        // No order exists. Remove the uploaded files.
        if (uploadedPaths.length) {
          await supabase.storage.from(BUCKET).remove(uploadedPaths).catch(() => {})
        }
        throw createErr
      }
    } catch (e) {
      setError(errorText(e))
      setStage('form')
    }
  }

  function reset() {
    if (shop) sessionStorage.removeItem(savedKey(shop.id))
    setItems([])
    setSavedFiles([])
    setRequestId('')
    setRequestNo(0)
    setSavedTotalPages(0)
    setBillAmount(0)
    setError('')
    setFileError('')
    idemRef.current = null
    setStage('form')
  }

  if (loadingShop) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">Print at</p>
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-sub" />
          <section className="card">
            <div className="skeleton skeleton-line short" />
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line short" />
          </section>
        </div>
      </main>
    )
  }

  const openNow = isShopOpenNow(shop)

  if (!shop || !shop.active) {
    return (
      <main className="page">
        <div className="wrap">
          <section className="card">
            <h1>Shop not available</h1>
            <p className="muted">
              {shop ? 'This shop is switched off. Please ask the shop staff.' : 'Check the QR code again.'}
            </p>
            {error && <p className="alert error">{error}</p>}
          </section>
        </div>
      </main>
    )
  }

  const overallLine =
    overall === 'partial'
      ? 'Some files are approved and some are denied. Check each file below.'
      : overall === 'printing'
        ? 'All files are approved. Printing now.'
        : overall === 'printed'
          ? 'All files are printed. Collect your pages at the counter.'
          : overall === 'denied'
            ? 'All files were denied by the shop.'
            : overall === 'failed'
              ? 'A file failed to print. Please ask the shop.'
              : statusLine(overall)

  if (!openNow && stage !== 'sent') {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">Print at</p>
          <h1>{shop?.name}</h1>
          <section className="card">
            <h2>Shop is closed</h2>
            <p className="muted">{shop?.closed_message || 'The shop is closed right now. Please try again later.'}</p>
            {shop?.open_time && shop?.close_time && (
              <p className="muted">Opening hours: {shortTime(shop.open_time)} to {shortTime(shop.close_time)}</p>
            )}
          </section>
        </div>
      </main>
    )
  }

  if (stage === 'sent') {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">{shop.name}</p>

          <section className="card">
            <p className="muted" style={{ marginBottom: 6 }}>
              Request number
            </p>
            <div className="order-no" style={{ fontSize: '52px', fontWeight: '800', margin: '6px 0 12px', color: 'var(--brand-dark)', lineHeight: '1', marginBottom: '8px' }}>
              #{requestNo}
            </div>
            <div className="status-steps">
              {[
                { key: 'uploaded', label: 'Uploaded', Icon: IconUpload },
                { key: 'approved', label: 'Approved', Icon: IconCheck },
                { key: 'printing', label: 'Printing', Icon: IconPrinter },
                { key: 'ready', label: 'Ready', Icon: IconReady },
              ].map((s, i) => {
                const stepIndex =
                  overall === 'waiting' ? 0 :
                  overall === 'printing' ? 2 :
                  overall === 'printed' ? 3 :
                  overall === 'denied' ? 0 :
                  overall === 'failed' ? 2 : 1
                const done = i < stepIndex
                const active = i === stepIndex
                return (
                  <div key={s.key} className={`status-step ${done ? 'done' : active ? 'active' : ''}`}>
                    <s.Icon size={16} />
                    <span>{s.label}</span>
                  </div>
                )
              })}
            </div>
            <div style={{ marginTop: 8 }}>
              <span className={`badge ${overall}`}>
                {overallLine}
              </span>
            </div>
            {savedFiles.length > 0 && (
              <ul className="order-list" style={{ marginTop: 10 }}>
                {savedFiles.map((f, i) => (
                  <li className="order-item" key={i}>
                    <div className="order-top">
                      <span className="file-name">
                        {requestNo}.{i + 1} {f.name}
                      </span>
                      <span className={`badge ${statuses[i] || 'waiting'}`}>
                        {statuses[i] ? statusLine(statuses[i]) : 'Waiting for the shop.'}
                      </span>
                    </div>
                    <div className="order-meta">
                      {f.isCard ? 'ID card page' : pagesLabel(f)} · {f.copies} {f.copies === 1 ? 'copy' : 'copies'} ·{' '}
                      {f.colorMode === 'color' ? 'Colour' : 'Black and white'} · {f.sides === 'duplex' ? 'Both sides' : 'One side'}
                    </div>
                    {f.note && <div className="order-meta">Note: {f.note}</div>}
                  </li>
                ))}
              </ul>
            )}
            <div className="summary-box">
              <div>
                <span>Customer</span>
                <b>{customerName.trim() || '-'}</b>
              </div>
              <div>
                <span>Total pages</span>
                <b>{savedTotalPages || '-'}</b>
              </div>
              {billAmount > 0 && (
                <div>
                  <span>Bill amount</span>
                  <b style={{ fontSize: '1.2rem', color: 'var(--brand)' }}>₹{billAmount}</b>
                </div>
              )}
            </div>
            <p className="small muted" style={{ marginTop: 10 }}>
              Bill amount: ₹{billAmount}. Final bill is confirmed at the counter.
            </p>
            {shop.collect_payment && shop.upi_id && overall === 'printed' && (
              <section className="card" style={{ marginTop: 10 }}>
                <h3>Payment</h3>
                <div className="summary-box" style={{ marginBottom: 10 }}>
                  <div>
                    <span>Amount due</span>
                    {shop.upi_amount_editable ? (
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={payAmount}
                        onChange={(e) => setPayAmount(e.target.value)}
                        style={{ width: 100 }}
                      />
                    ) : (
                      <b style={{ fontSize: '1.2rem', color: 'var(--brand)' }}>₹{billAmount}</b>
                    )}
                  </div>
                  <div>
                    <span>UPI ID</span>
                    <b>{shop.upi_id}</b>
                  </div>
                </div>
                {shop.upi_owner_name && <p className="small muted">Pay to: {shop.upi_owner_name}</p>}
                <div className="row" style={{ marginTop: 8 }}>
                  <a
                    className="btn"
                    href={`upi://pay?pa=${encodeURIComponent(shop.upi_id)}&pn=${encodeURIComponent(shop.upi_owner_name || shop.name)}&am=${Number(payAmount || billAmount).toFixed(2)}&cu=INR`}
                  >
                    Pay with UPI app
                  </a>
                </div>
                {upiQr && (
                  <div style={{ marginTop: 10, textAlign: 'center' }}>
                    <img src={upiQr} alt="UPI payment QR" width={180} height={180} />
                    <p className="small muted">Scan to pay on desktop.</p>
                  </div>
                )}
                {shop.upi_qr_path && (
                  <div style={{ marginTop: 10, textAlign: 'center' }}>
                    <img src={supabase.storage.from('shop-assets').getPublicUrl(shop.upi_qr_path).data.publicUrl} alt="Owner UPI QR" width={180} height={180} />
                    <p className="small muted">Owner UPI QR.</p>
                  </div>
                )}
                {paid && <p className="alert ok" style={{ marginTop: 8 }}>Payment confirmed by the shop.</p>}
              </section>
            )}
            <p className="small muted" style={{ marginTop: 4 }}>
              Keep this page open. The status updates by itself.
            </p>
            <button className="btn secondary" type="button" onClick={reset} style={{ marginTop: 8 }}>
              Send another file
            </button>
          </section>
        </div>
      </main>
    )
  }

  const busy = stage === 'sending'

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">Print at</p>
        <h1>{shop.name}</h1>
        <p className="muted">
          {openNow ? <span className="badge open">Open now</span> : <span className="badge closed">Closed</span>}
          {shop.open_time && shop.close_time ? ` Hours: ${shortTime(shop.open_time)} - ${shortTime(shop.close_time)}. ` : ' '}
          Upload your files. The shop will approve and print them.
        </p>

        {error && <p className="alert error">{error}</p>}
        <section className="card">
          <div className="field">
            <label htmlFor="customer-name">Your name</label>
            <input
              id="customer-name"
              type="text"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              maxLength={80}
              autoComplete="name"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="file">Choose your files</label>
            <label className="file-box" htmlFor="file">
              {items.length > 0 ? (
                <>
                  <span className="file-name">{items.length} file(s) selected</span>
                  <br />
                  <span className="small muted">
                    Total: {totals.pages} {totals.pages === 1 ? 'page' : 'pages'}
                  </span>
                </>
              ) : (
                <span>Tap here to choose PDF, JPG or PNG files (up to 20 files, 10 MB each)</span>
              )}
              <input
                id="file"
                type="file"
                multiple
                accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                onChange={onFileChange}
              />
            </label>
            <label className="file-box" style={{ marginTop: 8 }}>
              <span>
                <b>ID card mode:</b> tap to choose 2 photos (front and back). They go on one A4 page at real card size.
              </span>
              <input
                type="file"
                multiple
                accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                onChange={onCardPhotos}
              />
            </label>
            {fileError && (
              <p className="alert error" style={{ marginTop: 8, marginBottom: 0 }}>
                {fileError}
              </p>
            )}
          </div>

          {items.length > 0 && (
            <div className="field">
              <label>Files and print settings</label>
              <ul className="order-list">
                {items.map((item, index) => {
                  const selected = item.kind === 'card' ? [1] : parsePageRange(item.pageRange, item.pages)
                  const rangeBad = !selected
                  const isImage = item.kind === 'file' && item.mime.startsWith('image/')
                  return (
                    <li className="order-item" key={item.key}>
                      <div className="order-top">
                        <span className="file-name">
                          {index + 1}. {item.name}
                        </span>
                        <span className="row" style={{ marginLeft: 'auto', gap: 4 }}>
                          <button type="button" className="btn secondary small-btn" onClick={() => moveItem(index, -1)} disabled={index === 0} aria-label="Move up">
                            ↑
                          </button>
                          <button type="button" className="btn secondary small-btn" onClick={() => moveItem(index, 1)} disabled={index === items.length - 1} aria-label="Move down">
                            ↓
                          </button>
                          <button type="button" className="btn danger small-btn" onClick={() => removeItem(item.key)}>
                            Remove
                          </button>
                        </span>
                      </div>
                      <div className="order-meta">
                        {item.kind === 'card' ? 'ID card page (A4)' : `${item.pages} ${item.pages === 1 ? 'page' : 'pages'} · ${(item.original!.size / 1024 / 1024).toFixed(2)} MB`}
                        {item.editedBlob && <> · Edited image</>}
                      </div>

                      {isImage && (
                        <div className="order-actions">
                          <button type="button" className="btn secondary small-btn" onClick={() => openImageEditor(item)}>
                            {item.editedBlob ? 'Edit image again' : 'Edit image'}
                          </button>
                          {item.editedBlob && (
                            <button type="button" className="btn secondary small-btn" onClick={() => updateItem(item.key, { editedBlob: null, edits: null })}>
                              Use original
                            </button>
                          )}
                        </div>
                      )}
                      {item.kind === 'card' && (
                        <div className="order-actions">
                          <button type="button" className="btn secondary small-btn" onClick={() => openCardEditor(item)}>
                            Adjust card crop
                          </button>
                        </div>
                      )}

                      <div className="file-settings">
                        <div className="field">
                          <label>Copies</label>
                          <div className="stepper">
                            <button type="button" aria-label="Fewer copies" onClick={() => updateItem(item.key, { copies: Math.max(1, item.copies - 1) })}>
                              −
                            </button>
                            <span>{item.copies}</span>
                            <button type="button" aria-label="More copies" onClick={() => updateItem(item.key, { copies: Math.min(50, item.copies + 1) })}>
                              +
                            </button>
                          </div>
                        </div>
                        <div className="field">
                          <label>Colour</label>
                          <div className="seg">
                            <button type="button" className={item.colorMode === 'bw' ? 'active' : ''} onClick={() => updateItem(item.key, { colorMode: 'bw' })}>
                              Black and white
                            </button>
                            <button type="button" className={item.colorMode === 'color' ? 'active' : ''} onClick={() => updateItem(item.key, { colorMode: 'color' })}>
                              Colour
                            </button>
                          </div>
                        </div>
                        <div className="field">
                          <label>Sides</label>
                          <div className="seg">
                            <button type="button" className={item.sides === 'single' ? 'active' : ''} onClick={() => updateItem(item.key, { sides: 'single' })}>
                              One side
                            </button>
                            <button type="button" className={item.sides === 'duplex' ? 'active' : ''} onClick={() => updateItem(item.key, { sides: 'duplex' })}>
                              Both sides
                            </button>
                          </div>
                        </div>
                        {item.kind === 'file' && item.pages > 1 && (
                          <div className="field">
                            <label htmlFor={`range-${item.key}`}>Pages (all pages, or a range like 1-3)</label>
                            <input
                              id={`range-${item.key}`}
                              type="text"
                              value={item.pageRange}
                              placeholder={`All pages (1-${item.pages})`}
                              maxLength={200}
                              onChange={(e) => updateItem(item.key, { pageRange: e.target.value })}
                            />
                            <span className={`small ${rangeBad ? 'error-text' : 'muted'}`}>
                              {rangeBad ? `Enter pages from 1 to ${item.pages}, for example 1-3.` : `${item.pages} pages in this file${selected ? `; ${selected.length} selected` : ''}.`}
                            </span>
                          </div>
                        )}
                        <div className="field">
                          <label htmlFor={`note-${item.key}`}>Note to the shop (optional)</label>
                          <input
                            id={`note-${item.key}`}
                            type="text"
                            value={item.note}
                            placeholder="For example: print only the last page"
                            maxLength={300}
                            onChange={(e) => updateItem(item.key, { note: e.target.value })}
                          />
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {items.length > 0 && (
            <div className="summary-box" style={{ marginBottom: 10 }}>
              <div>
                <span>Total pages</span>
                <b>{totals.pages}</b>
              </div>
              <div>
                <span>Estimated total</span>
                <b style={{ fontSize: '1.3rem', color: 'var(--brand)' }}>₹{Math.round(totals.bill * 100) / 100}</b>
              </div>
            </div>
          )}
          {totals.bad && items.length > 0 && (
            <p className="alert error" style={{ marginBottom: 10 }}>
              {totals.bad}
            </p>
          )}
          <p className="small muted" style={{ marginTop: 4, marginBottom: 10 }}>
            Final bill is confirmed at the counter.
          </p>

          <button
            className={busy ? 'btn secondary' : 'btn'}
            type="button"
            disabled={busy || !customerName.trim() || items.length === 0 || Boolean(totals.bad)}
            onClick={submit}
          >
            {busy ? <><span className="spinner" /> Sending to shop...</> : 'Send to shop'}
          </button>
        </section>
      </div>

      {imgEditor && (
        <ImageEditor
          src={imgEditor.url}
          title="Edit image before upload"
          onCancel={closeImgEditor}
          onApply={onImageApply}
        />
      )}
      {cardEditor && (
        <CardEditor
          frontSrc={cardEditor.frontUrl}
          backSrc={cardEditor.backUrl}
          initialCrops={cardEditor.initialCrops}
          title={cardEditor.key ? 'Adjust ID card crop' : 'ID card print mode'}
          onCancel={closeCardEditor}
          onApply={onCardApply}
        />
      )}
    </main>
  )
}
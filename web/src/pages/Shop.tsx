import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { PDFDocument } from 'pdf-lib'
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

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FILES = 20

type Stage = 'form' | 'sending' | 'sent'

type SavedOrder = {
  customerName: string
  totalPages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
  files: Array<{ name: string; pages: number }>
  requestId: string
  requestNo: number
  billAmount: number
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

export default function Shop({ shopId }: { shopId: string }) {
  const [shop, setShop] = useState<ShopPublic | null>(null)
  const [loadingShop, setLoadingShop] = useState(true)

  const [customerName, setCustomerName] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [fileMimes, setFileMimes] = useState<string[]>([])
  const [filePages, setFilePages] = useState<number[]>([])
  const [totalPages, setTotalPages] = useState(0)
  const [copies, setCopies] = useState(1)
  const [colorMode, setColorMode] = useState<'bw' | 'color'>('bw')
  const [sides, setSides] = useState<'single' | 'duplex'>('single')

  const [stage, setStage] = useState<Stage>('form')
  const [error, setError] = useState('')
  const [fileError, setFileError] = useState('')
  const [requestId, setRequestId] = useState('')
  const [requestNo, setRequestNo] = useState(0)
  const [statuses, setStatuses] = useState<OrderStatus[]>([])
  const [savedFiles, setSavedFiles] = useState<Array<{ name: string; pages: number }>>([])
  const [billAmount, setBillAmount] = useState(0)
  const idemRef = useRef<string | null>(null)
  const pollBreaker = useRef(new CircuitBreaker())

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
          setTotalPages(saved.totalPages || 0)
          setCopies(saved.copies)
          setColorMode(saved.colorMode)
          setSides(saved.sides)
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
    if (!requestId) return
    let alive = true
    const refresh = async () => {
      if (document.hidden || !pollBreaker.current.canPass()) return
      try {
        const rows = await getRequest(requestId)
        pollBreaker.current.success()
        if (!rows) return
        const sorted = [...rows].sort((a, b) => a.file_index - b.file_index)
        if (alive) setStatuses(sorted.map((r) => r.status))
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

  async function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const picked = Array.from(input.files || [])
    input.value = ''
    setError('')
    setFileError('')
    if (picked.length === 0) return

    // Validate each file
    const validFiles: File[] = []
    const validMimes: string[] = []
    const validPages: number[] = []

    for (const file of picked) {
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
          const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true })
          count = doc.getPageCount()
        }
        if (count < 1 || count > 500) {
          setFileError(`This file has too many pages. Maximum is 500. '${file.name}' skipped.`)
          continue
        }
        validFiles.push(file)
        validMimes.push(pickedMime)
        validPages.push(count)
      } catch {
        setFileError(`Could not read '${file.name}'. Try another PDF or image.`)
        continue
      }
    }

    if (validFiles.length === 0) return

    // Keep the request small so upload and print stay fast and safe.
    const remaining = Math.max(0, MAX_FILES - files.length)
    const acceptedFiles = validFiles.slice(0, remaining)
    const acceptedMimes = validMimes.slice(0, remaining)
    const acceptedPages = validPages.slice(0, remaining)
    if (acceptedFiles.length < validFiles.length) {
      setFileError(`Maximum ${MAX_FILES} files per request. Extra files skipped.`)
    }
    if (acceptedFiles.length === 0) return

    // Append new files to existing list (allow adding more files before sending)
    setFiles((prev) => [...prev, ...acceptedFiles])
    setFileMimes((prev) => [...prev, ...acceptedMimes])
    setFilePages((prev) => [...prev, ...acceptedPages])
    setTotalPages((prev) => prev + acceptedPages.reduce((a, b) => a + b, 0))
    setSavedFiles((prev) => [...prev, ...acceptedFiles.map((f, i) => ({ name: f.name, pages: acceptedPages[i] }))])
  }

  async function submit() {
    if (!shop || !customerName.trim() || totalPages < 1) return
    setError('')
    setStage('sending')
    try {
      const uploadedFiles: Array<{ filePath: string; fileName: string; mimeType: string; pages: number }> = []
      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i]
          const ext = extOf(file.name) === 'jpeg' ? 'jpg' : extOf(file.name)
          const path = `${shop.id}/${crypto.randomUUID()}.${ext}`
          const { error: uploadError } = await supabase.storage
            .from(BUCKET)
            .upload(path, file, { contentType: fileMimes[i], upsert: false })
          if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)
          uploadedFiles.push({
            filePath: path,
            fileName: file.name.slice(0, 200),
            mimeType: fileMimes[i],
            pages: filePages[i],
          })
        }
      } catch (uploadErr) {
        // No order exists yet. Remove the files uploaded so far.
        if (uploadedFiles.length) {
          await supabase.storage.from(BUCKET).remove(uploadedFiles.map((f) => f.filePath)).catch(() => {})
        }
        throw uploadErr
      }

      if (!idemRef.current) idemRef.current = crypto.randomUUID()
      const created = await createRequest({
        shopId: shop.id,
        customerName: customerName.trim(),
        copies,
        colorMode,
        sides,
        files: uploadedFiles,
        idempotencyKey: idemRef.current,
      })
      idemRef.current = null

      const rid = created[0]?.request_id || ''
      const rno = created[0]?.request_no || 0
      const totalBill = created.reduce((sum, o) => sum + (o.bill_amount || 0), 0)
      setRequestId(rid)
      setRequestNo(rno)
      setBillAmount(totalBill)
      setStatuses(created.map((o) => o.status))
      setStage('sent')

      const fileInfo = created.map((_, i) => ({ name: files[i].name, pages: filePages[i] }))
      sessionStorage.setItem(savedKey(shop.id), JSON.stringify({
        customerName: customerName.trim(),
        totalPages,
        copies,
        colorMode,
        sides,
        files: fileInfo,
        requestId: rid,
        requestNo: rno,
        billAmount: totalBill,
      }))

      // Tiny success pulse (CSS handles via badge animation)
      // No-op placeholder to keep the flow; reduced-motion respected by CSS.
    } catch (e) {
      setError(errorText(e))
      setStage('form')
    }
  }

  function reset() {
    if (shop) sessionStorage.removeItem(savedKey(shop.id))
    setFiles([])
    setFileMimes([])
    setFilePages([])
    setTotalPages(0)
    setSavedFiles([])
    setRequestId('')
    setRequestNo(0)
    setCopies(1)
    setColorMode('bw')
    setSides('single')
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

  const overall: OrderStatus | 'partial' =
    statuses.length === 0
      ? 'waiting'
      : statuses.every((s) => s === 'waiting')
        ? 'waiting'
        : statuses.every((s) => s === 'denied')
          ? 'denied'
          : statuses.every((s) => s === 'expired')
            ? 'expired'
            : statuses.every((s) => s === 'printed')
              ? 'printed'
              : statuses.some((s) => s === 'failed')
                ? 'failed'
                : statuses.every((s) => s === 'printing' || s === 'printed')
                  ? 'printing'
                  : 'partial'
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

  const summary = (
    <div className="summary-box">
      <div>
        <span>Customer</span>
        <b>{customerName.trim() || '-'}</b>
      </div>
      <div>
        <span>Pages</span>
        <b>{totalPages || '-'}</b>
      </div>
      <div>
        <span>Copies</span>
        <b>{copies}</b>
      </div>
      <div>
        <span>Colour</span>
        <b>{colorMode === 'color' ? 'Colour' : 'Black and white'}</b>
      </div>
      <div>
        <span>Sides</span>
        <b>{sides === 'duplex' ? 'Both sides' : 'One side'}</b>
      </div>
      {billAmount > 0 && (
        <div>
          <span>Bill amount</span>
          <b style={{ fontSize: '1.2rem', color: 'var(--brand)' }}>₹{billAmount}</b>
        </div>
      )}
    </div>
  )

  if (stage === 'sent') {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">{shop.name}</p>

          <section className="card">
            <p className="muted" style={{ marginBottom: 6 }}>
              Request number
            </p>
            <div className="order-no" style={{ fontSize: '52px', fontWeight: '900', margin: '6px 0 12px', background: 'linear-gradient(135deg,#6366f1 0%,#ec4899 100%)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', lineHeight: '1', marginBottom: '8px' }}>
              #{requestNo}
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
                      {f.pages} {f.pages === 1 ? 'page' : 'pages'}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {summary}
            <p className="small muted" style={{ marginTop: 10 }}>
              Bill amount: ₹{billAmount}. Final bill is confirmed at the counter.
            </p>
            <p className="small muted" style={{ marginTop: 4 }}>
              Keep this page open. The status updates by itself.
            </p>
            <button
              className="btn secondary"
              type="button"
              onClick={reset}
              style={{ marginTop: 8 }}
            >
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
              {files.length > 0 ? (
                <>
                  <span className="file-name">{files.length} file(s) selected</span>
                  <br />
                  <span className="small muted">
                    Total: {totalPages} {totalPages === 1 ? 'page' : 'pages'}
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
            {fileError && (
              <p className="alert error" style={{ marginTop: 8, marginBottom: 0 }}>
                {fileError}
              </p>
            )}
            {files.length > 0 && (
              <ul className="order-list" style={{ marginTop: 8 }}>
                {files.map((f, i) => (
                  <li className="order-item" key={i}>
                    <div className="order-top">
                      <span className="file-name">{f.name}</span>
                      <button
                        type="button"
                        className="btn danger small-btn"
                        style={{ marginLeft: 'auto' }}
                        onClick={() => {
                          setFiles((prev) => prev.filter((_, idx) => idx !== i))
                          setFileMimes((prev) => prev.filter((_, idx) => idx !== i))
                          setFilePages((prev) => prev.filter((_, idx) => idx !== i))
                          setTotalPages((prev) => Math.max(0, prev - filePages[i]))
                        }}
                      >
                        Remove
                      </button>
                    </div>
                    <div className="order-meta">
                      {filePages[i]} {filePages[i] === 1 ? 'page' : 'pages'} · {(f.size / 1024 / 1024).toFixed(2)} MB
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="field">
            <label>Number of copies</label>
            <div className="stepper">
              <button
                type="button"
                aria-label="Fewer copies"
                onClick={() => setCopies((c) => Math.max(1, c - 1))}
              >
                −
              </button>
              <span>{copies}</span>
              <button
                type="button"
                aria-label="More copies"
                onClick={() => setCopies((c) => Math.min(50, c + 1))}
              >
                +
              </button>
            </div>
          </div>

          <div className="field">
            <label>Colour</label>
            <div className="seg">
              <button
                type="button"
                className={colorMode === 'bw' ? 'active' : ''}
                onClick={() => setColorMode('bw')}
              >
                Black and white
              </button>
              <button
                type="button"
                className={colorMode === 'color' ? 'active' : ''}
                onClick={() => setColorMode('color')}
              >
                Colour
              </button>
            </div>
          </div>

          <div className="field">
            <label>Sides</label>
            <div className="seg">
              <button
                type="button"
                className={sides === 'single' ? 'active' : ''}
                onClick={() => setSides('single')}
              >
                One side
              </button>
              <button
                type="button"
                className={sides === 'duplex' ? 'active' : ''}
                onClick={() => setSides('duplex')}
              >
                Both sides
              </button>
            </div>
          </div>

          {files.length > 0 && (
            <div className="field">
              <label>Summary</label>
              <ul className="order-list" style={{ marginBottom: 10 }}>
                {files.map((f, i) => (
                  <li key={i} className="order-meta">
                    {f.name} - {filePages[i]} {filePages[i] === 1 ? 'page' : 'pages'}
                  </li>
                ))}
              </ul>
              <p className="order-meta"><b>Total pages: {totalPages}</b></p>
            </div>
          )}

          {files.length > 0 && (
            <div className="summary-box" style={{ marginBottom: 10 }}>
              <div>
                <span>Estimated total</span>
                <b style={{ fontSize: '1.3rem', color: 'var(--brand)' }}>
                  ₹{totalPages * copies * (colorMode === 'color' ? shop.rate_color : shop.rate_bw)}
                </b>
              </div>
              <div>
                <span>Rate per page</span>
                <b>₹{colorMode === 'color' ? shop.rate_color : shop.rate_bw}</b>
              </div>
            </div>
          )}
          <p className="small muted" style={{ marginTop: 4, marginBottom: 10 }}>
            Final bill is confirmed at the counter.
          </p>

          <button
            className={busy ? 'btn secondary' : 'btn'}
            type="button"
            disabled={busy || !customerName.trim() || totalPages < 1}
            onClick={submit}
          >
            {busy ? <><span className="spinner" /> Sending to shop...</> : 'Send to shop'}
          </button>
        </section>
      </div>
    </main>
  )
}

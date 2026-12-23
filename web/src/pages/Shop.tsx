import { useEffect, useState, type ChangeEvent } from 'react'
import { PDFDocument } from 'pdf-lib'
import { BUCKET, MAX_FILE_BYTES, supabase } from '../supabase'
import {
  createOrder,
  errorText,
  getOrder,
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

type Stage = 'form' | 'sending' | 'sent'

type SavedOrder = {
  id: string
  orderNo: number
  customerName: string
  fileName: string
  pages: number
  copies: number
  colorMode: 'bw' | 'color'
  sides: 'single' | 'duplex'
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
  if (status === 'printing') return 'Printing your file.'
  if (status === 'printed') return 'Ready. Collect your pages at the counter.'
  if (status === 'denied') return 'Denied by the shop.'
  if (status === 'failed') return 'Print failed. Please ask the shop.'
  if (status === 'expired') return 'Order expired. Please ask the shop.'
  return 'Waiting for the shop.'
}

export default function Shop({ shopId }: { shopId: string }) {
  const [shop, setShop] = useState<ShopPublic | null>(null)
  const [loadingShop, setLoadingShop] = useState(true)

  const [customerName, setCustomerName] = useState('')
  const [fileName, setFileName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [mime, setMime] = useState('')
  const [pages, setPages] = useState(0)
  const [copies, setCopies] = useState(1)
  const [colorMode, setColorMode] = useState<'bw' | 'color'>('bw')
  const [sides, setSides] = useState<'single' | 'duplex'>('single')

  const [stage, setStage] = useState<Stage>('form')
  const [error, setError] = useState('')
  const [fileError, setFileError] = useState('')
  const [orderId, setOrderId] = useState('')
  const [orderNo, setOrderNo] = useState(0)
  const [status, setStatus] = useState<OrderStatus>('waiting')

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
          setFileName(saved.fileName)
          setPages(saved.pages)
          setCopies(saved.copies)
          setColorMode(saved.colorMode)
          setSides(saved.sides)
          setOrderId(saved.id)
          setOrderNo(saved.orderNo)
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
    if (!orderId) return
    let alive = true
    const refresh = async () => {
      try {
        const row = await getOrder(orderId)
        if (alive && row) setStatus(row.status)
      } catch {
        // Keep the last known status if the network blips.
      }
    }
    refresh()
    const timer = window.setInterval(refresh, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [orderId])

  async function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const picked = input.files?.[0]
    input.value = ''
    setError('')
    setFileError('')
    if (!picked) return

    const pickedMime = MIME_BY_EXT[extOf(picked.name)]
    if (!pickedMime) {
      setFile(null)
      setPages(0)
      setFileError('Please choose a PDF, JPG or PNG file.')
      return
    }
    if (picked.size > MAX_FILE_BYTES) {
      setFile(null)
      setPages(0)
      setFileError('File is too big. Maximum size is 10 MB.')
      return
    }
    try {
      let count = 1
      if (pickedMime === 'application/pdf') {
        const doc = await PDFDocument.load(await picked.arrayBuffer(), { ignoreEncryption: true })
        count = doc.getPageCount()
      }
      if (count < 1 || count > 500) {
        setFile(null)
        setPages(0)
        setFileError('This file has too many pages. Maximum is 500.')
        return
      }
      setFile(picked)
      setFileName(picked.name)
      setMime(pickedMime)
      setPages(count)
    } catch {
      setFile(null)
      setPages(0)
      setFileError('Could not read this file. Try another PDF or image.')
    }
  }

  async function submit() {
    if (!file || !shop || pages < 1 || !customerName.trim()) return
    setError('')
    setStage('sending')
    try {
      const ext = extOf(file.name) === 'jpeg' ? 'jpg' : extOf(file.name)
      const path = `${shop.id}/${crypto.randomUUID()}.${ext}`
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(path, file, { contentType: mime, upsert: false })
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)

      const created = await createOrder({
        shopId: shop.id,
        customerName: customerName.trim(),
        filePath: path,
        fileName: file.name.slice(0, 200),
        mimeType: mime,
        pages,
        copies,
        colorMode,
        sides,
      })
      const saved: SavedOrder = {
        id: created.id,
        orderNo: created.order_no,
        customerName: customerName.trim(),
        fileName: file.name,
        pages,
        copies,
        colorMode,
        sides,
      }
      sessionStorage.setItem(savedKey(shop.id), JSON.stringify(saved))
      setOrderId(created.id)
      setOrderNo(created.order_no)
      setStatus(created.status)
      setStage('sent')
    } catch (e) {
      setError(errorText(e))
      setStage('form')
    }
  }

  function reset() {
    if (shop) sessionStorage.removeItem(savedKey(shop.id))
    setFile(null)
    setFileName('')
    setMime('')
    setPages(0)
    setCopies(1)
    setColorMode('bw')
    setSides('single')
    setOrderId('')
    setOrderNo(0)
    setError('')
    setFileError('')
    setStage('form')
  }

  if (loadingShop) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="muted">Loading shop...</p>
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

  const summary = (
    <div className="summary-box">
      <div>
        <span>Customer</span>
        <b>{customerName.trim() || '-'}</b>
      </div>
      <div>
        <span>File</span>
        <b>{fileName || '-'}</b>
      </div>
      <div>
        <span>Pages</span>
        <b>{pages || '-'}</b>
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
    </div>
  )

  if (stage === 'sent') {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">{shop.name}</p>
          <section className="card">
            <p className="muted" style={{ marginBottom: 4 }}>
              Order number
            </p>
            <div className="order-no">#{orderNo}</div>
            <p className={`alert status-line ${status}`}>{statusLine(status)}</p>
            {summary}
            <p className="small muted" style={{ marginTop: 12 }}>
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
        <p className="muted">Upload a file. The shop will approve and print it.</p>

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
            <label htmlFor="file">Choose your file</label>
            <label className="file-box" htmlFor="file">
              {file ? (
                <>
                  <span className="file-name">{file.name}</span>
                  <br />
                  <span className="small muted">
                    {pages} {pages === 1 ? 'page' : 'pages'} ·{' '}
                    {(file.size / 1024 / 1024).toFixed(2)} MB
                  </span>
                </>
              ) : (
                <span>Tap here to choose a PDF, JPG or PNG file (up to 10 MB)</span>
              )}
              <input
                id="file"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                onChange={onFileChange}
              />
            </label>
            {fileError && (
              <p className="alert error" style={{ marginTop: 10, marginBottom: 0 }}>
                {fileError}
              </p>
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

          {file && (
            <div className="field">
              <label>Summary</label>
              {summary}
            </div>
          )}
        </section>

        <button
          className="btn"
          type="button"
          disabled={!file || !customerName.trim() || pages < 1 || busy}
          onClick={submit}
        >
          {busy ? 'Sending to shop...' : 'Send to shop'}
        </button>
      </div>
    </main>
  )
}

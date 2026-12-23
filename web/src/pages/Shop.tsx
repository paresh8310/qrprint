import { useEffect, useState, type ChangeEvent } from 'react'
import { PDFDocument } from 'pdf-lib'
import { BUCKET, MAX_FILE_BYTES, supabase } from '../supabase'
import {
  formatRupees,
  getOrderStatus,
  getShop,
  rpcErrorMessage,
  type CreatedOrder,
  type OrderStatus,
  type ShopInfo,
} from '../lib/api'

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

type Stage = 'form' | 'paying' | 'uploading' | 'done'

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function statusTitle(status: OrderStatus): string {
  if (status === 'printed') return 'Printed. Collect your pages.'
  if (status === 'printing') return 'Printing now...'
  if (status === 'failed') return 'Print failed. Show this order to the shop.'
  return 'Payment done. Waiting for the shop to print.'
}

function statusHint(status: OrderStatus): string {
  if (status === 'printed') return 'Your file is on the printer tray at the counter.'
  if (status === 'printing') return 'Please wait near the printer.'
  if (status === 'failed') return 'Ask the shop staff to check the printer, then retry this order.'
  return 'The shop computer picks up the job in a few seconds.'
}

export default function Shop({ shopId }: { shopId: string }) {
  const [shop, setShop] = useState<ShopInfo | null>(null)
  const [shopError, setShopError] = useState('')
  const [loadingShop, setLoadingShop] = useState(true)

  const [file, setFile] = useState<File | null>(null)
  const [mime, setMime] = useState('')
  const [pages, setPages] = useState(0)
  const [copies, setCopies] = useState(1)
  const [colorMode, setColorMode] = useState<'bw' | 'color'>('bw')
  const [sides, setSides] = useState<'single' | 'duplex'>('single')

  const [stage, setStage] = useState<Stage>('form')
  const [error, setError] = useState('')
  const [fileError, setFileError] = useState('')
  const [order, setOrder] = useState<CreatedOrder | null>(null)
  const [status, setStatus] = useState<OrderStatus>('paid')

  useEffect(() => {
    let alive = true
    setLoadingShop(true)
    getShop(shopId)
      .then((s) => {
        if (!alive) return
        if (s) setShop(s)
        else setShopError('This shop was not found. Check the QR code again.')
      })
      .catch((e: unknown) => {
        if (alive) setShopError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (alive) setLoadingShop(false)
      })
    return () => {
      alive = false
    }
  }, [shopId])

  useEffect(() => {
    if (!order) return
    let alive = true
    const refresh = async () => {
      try {
        const row = await getOrderStatus(order.id)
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
  }, [order])

  const totalPaise =
    shop && pages > 0
      ? pages * copies * (colorMode === 'color' ? shop.price_color_paise : shop.price_bw_paise)
      : 0

  async function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const picked = input.files?.[0]
    input.value = ''
    setError('')
    setFileError('')
    setOrder(null)

    if (!picked) return
    const ext = extOf(picked.name)
    const pickedMime = MIME_BY_EXT[ext]
    if (!pickedMime) {
      setFile(null)
      setPages(0)
      setFileError('Please choose a PDF, PNG or JPG file.')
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
      setMime(pickedMime)
      setPages(count)
      setCopies(1)
      setStage('form')
    } catch {
      setFile(null)
      setPages(0)
      setFileError('Could not read this file. Try another PDF or image.')
    }
  }

  async function pay() {
    if (!file || !shop || pages < 1) return
    setError('')
    setStage('paying')
    try {
      // Demo payment. No real money moves here.
      await wait(1200)

      setStage('uploading')
      const ext = extOf(file.name) === 'jpeg' ? 'jpg' : extOf(file.name)
      const path = `${shop.id}/${crypto.randomUUID()}.${ext}`
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(path, file, { contentType: mime, upsert: false })
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`)

      const { data, error: rpcError } = await supabase.rpc('print_create_order', {
        p_shop_id: shop.id,
        p_file_path: path,
        p_file_name: file.name.slice(0, 200),
        p_mime_type: mime,
        p_pages: pages,
        p_copies: copies,
        p_color_mode: colorMode,
        p_sides: sides,
      })
      if (rpcError) throw new Error(rpcErrorMessage(rpcError))

      const created = (data as CreatedOrder[])[0]
      if (!created) throw new Error('Order was not created. Please try again.')
      setOrder(created)
      setStatus(created.status)
      setStage('done')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setStage('form')
    }
  }

  function reset() {
    setFile(null)
    setMime('')
    setPages(0)
    setCopies(1)
    setColorMode('bw')
    setSides('single')
    setOrder(null)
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

  if (!shop) {
    return (
      <main className="page">
        <div className="wrap">
          <section className="card">
            <h1>Shop not found</h1>
            <p className="muted">{shopError || 'Check the QR code again.'}</p>
            <a className="btn secondary" href="#/">
              Go to home
            </a>
          </section>
        </div>
      </main>
    )
  }

  if (stage === 'done' && order) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">{shop.name}</p>
          <section className="card">
            <p className="muted" style={{ marginBottom: 4 }}>
              Order number
            </p>
            <div className="order-no">#{order.order_no}</div>
            <p style={{ margin: '0 0 12px' }}>
              <span className={`badge ${status}`}>{statusTitle(status)}</span>
            </p>
            <p className="muted">{statusHint(status)}</p>
            <div className="summary">
              <span>Paid (demo)</span>
              <strong>{formatRupees(order.amount_paise)}</strong>
            </div>
            <p className="small muted" style={{ marginTop: 14 }}>
              This page checks the status by itself. Keep it open.
            </p>
            <button className="btn secondary" onClick={reset} style={{ marginTop: 8 }}>
              Print another file
            </button>
          </section>
        </div>
      </main>
    )
  }

  const busy = stage === 'paying' || stage === 'uploading'

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">{shop.name}</p>
        <h1>Print your file</h1>
        <p className="muted">
          Black and white {formatRupees(shop.price_bw_paise)} per page. Colour{' '}
          {formatRupees(shop.price_color_paise)} per page.
        </p>

        {error && <p className="alert error">{error}</p>}

        <section className="card">
          <div className="field">
            <label htmlFor="file">1. Choose your file</label>
            <label className="file-box" htmlFor="file">
              {file ? (
                <>
                  <span className="file-name">{file.name}</span>
                  <br />
                  <span className="small muted">
                    {pages} {pages === 1 ? 'page' : 'pages'} · {(file.size / 1024 / 1024).toFixed(2)} MB
                  </span>
                </>
              ) : (
                <span>Tap here to choose a PDF, PNG or JPG file (up to 10 MB)</span>
              )}
              <input id="file" type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" onChange={onFileChange} />
            </label>
            {fileError && (
              <p className="alert error" style={{ marginTop: 10, marginBottom: 0 }}>
                {fileError}
              </p>
            )}
          </div>

          <div className="field">
            <label>2. Colour</label>
            <div className="seg">
              <button type="button" className={colorMode === 'bw' ? 'active' : ''} onClick={() => setColorMode('bw')}>
                Black and white
              </button>
              <button type="button" className={colorMode === 'color' ? 'active' : ''} onClick={() => setColorMode('color')}>
                Colour
              </button>
            </div>
          </div>

          <div className="field">
            <label>3. Sides</label>
            <div className="seg">
              <button type="button" className={sides === 'single' ? 'active' : ''} onClick={() => setSides('single')}>
                One side
              </button>
              <button type="button" className={sides === 'duplex' ? 'active' : ''} onClick={() => setSides('duplex')}>
                Both sides
              </button>
            </div>
          </div>

          <div className="field">
            <label>4. Copies</label>
            <div className="stepper">
              <button type="button" aria-label="Fewer copies" onClick={() => setCopies((c) => Math.max(1, c - 1))}>
                −
              </button>
              <span>{copies}</span>
              <button type="button" aria-label="More copies" onClick={() => setCopies((c) => Math.min(50, c + 1))}>
                +
              </button>
            </div>
          </div>

          {file && (
            <p className="small muted" style={{ marginBottom: 10 }}>
              {pages} {pages === 1 ? 'page' : 'pages'} × {copies} {copies === 1 ? 'copy' : 'copies'}
              {pages * copies > 1 && sides === 'duplex' ? '. Printed on both sides.' : '.'}
            </p>
          )}

          <div className="summary">
            <span>Total</span>
            <strong>{formatRupees(totalPaise)}</strong>
          </div>
        </section>

        <button className="btn" disabled={!file || busy} onClick={pay}>
          {stage === 'paying'
            ? 'Taking demo payment...'
            : stage === 'uploading'
              ? 'Uploading file...'
              : `Pay ${formatRupees(totalPaise)} (demo payment)`}
        </button>
        <p className="small muted" style={{ marginTop: 10, textAlign: 'center' }}>
          Demo only. No real money is taken.
        </p>
      </div>
    </main>
  )
}

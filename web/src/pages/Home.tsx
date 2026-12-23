import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { DEMO_SHOP_ID } from '../supabase'
import { formatRupees, getShop, type ShopInfo } from '../lib/api'

export default function Home() {
  const [shop, setShop] = useState<ShopInfo | null>(null)
  const [qr, setQr] = useState('')
  const [error, setError] = useState('')

  const shopId = DEMO_SHOP_ID
  const shopUrl = `${window.location.origin}${window.location.pathname}#/shop/${shopId}`

  useEffect(() => {
    if (!shopId) {
      setError('No demo shop is set. Add VITE_SHOP_ID to the web env file.')
      return
    }
    getShop(shopId)
      .then((s) => {
        if (s) setShop(s)
        else setError('Demo shop not found.')
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
    QRCode.toDataURL(shopUrl, { width: 360, margin: 2 })
      .then(setQr)
      .catch(() => setError('Could not make the QR code.'))
  }, [shopId, shopUrl])

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">QRPrint demo</p>
        <h1>Scan. Upload. Pay. Print.</h1>
        <p className="muted">Counter poster: show this screen or print it for the shop counter.</p>

        {error && <p className="alert error">{error}</p>}

        {shop && (
          <section className="card poster">
            <h2>{shop.name}</h2>
            <p className="muted">Scan with your phone camera to print a file.</p>
            {qr && <img className="qr" src={qr} alt="QR code for the print page" />}
            <a className="btn" href={`#/shop/${shop.id}`}>
              Open the print page
            </a>
            <p className="small muted" style={{ marginTop: 10, wordBreak: 'break-all' }}>
              {shopUrl}
            </p>
            <div className="prices">
              <span>Black and white: {formatRupees(shop.price_bw_paise)} per page</span>
              <span>Colour: {formatRupees(shop.price_color_paise)} per page</span>
            </div>
          </section>
        )}

        <p className="small muted footer-link">
          <a href="#/owner">Shop owner page</a>
        </p>
      </div>
    </main>
  )
}

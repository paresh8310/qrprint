import { IconPrinter } from '../components/Icons'

export default function Home() {
  return (
    <main className="page">
      <div className="wrap">
        <div className="hero">
          <span className="hero-icon"><IconPrinter size={48} /></span>
          <p className="eyebrow">QRPrint</p>
          <h1>Print from your phone at your local xerox shop.</h1>
          <p className="muted">
            Scan the shop QR code, upload a file, and collect your pages at the counter. No payment
            in the app.
          </p>
        </div>

        <section className="card">
          <h2>For xerox shops</h2>
          <p className="muted">
            Log in to see your orders, your counter QR code and your shop dashboard.
          </p>
          <a className="btn" href="#/login">
            Shop login
          </a>
        </section>

        <section className="card">
          <h2>How it works</h2>
          <ol className="steps">
            <li>Scan the shop QR code at the counter.</li>
            <li>Upload a PDF, JPG or PNG. Choose copies, colour and sides.</li>
            <li>The shop approves and prints your file. Collect it at the counter.</li>
          </ol>
        </section>

        <p className="small muted footer-link">
          <a href="#/admin">Admin</a>
        </p>
      </div>
    </main>
  )
}
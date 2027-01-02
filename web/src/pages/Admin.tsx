import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { adminCall, errorText, type Shop } from '../lib/api'
import { timingSummary } from '../lib/metrics'
import { shopLink } from '../supabase'

type Creds = { username: string; password: string }
const ADMIN_KEY = 'qrprint_admin'

function savedCreds(): Creds | null {
  try {
    return JSON.parse(sessionStorage.getItem(ADMIN_KEY) || 'null') as Creds | null
  } catch {
    return null
  }
}

export default function Admin() {
  const [creds, setCreds] = useState<Creds | null>(savedCreds)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [shops, setShops] = useState<Shop[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [city, setCity] = useState('')
  const [login, setLogin] = useState('')
  const [newPassword, setNewPassword] = useState('')

  const [resetId, setResetId] = useState('')
  const [resetPassword, setResetPassword] = useState('')

  const load = useCallback(async (c: Creds) => {
    const res = await adminCall<{ shops: Shop[] }>({ action: 'list', ...c })
    setShops(res.shops)
  }, [])

  useEffect(() => {
    if (!creds) return
    load(creds).catch((err) => {
      sessionStorage.removeItem(ADMIN_KEY)
      setCreds(null)
      setError(errorText(err))
    })
  }, [creds, load])

  async function loginAdmin(e: FormEvent) {
    e.preventDefault()
    setError('')
    setNotice('')
    setBusy(true)
    const next = { username: username.trim(), password }
    try {
      const res = await adminCall<{ shops: Shop[] }>({ action: 'list', ...next })
      sessionStorage.setItem(ADMIN_KEY, JSON.stringify(next))
      setShops(res.shops)
      setCreds(next)
      setPassword('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function createShop(e: FormEvent) {
    e.preventDefault()
    if (!creds) return
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const res = await adminCall<{ shop: Shop }>({
        action: 'create',
        ...creds,
        name: name.trim(),
        address: address.trim(),
        city: city.trim(),
        login: login.trim(),
        new_password: newPassword,
      })
      setNotice(
        `Shop "${res.shop.name}" created. Login: ${res.shop.login}. Give the login and password to the shop owner.`
      )
      setName('')
      setAddress('')
      setCity('')
      setLogin('')
      setNewPassword('')
      await load(creds)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function savePassword(shop: Shop) {
    if (!creds) return
    setError('')
    setNotice('')
    setBusy(true)
    try {
      await adminCall({ action: 'reset_password', ...creds, shop_id: shop.id, new_password: resetPassword })
      setNotice(`Password changed for ${shop.name}.`)
      setResetId('')
      setResetPassword('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function toggleActive(shop: Shop) {
    if (!creds) return
    setError('')
    setNotice('')
    setBusy(true)
    try {
      await adminCall({ action: 'set_active', ...creds, shop_id: shop.id, active: !shop.active })
      setNotice(`${shop.name} is now ${shop.active ? 'switched off' : 'switched on'}.`)
      await load(creds)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  function signOutAdmin() {
    sessionStorage.removeItem(ADMIN_KEY)
    setCreds(null)
    setShops([])
    setNotice('')
  }

  if (!creds) {
    return (
      <main className="page">
        <div className="wrap">
          <p className="eyebrow">Admin</p>
          <h1>Admin login</h1>
          <p className="muted">Only the app owner can use this page.</p>
          {error && <p className="alert error">{error}</p>}

          <form className="card" onSubmit={loginAdmin}>
            <div className="field">
              <label htmlFor="admin-user">Admin username</label>
              <input
                id="admin-user"
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="off"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="admin-pass">Admin password</label>
              <input
                id="admin-pass"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="off"
                required
              />
            </div>
            <button className="btn" type="submit" disabled={busy}>
              {busy ? <><span className="spinner" /> Checking...</> : 'Log in'}
            </button>
          </form>

          <p className="small muted footer-link">
            <a href="#/">Back to home</a>
          </p>
        </div>
      </main>
    )
  }

  return (
    <main className="page">
      <div className="wrap">
        <p className="eyebrow">Admin</p>
        <h1>Shops</h1>
        <p className="muted">Create shop logins, reset passwords and switch shops on or off.</p>

        {error && <p className="alert error">{error}</p>}
        {notice && <p className="alert ok">{notice}</p>}

        <form className="card" onSubmit={createShop}>
          <h2>Create shop</h2>
          <div className="field">
            <label htmlFor="shop-name">Shop name</label>
            <input id="shop-name" type="text" value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="shop-address">Shop address</label>
            <input id="shop-address" type="text" value={address} onChange={(e) => setAddress(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="shop-city">City</label>
            <input id="shop-city" type="text" value={city} onChange={(e) => setCity(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="shop-login">Login email or username</label>
            <input
              id="shop-login"
              type="text"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="shop-password">Password (at least 6 characters)</label>
            <input
              id="shop-password"
              type="text"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <button className="btn" type="submit" disabled={busy}>
            {busy ? <><span className="spinner" /> Saving...</> : 'Create shop'}
          </button>
        </form>

        <section className="card">
          <h2>All shops</h2>
          {shops.length === 0 ? (
            <p className="muted">No shops yet.</p>
          ) : (
            <ul className="order-list">
              {shops.map((shop) => (
                <li className="shop-card order-item" key={shop.id}>
                  <div className="order-top">
                    <b>{shop.name}</b>
                    <span className={`badge ${shop.active ? 'printed' : 'denied'}`}>
                      {shop.active ? 'On' : 'Off'}
                    </span>
                  </div>
                  <div className="order-meta">
                    {[shop.address, shop.city].filter(Boolean).join(', ') || 'No address'}
                  </div>
                  <div className="order-meta">Login: {shop.login}</div>
                  <div className="order-meta link-text">Shop link: {shopLink(shop.id)}</div>

                  {resetId === shop.id ? (
                    <div className="order-actions">
                      <input
                        className="inline-input"
                        type="text"
                        placeholder="New password"
                        value={resetPassword}
                        onChange={(e) => setResetPassword(e.target.value)}
                        autoComplete="off"
                      />
                      <button
                        className="btn small-btn"
                        type="button"
                        disabled={busy || resetPassword.length < 6}
                        onClick={() => savePassword(shop)}
                      >
                        Save password
                      </button>
                      <button
                        className="btn secondary small-btn"
                        type="button"
                        onClick={() => {
                          setResetId('')
                          setResetPassword('')
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="order-actions">
                      <button
                        className="btn secondary small-btn"
                        type="button"
                        onClick={() => {
                          setResetId(shop.id)
                          setResetPassword('')
                        }}
                      >
                        Reset password
                      </button>
                      <button
                        className={`btn small-btn ${shop.active ? 'danger' : ''}`}
                        type="button"
                        disabled={busy}
                        onClick={() => toggleActive(shop)}
                      >
                        {shop.active ? 'Switch off' : 'Switch on'}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card">
          <h2>API latency (this session)</h2>
          <p className="muted">P95 is the time 95% of API calls finished within.</p>
          <div className="summary-box">
            <div>
              <span>Calls</span>
              <b>{timingSummary().count}</b>
            </div>
            <div>
              <span>P50</span>
              <b>{timingSummary().p50} ms</b>
            </div>
            <div>
              <span>P95</span>
              <b>{timingSummary().p95} ms</b>
            </div>
            <div>
              <span>Worst call</span>
              <b>{timingSummary().max} ms</b>
            </div>
          </div>
        </section>

        <div className="row">
          <a className="btn secondary" href="#/">
            Home
          </a>
          <button className="btn secondary" type="button" onClick={signOutAdmin}>
            Sign out
          </button>
        </div>
      </div>
    </main>
  )
}

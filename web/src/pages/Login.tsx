import { useEffect, useState, type FormEvent } from 'react'
import { supabase } from '../supabase'
import { errorText, loginToEmail, myShop } from '../lib/api'
import { IconHand } from '../components/Icons'

export default function Login() {
  const [login, setLogin] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      if (data.session) window.location.hash = '#/dashboard'
    })
  }, [])

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: loginToEmail(login),
        password,
      })
      if (signInError) throw new Error('Wrong login or password.')
      const shop = await myShop()
      if (!shop) throw new Error('No shop is linked to this login.')
      if (!shop.active) {
        await supabase.auth.signOut()
        throw new Error('This shop is switched off. Contact the admin.')
      }
      window.location.hash = '#/dashboard'
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="page">
      <div className="wrap">
        <div className="hero">
          <span className="hero-icon"><IconHand size={48} /></span>
          <p className="eyebrow">Shop login</p>
          <h1>Welcome back!</h1>
          <p className="muted">Use the login and password given to you by the admin.</p>
        </div>

        {error && <p className="alert error">{error}</p>}

        <form className="card" onSubmit={submit}>
          <div className="field">
            <label htmlFor="login">Email or username</label>
            <input
              id="login"
              type="text"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              autoComplete="username"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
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
import { useEffect, useState } from 'react'
import Home from './pages/Home'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import Admin from './pages/Admin'
import Shop from './pages/Shop'

function currentHash(): string {
  return window.location.hash.replace(/^#/, '') || '/'
}

export default function App() {
  const [hash, setHash] = useState(currentHash)

  useEffect(() => {
    const onChange = () => setHash(currentHash())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  const path = hash.split('?')[0]

  if (path.startsWith('/shop/')) {
    return <Shop shopId={decodeURIComponent(path.slice('/shop/'.length))} />
  }
  if (path === '/login') return <Login />
  if (path === '/dashboard') return <Dashboard />
  if (path === '/admin') return <Admin />
  return <Home />
}

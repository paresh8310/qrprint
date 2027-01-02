import { Suspense, lazy, useEffect, useState } from 'react'
import Home from './pages/Home'

const Login = lazy(() => import('./pages/Login'))
const Dashboard = lazy(() => import('./pages/Dashboard'))
const Admin = lazy(() => import('./pages/Admin'))
const Shop = lazy(() => import('./pages/Shop'))

function currentHash(): string {
  return window.location.hash.replace(/^#/, '') || '/'
}

function PageFallback() {
  return (
    <main className="page">
      <div className="wrap">
        <p className="muted">Loading...</p>
      </div>
    </main>
  )
}

export default function App() {
  const [hash, setHash] = useState(currentHash)
  useEffect(() => {
    const onChange = () => setHash(currentHash())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  const path = hash.split('?')[0]
  let content: JSX.Element
  if (path.startsWith('/shop/')) {
    content = <Shop shopId={decodeURIComponent(path.slice('/shop/'.length))} />
  } else if (path === '/login') {
    content = <Login />
  } else if (path === '/dashboard') {
    content = <Dashboard />
  } else if (path === '/admin') {
    content = <Admin />
  } else {
    content = <Home />
  }
  return <Suspense fallback={<PageFallback />}>{content}</Suspense>
}

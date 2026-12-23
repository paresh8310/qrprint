import { useEffect, useState } from 'react'
import Home from './pages/Home'
import Shop from './pages/Shop'
import Owner from './pages/Owner'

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

  const [path, query = ''] = hash.split('?')
  const params = new URLSearchParams(query)

  if (path.startsWith('/shop/')) {
    return <Shop shopId={decodeURIComponent(path.slice('/shop/'.length))} />
  }
  if (path === '/owner') {
    return (
      <Owner
        initialShopId={params.get('shop') ?? ''}
        initialKey={params.get('key') ?? ''}
      />
    )
  }
  return <Home />
}

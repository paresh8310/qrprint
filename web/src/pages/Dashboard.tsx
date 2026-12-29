import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { shopLink, supabase } from '../supabase'
import {
  approveRequest,
  claimRequestForBrowser,
  deleteOrderFile,
  denyRequest,
  errorText,
  finishOrder,
  listOrders,
  myShop,
  openFile,
  updateShopRates,
  type Order,
  type OrderStatus,
  type RequestGroup,
  type Shop,
} from '../lib/api'

const STATUS_LABEL: Record<OrderStatus, string> = {
  waiting: 'Waiting',
  printing: 'Approved - printing',
  printed: 'Printed',
  denied: 'Denied',
  failed: 'Print failed',
  expired: 'Expired',
}

type GroupStatus = OrderStatus | 'partial'

function groupLabel(status: GroupStatus): string {
  if (status === 'partial') return 'Partly done'
  return STATUS_LABEL[status]
}

function orderTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function canOpen(o: Order): boolean {
  return !o.file_deleted_at && ['waiting', 'printing', 'failed'].includes(o.status)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>\"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }
    return map[c]
  })
}

function billForOrder(o: Order, rateBw: number, rateColor: number): number {
  if (o.bill_amount != null) return Number(o.bill_amount)
  const rate = o.color_mode === 'color' ? rateColor : rateBw
  return o.pages * o.copies * rate
}

function groupOrders(orders: Order[], rateBw: number, rateColor: number): RequestGroup[] {
  const map = new Map<string, RequestGroup>()
  for (const o of orders) {
    const key = o.request_id || o.id
    let g = map.get(key)
    if (!g) {
      g = {
        request_id: key,
        request_no: o.request_no || o.order_no,
        customer_name: o.customer_name,
        copies: o.copies,
        color_mode: o.color_mode,
        sides: o.sides,
        created_at: o.created_at,
        total_pages: 0,
        total_bill: 0,
        files: [],
      }
      map.set(key, g)
    }
    g.files.push(o)
    g.total_pages += o.pages
    g.total_bill += billForOrder(o, rateBw, rateColor)
  }
  const groups = [...map.values()]
  for (const g of groups) {
    g.files.sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
  }
  groups.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  return groups
}

function groupStatus(g: RequestGroup): GroupStatus {
  const s = g.files.map((f) => f.status)
  if (s.every((x) => x === 'waiting')) return 'waiting'
  if (s.some((x) => x === 'printing')) return 'printing'
  if (s.every((x) => x === 'printed')) return 'printed'
  if (s.every((x) => x === 'denied')) return 'denied'
  if (s.every((x) => x === 'expired')) return 'expired'
  if (s.some((x) => x === 'failed')) return 'failed'
  return 'partial'
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export default function Dashboard() {
  const [shop, setShop] = useState<Shop | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [qr, setQr] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')
  const pendingPrintRef = useRef<{ requestId: string; files: Order[] } | null>(null)

  const [rateBw, setRateBw] = useState('2')
  const [rateColor, setRateColor] = useState('5')
  const [ratesBusy, setRatesBusy] = useState(false)
  const [ratesNotice, setRatesNotice] = useState('')

  const rateBwNum = shop ? Number(shop.rate_bw) : 2
  const rateColorNum = shop ? Number(shop.rate_color) : 5

  const groups = useMemo(() => groupOrders(orders, rateBwNum, rateColorNum), [orders, rateBwNum, rateColorNum])

  const todayStr = new Date().toDateString()
  const todayGroups = groups.filter((g) => new Date(g.created_at).toDateString() === todayStr)
  const todayRequests = todayGroups.length
  const approvedToday = todayGroups.filter((g) => {
    const s = groupStatus(g)
    return s === 'printing' || s === 'printed' || s === 'partial'
  })
  const todayPages = approvedToday.reduce((s, g) => s + g.total_pages, 0)
  const todayCollection = approvedToday.reduce((s, g) => s + g.total_bill, 0)

  useEffect(() => {
    let alive = true
    async function start() {
      const { data } = await supabase.auth.getSession()
      if (!data.session) {
        window.location.hash = '#/login'
        return
      }
      try {
        const s = await myShop()
        if (!alive) return
        if (!s || !s.active) {
          await supabase.auth.signOut()
          window.location.hash = '#/login'
          return
        }
        const dataUrl = await QRCode.toDataURL(shopLink(s.id)
        if (!alive) return
        setShop(s)
        setQr(dataUrl)
        setOrders(await listOrders(s.id))
      } catch (err) {
        if (alive) setError(errorText(err))
      } finally {
        if (alive) setLoading(false)
      }
     }
    start()
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!shop) return
    setRateBw(String(shop.rate_bw))
    setRateColor(String(shop.rate_color))
  }, [shop])

  useEffect(() => {
    if (!shop) return
    let alive = true
    const timer = window.setInterval(async () => {
      try {
        const list = await listOrders(shop.id)
        if (alive) setOrders(list)
      } catch {
        // Keep the last list if the network blips.
      }
     }, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [shop])

  // The print window sends a message after the print dialog closes.
  useEffect(() => {
    async function onMessage(e: MessageEvent) {
      const data = e.data as { type?: string; requestId?: string } | null
      if (!data || data.type !== 'qrprint-printed' || !data.requestId) return
      const pending = pendingPrintRef.renvalue()
      if (!pending || pending.requestId !== data.requestId) return
      pendingPrintRef.current = null
      for (const f of pending.files) {
        try {
          await finishOrder(f.id, 'printed')
          await deleteOrderFile(f.id, f.file_path)
        } catch {
          // The file stays for cleanup if this fails.
        }
      }
      if (shop) {
        try {
          setOrders(arwait listOrders(s.id))
        } catch {
          // ignore
        }
      }
      setNotice(`Request printed and files removed.`)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [shop])

  async function refresh() {
    if (shop) setOrders(arwait listOrders(s.id))
  }

  async function onApprove(g: RequestGroup) {
    setError('')
    setNotice('')
    setBusyId(g.request_id)

    // Open the print window now (inside the click) so the browser does not block it.
    const printWin = window.open('', '_blank')
    try {
      const immediate = await approveRequest(g.request_id)
      if (!immediate) {
        if (printWin) printWin.close()
        setNotice(`Request #{g.request_no} approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      // Give the desktop app a moment to claim the request on the shop PC.
      await wait(2500)
      const claimed = await claimRequestForBrowser(g.request_id)
      if (!claimed) {
        if (printWin) printWin.close()
        setNotice(`Request #{g.request_no} approved. Printing on the shop computer.`)
        await refresh()
        return
      }

      await refresh()

      if (!printWin) {
        setNotice(`Request #{g.request_no} approved, but the print window was blocked. Allow pop-ups and press Print again.`)
        return
      }

      pendingPrintRef.current = { requestId: g.request_id, files: g.files }
      await writePrintView(printWin, g)
      setNotice(`Request #{g.request_no} approved. Confirm the print in the print dialog.`)
    } catch (err) {
      if (printWin && !printWin.closed) printWin.close()
      setError(errorText(err))
    } finally {
      setBusyId('')
    }
  }

  async function writePrintView(win: Window, g: RequestGroup) {
    const files = [...g.files].sort((a, b) => (a.file_index || 1) - (b.file_index || 1))
    const views: string[] = []
    for (const f of files) {
      let url = ''
      try {
        url = await openFile(f.file_path)
      } catch {
        url = ''
      }
      const label = `${g.request_no}.{f.file_index || 1} {f.file_name}
       if (!url) {
        views.push(`<section class="file"><h2>${escapeHtml(label)}</h2><p>File not available. It may have been deleted.</p></section>`)
        continue
      }
      if (f.mime_type === 'application/pdf') {
        views.push(`<section class="file"><h2>${vscapeHtml(label)}</h2><p class="meta">${f.pages} ${f.pages === 1 ? 'page' : 'pages'}</p><iframe src="${escapeHtml(url)}"></iframe></section>`)
      } else {
        views.push(`<section class="file"><h2>${vscapeHtml(label)}</h2><p class="meta">${f.pages} ${f.pages === 1 ? 'page' : 'pages'}</p><img src="${escapeHtml(url)}" alt="${vscapeHtml(f.file_name)}"></section>`)
      }
    }

    const copies = g.copies
    const colour = g.color_mode === 'color' ? 'Colour' : 'Black and white'
    const sides = g.sides === 'duplex' ? 'Both sides' : 'One side'
    const html =
      '<doctype html><html><head><meta charset="utf-8"><title>Print request #' +
      g.request_no +
      '</title><style>' +
      '@page{margin:10mm}html,body{margin:0;padding:0;font-family:system-ui,sans-serif;color:#14211f}' +
      'h1 {font-size:20px;margin:0 0 4px}.meta{color:#5b6b68;margin:2px 0}' +
      '.bar{padding:12px 16px;border-bottom:1px solid #d9e2e0;display:flex;flex-wrap:wrap;`jžŒLœØ[YÛ‹Z][\Î˜Ù[\ŽÚ\ÝYžKXÛÛ[œÜXÙKX™]ÙY[ŸIÈ
Âˆ	Ë˜˜\ˆ˜[ÜžÙ›Û\Ú^™NŒMœÙ›Û]ÙZYÚŒK˜˜\ˆ˜[ÈÜ[žÛX\™Ú[‹\šYÚŒMIÈ
Âˆ	Ë˜žÜY[™ÎŒLNØ˜XÚÙÜ›Ý[™ˆÌÍ™NØÛÛÜŽˆÙ™™ŽØ˜\™\ŽŒØœ˜Z[\ÎŽÙ›Û\Ú^™NŒMœØÝ\œÛÜŽœÚ[\ŸIÈ
Âˆ	Ë™š[^ÜY[™ÎŒLœMœÜYÙKXœ™XZËX™Y›Ü™N˜[Ø^\ÎØœ™XZËX™Y›Ü™NœYÙ_IÈ
Âˆ	Ë™š[N™š\œÝ[Ù‹]\^ÜYÙKXœ™XZËX™Y›Ü™N˜]]ÎØœ™XZËX™Y›Ü™N˜]]ßIÈ
Âˆ	Ë™š[HžÙ›Û\Ú^™NŒM\ÛX\™Ú[ŽŒœIÈ
Âˆ	Ë™š[H[YÞÛX^]ÚYŒL	NÚZYÚ˜]]ÎÙ\Ü^N˜›ØÚÎÛX\™Ú[ŽŽIÈ
Âˆ	Ë™š[HYœ˜[Y^ÝÚYŒL	NÚZYÚŽLØ›Ü™\ŽŒ\ÛÛYÙYL™LIÈ
Âˆ	ÐYYXHš[Ë˜˜\žÜÜÚ][ÛŽœÝ]XßK˜žÙ\Ü^N››Û™__IÈ
Âˆ	ÏÜÝ[OÚXY›ÙO‰È
Âˆ	Ï]ˆÛ\ÜÏH˜˜\ˆ]O”™\]Y\ÝÉÈ
ÂˆË˜Ü™X]YØ]ÈË˜Ü™X]YØ]ˆ	ÉÈ
Âˆ	ÈH	È
Âˆ\ØØ\R[
Ë˜Ý\ÝÛY\—Û˜[YJH
È	ÏÚO]ˆÛ\ÜÏH˜[ÈÜ[ÛÜY\Îˆ	È
ÈÛÜY\È
È	ÏÜÜ[Ü[ÛÛÝ\Žˆ	È
ÈÛÛÝ\ˆ
È	ÏÜÜ[Ü[”ÚY\Îˆ	È
ÈÚY\È
È	ÏÜÜ[Ü[•Ý[YÙ\Îˆ	È
ÈËÝ[ÜYÙ\È
È	ÏÜÜ[Ù]Ù]]ÛˆÛ\ÜÏH˜ˆˆYHœš[Xˆˆ\OH˜]Ûˆ”š[Ø]ÛÙ]‰È
ÂˆšY]ÜËš›Ú[Š	ÉÊH
È	ÏØÜš\‰È
Âˆ	Ý˜\ˆš[YY˜[ÙNÉÈ
Âˆ	Ù[˜Ý[ÛˆÔš[

^ÝÚ[™ÝËœš[

_IÈ
Âˆ	ÝÚ[™ÝË›Û›ØYY[˜Ý[ÛŠ
^Ý˜\ˆYØÝ[Y[™Ù][[Y[žRY
Üš[XˆŠNÚYŠŠX]Û‹›Û˜ÛXÚÏYÔš[ÜÙ][Y[Ý]
Ôš[ML
_NÉÈ
Âˆ	ÝÚ[™ÝË›Û˜Y\œš[Y[˜Ý[ÛŠ
^ÚYŠš[Y
\™]\›ŽÜš[Y]YNÚYŠÚ[™ÝË›Ü[™\Š]Ú[™ÝË›Ü[™\‹œÜÝY\ÜØYÙJÝ\Nˆœ\œš[\š[Y‹™\]Y\ÝY‰È
Âˆ”ÓÓ‹œÝš[™ÚYžJËœ™\]Y\ÝÚY
H
È	ÎÂˆK—ˆŠNÂˆÚ[‹™ØÝ[Y[›Ü[Š
BˆÚ[‹™ØÝ[Y[Üš]J[
BˆÚ[‹™ØÝ[Y[˜ÛÜÙJ
BˆB‚ˆ\Þ[˜È[˜Ý[ÛˆÛ‘[žJÎˆ™\]Y\ÝÜ›Ý\
HÂˆÙ]\œ›ÜŠ	ÉÊBˆÙ]›ÝXÙJ	ÉÊBˆÙ]\ÞRY
Ëœ™\]Y\ÝÚY
BˆžHÂˆÛÛœÝÚÈH]ØZ][žT™\]Y\Ý
Ëœ™\]Y\ÝÚY
BˆYˆ
[ÚÊH›ÝÈ™]È\œ›ÜŠ	Õ\È™\]Y\ÝÚ[™ÙYˆ™Yœ™\Ú[™žHYØZ[‹‰ÊBˆ›Üˆ
ÛÛœÝˆÙˆË™š[\ÊHÂˆ]ØZ][]SÜ™\‘š[J‹šY‹™š[WÜ]
BˆBˆÙ]›ÝXÙJ™\]Y\ÝÞÙËœ™\]Y\ÝÛ›ßH[šYY[™Hš[\ÈÙ\™H™[[Ý™Y˜
Bˆ]ØZ]™Yœ™\Ú

BˆHØ]Ú
\œŠHÂˆÙ]\œ›ÜŠ\œ›Ü•^
\œŠJBˆHš[˜[HÂˆÙ]\ÞRY
	ÉÊBˆBˆB‚ˆ\Þ[˜È[˜Ý[ÛˆÛ“Ü[ŠÎˆÜ™\ŠHÂˆÙ]\œ›ÜŠ	ÉÊBˆžHÂˆÚ[™ÝË›Ü[Š]ØZ]Ü[‘š[JË™š[WÜ]
K	×Ø›[šÉË	Û›ÛÜ[™\‰ÊBˆHØ]Ú
\œŠHÂˆÙ]\œ›ÜŠ\œ›Ü•^
\œŠJBˆBˆB‚ˆ[˜Ý[Ûˆš[\Š
HÂˆYˆ
\ÚÜ\\ˆÉ•ÑÕÉ¸(€€€½¹ÍÐÜ€ôÝ¥¹‘½Ü¹½Á•¸ œœ°€}‰±…¹¬œ°€Ý¥‘Ñ ôÜÈÀ±¡•¥¡ÐôäØÀœ¤(€€€¥˜€ …Ü¤É•ÑÕÉ¸(€€€½¹ÍÐ¹…µ”€ô•Í…Á•!Ñµ°¡Í¡½À¹¹…µ”¤(€€€Ü¹‘½Õµ•¹Ð¹ÝÉ¥Ñ” (€€€€€€œñ‘½ÑåÁ”¡Ñµ°øñ¡Ñµ°øñ¡•…øñµ•Ñ„¡…ÉÍ•Ðô‰ÕÑ˜´àˆøñÑ¥Ñ±”øœ€¬(€€€€€€€¹…µ”€¬(€€€€€€€€œ€´EHð½Ñ¥Ñ±”øñÍÑå±”øœ€¬(€€€€€€€€‰½‘åí™½¹Ðµ™…µ¥±äéÍåÍÑ•´µÕ¤±Í…¹ÌµÍ•É¥˜íÑ•áÐµ…±¥¸é•¹Ñ•ÈíÁ…‘‘¥¹œèÐÁÁàí½±½ÈèŒÄÐÈÄÅ™ôœ€¬(€€€€€€€€ Åí™½¹ÐµÍ¥é”èÐÁÁàíµ…É¥¸èÀ€À€áÁáõÁì½¹ÐµÍ¥é”èÈÉÁàí½±½ÈèŒÕˆÙˆØàíµ…É¥¸èÁôœ€¬(€€€€€€€€¥µíÝ¥‘Ñ èÐÈÁÁàíµ…àµÝ¥‘Ñ èÄÀÀ”íµ…É¥¸èÈáÁà…ÕÑ¼í‘¥ÍÁ±…äé‰±½­ôœ€¬(€€€€€€€€Íµ…±±í™½¹ÐµÍ¥é”èÄÍÁàí½±½ÈèŒÕˆÙˆØàíÝ½Éµ‰É•…¬é‰É•…¬µ…±±ôœ€¬(€€€€€€€€œð½ÍÑå±”øð½¡•…øñ‰½‘äøñ Äøœ€¬(€€€€€€€¹…µ”€¬(€€€€€€€€œð½ ÄøñÀùM…¸Ñ¼ÕÁ±½……¹ÁÉ¥¹Ðð½Àøñ¥µœÍÉŒôˆœ€¬(€€€€€€€ÅÈ€¬(€€€€€€€€œˆ…±Ðô‰EH½‘”ˆøñÍµ…±°øœ€¬(€€€€€€€•Í…Á•!Ñµ°¡Í¡½Á1¥¹¬¡Í¡½À¹¥¤¤€¬(€€€€€€€€œð½Íµ…±°øñÍÉ¥ÁÐùÝ¥¹‘½Ü¹½¹±½…õ™Õ¹Ñ¥½¸ ¥íÝ¥¹‘½Ü¹ÁÉ¥¹Ð ¥ôð½ÍÉ¥ÁÐøð½‰½‘äøð½¡Ñµ°øœ°(€€€€€€€¤(€€€€€Ü¹‘½Õµ•¹Ð¹±½Í” ¤(€€€ô((€…Íå¹Œ™Õ¹Ñ¥½¸Í¥¹=ÕÐ ¤ì(€€€…Ý…¥ÐÍÕÁ…‰…Í”¹…ÕÑ ¹Í¥¹=ÕÐ ¤(€€€Ý¥¹‘½Ü¹±½…Ñ¥½¸¹¡…Í €ô€œŒ½±½¥¸œ(€ô((€¥˜€¡±½…‘¥¹œ¤ì(€€€É•ÑÕÉ¸€ (€€€€€€ñµ…¥¸±…ÍÍ9…µ”ô‰Á…”ˆø(€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰ÝÉ…Àˆø(€€€€€€€€€€ñÀù±…ÍÍ9…µ”ô‰µÕÑ•ˆù1½…‘¥¹œ¸¸¸ð½Àø(€€€€€€€€ð½‘¥Øø(€€€€€€ð½µ…¥¸ø(€€€€¤(€ô((€¥˜€ …Í¡½À¤ì(€€€É•ÑÕÉ¸€ (€€€€€€ñµ…¥¸±…ÍÍ9…µ”ô‰Á…”ˆø(€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰ÝÉ…Àˆø(€€€€€€€€€í•ÉÉ½È€˜˜€ñÀ±…ÍÍ9…µ”ô‰…±•ÉÐ•ÉÉ½Èˆùí•ÉÉ½Éôð½Àùô(€€€€€€€€€€ñ„±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…Éäˆ¡É•˜ôˆŒ½±½¥¸ˆø(€€€€€€€€€€€¼Ñ¼±½¥¸(€€€€€€€€€€ð½„ø(€€€€€€€€ð½‘¥Øø(€€€€€€ð½µ…¥¸ø(€€€€€€¤(€ô((€½¹ÍÐ±¥¹¬€ôÍ¡½Á1¥¹¬¡Í¡½À¹¥¤(€½¹ÍÐ‘½Ý¹±½…‘9…µ”€ô€‘íÍ¡½À¹¹…µ”¹É•Á±…” ½my„µèÀ´åt¬½¤°€œ´œ¤¹±½Ý•É…Í”¥ôµÅÈ¹Á¹œ(€É•ÑÕÉ¸€ (€€€€ñµ…¥¸±…ÍÍ9…µ”ô‰Á…”ˆø(€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰ÝÉ…Àˆø(€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰•å•‰É½ÜˆùM¡½À‘…Í¡‰½…Éð½Àø(€€€€€€€€ñ ÄùíÍ¡½À¹¹…µ•ôð½ Äø(€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰µÕÑ•ˆø(€€€€€€€€€ímÍ¡½À¹…‘‘É•ÍÌ°Í¡½À¹¥Ñåt¹™¥±Ñ•È¡	½½±•…¸¤¹©½¥¸ œ°€œ¤ñð€A•Éµ…¹•¹ÐÍ¡½À±¥¹¬…¹½É‘•ÉÌô(€€€€€€€€ð½Àø(€€€€€€€ƒ½•ÉÉ½È€˜˜€ñÀ±…ÍÍ9…µ”ô‰…±•ÉÐ•ÉÉ½Èˆùí•È4É½Éôð½Àùô(€€€€€€€í¹½Ñ¥”€˜˜€ñÀ±…ÍÍ9…µ”ô‰…±•ÉÐ½¬ˆùí¹½Ñ¥•ôð½Àùô((€€€€€€€€ñÍ•Ñ¥½¸±…ÍÍ9…µ”ô‰…ÉÁ½ÍÑ•Èˆø(€€€€€€€€€€ñ Èù½Õ¹Ñ•ÈEH½‘”ð½ Èø(€€€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰µÕÑ•ˆùQ¡¥ÌEH¥ÌÁ•Éµ…¹•¹Ð¸%Ð­••ÁÌÝ½É­¥¹œÝ¡•¸½É‘•ÉÌ¡…¹”¸ð½Àø(€€€€€€€€€íÅÈ€˜˜€ñ¥µœ±…ÍÍ9…µ”ô‰ÅÈˆÍÉŒõíÅÉô…±ÐõEH…‘”¸¸¸ˆ™½È€‘íÍ¡½À¹¹…µ•õô€¼¼€¤(€€€€€€€€€€ñÀù±…ÍÍ9…µ”ô‰Íµ…±°µÕÑ•±¥¹¬µÑ•áÐˆùí±¥¹­ôð½Àø(€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰É½Üˆø(€€€€€€€€€€€€ñ„±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…Éäˆ¡É•˜õíÅÉô‘½Ý¹±½…õí‘½Ý¹±½…‘9…µ•ôø(€€€€€€€€€€€€€½Ý¹±½…EH(€€€€€€€€€€€€ð½„ø(€€€€€€€€€€€€ñ‰ÕÑÑ½¸±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…ÉäˆÑåÁ”ô‰‰ÕÑÑ½¸ˆ½¹±¥¬õíÁÉ¥¹ÑEÉôø(€€€€€€€€€€€€€AÉ¥¹ÐEH(€€€€€€€€€€€€ð½‰ÕÑÑ½¸ø(€€€€€€€€€€ð½‘¥Øø(€€€€€€€€ð½Í•Ñ¥½¸ø((€€€€€€€€ð„´´Q½‘…äÍÕµµ…Éä€´´ø(€€€€€€€€ñÍ•Ñ¥½¸±…ÍÍ9…µ”ô‰…ÉˆÍÑå±”õíìµ…É¥¹	½ÑÑ½´è€ÈÀõôø(€€€€€€€€€€ñ ÈùQ½‘…äð½ Èø(€€€€€€€€€€ñ‘¥ØÍÑå±”õíì‘¥ÍÁ±…äè€™±•àœ°©ÕÍÑ¥™å½¹Ñ•¹Ðè€ÍÁ…”µ…É½Õ¹œ°Ñ•áÑ±¥¸è€•¹Ñ•Èœõôø(€€€€€€€€€€€€ñ‘¥Øø(€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰µÕÑ•ˆùI•ÅÕ•ÍÑÌð½ÍÁ…¸ø(€€€€€€€€€€€€€€ñ‘¥ØÍÑå±”õíì™½¹Ñ]•¥¡Ðè€àÀÀ°™½¹ÑM¥é”è€œÄ¸ÑÉ•´œõôùíÑ½‘…åI•ÅÕ•ÍÑÍôð½‘¥Øø(€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€ñ‘¥Øø(€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰µÕÑ•ˆùA…•Ìð½ÍÁ…¸ø(€€€€€€€€€€€€€€ñ‘¥ØÍÑå±”õíì™½¹Ñ]•¥¡Ðè€àÀÀ°™½¹ÑM¥é”è€œÄ¸ÑÉ•´œõôùíÑ½‘…åA…•Íôð½‘¥Øø(€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€ñ‘¥Øø(€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰µÕÑ•ˆù½±±•Ñ¥½¸ð½ÍÁ…¸ø(€€€€€€€€€€€€€€ñ‘¥ØÍÑå±”õíì™½¹Ñ]•¥¡Ðè€àÀÀ°™½¹ÑM¥é”è€œÄ¸ÑÉ•´œ°½±½Èè€Ù…È ´µ‰É…¹¤œõôø‘íÑ½‘…å½±±•Ñ¥½¹ôð½‘¥Øø(€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€ð½‘¥Øø(€€€€€€€€ð½Í•Ñ¥½¸ø((€€€€€€€€ñÍ•Ñ¥½¸±…ÍÍ9…µ”ô‰…ÉˆÍÑå±”õíìµ…É¥¹	½ÑÑ½´è€ÈÀõôø(€€€€€€€€€€ñ ÈùM¡½ÀÉ…Ñ•Ìð½ Èø(€€€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰µÕÑ•ˆùAÉ¥”Á•ÈÁ…”¸¡…¹•Ì…ÁÁ±äÑ¼¹•ÜÉ•ÅÕ•ÍÑÌ¸ð½Àø(€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰™¥•±ˆÍÑå±”õíìµ…É¥¹	½ÑÑ½´è€àõôø(€€€€€€€€€€€€ñ±…‰•°ù	±…¬…¹Ý¡¥Ñ”ð½±…‰•°ø(€€€€€€€€€€€€ñ¥¹ÁÕÐ(€€€€€€€€€€€€€ÑåÁ”ô‰¹Õµ‰•Èˆ(€€€€€€€€€€€€€Ù…±Õ”õíÉ…Ñ•	Ýô(€€€€€€€€€€€€€½¹¡…¹”õì¡”¤€ôøÍ•ÑI…Ñ•	Ü¡”¹Ñ…É•Ð¹Ù…±Õ”¥ô(€€€€€€€€€€€€€µ¥¸ôˆÀˆ(€€€€€€€€€€€€€µ…àôˆÄÀÀÀˆ(€€€€€€€€€€€€€ÍÑ•ÀôˆÄˆ(€€€€€€€€€€€€ø(€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰µÕÑ•ˆøð½ÍÁ…¸ø(€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰™¥•±ˆÍÑå±”õíìµ…É¥¹	½ÑÑ½´è€àõôø(€€€€€€€€€€€€ñ±…‰•°ù½±½ÕÈð½±…‰•°ø(€€€€€€€€€€€€ñ¥¹ÁÕÐ(€€€€€€€€€€€€€ÑåÁ”ô‰¹Õµ‰•Èˆ(€€€€€€€€€€€€€Ù…±Õ”õíÉ…Ñ•½±½Éô(€€€€€€€€€€€€€½¹¡…¹”õì¡”¤€ôøÍ•ÑI…Ñ•½±½È¡”¹Ñ…É•Ð¹Ù…±Õ”¥ô(€€€€€€€€€€€€€µ¥¸ôˆÀˆ(€€€€€€€€€€€€€µ…àôˆÄÀÀÀˆ(€€€€€€€€€€€€€ÍÑ•ÀôˆÄˆ(€€€€€€€€€€€€ø(€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰µÕÑ•ˆøð½ÍÁ…¸ø(€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€ñ‰ÕÑÑ½¸(€€€€€€€€€€€±…ÍÍ9…µ”õíÉ…Ñ•Í	ÕÍä€ü€‰±¸Í•½¹‘…Éäœ€è€‰±¸œô(€€€€€€€€€€€ÑåÁ”ô‰‰ÕÑÑ½¸ˆ(€€€€€€€€€€€‘¥Í…‰±•õíÉ…Ñ•Í	ÕÍåô(€€€€€€€€€€€½¹±¥¬õì ¤€ôøì(€€€€€€€€€€€€€Í•ÑI…Ñ•Í	ÕÍä¡ÑÉÕ”¤(€€€€€€€€€€€€€ÕÁ‘…Ñ•M¡½ÁI…Ñ•Ì¡9Õµ‰•È¡É…Ñ•	°¤°9Õµ‰•È¡É…Ñ•½±½È¤¤(€€€€€€€€€€€€€€€€¹Ñ¡•¸  ¤€ôøì(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•Í9½Ñ¥” I…Ñ•ÌÍ…Ù•ÍÕ•ÍÍ™Õ±±ä¸œ¤(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•	Ü¡ÍÑÉ¥¹œ¡9Õµ‰•È¡É…Ñ•	°¤¤¤(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•½±½È¡ÍÑÉ¥¹œ¡9Õµ‰•È¡É…Ñ•½±½È¤¤¤(€€€€€€€€€€€€€€€€€Í•Ñ9½Ñ¥”¡I…Ñ•ÌÕÁ‘…Ñ•Ñ¼€%í9Õµ‰•È¡É…Ñ•	Ü¤ô€	\¤€¼€%í9Õµ‰•È¡É…Ñ•½±½È¤ô€½±½ÕÉ€¤(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•Í9½Ñ¥” I…Ñ•ÌÍ…Ù•ÍÕ•ÍÍ™Õ±±ä¸œ¤(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•Í	ÕÍä¡™…±Í”¤(€€€€€€€€€€€€€€€ô¤(€€€€€€€€€€€€€€€€¹…Ñ  ¡•ÉÈèÕ¹­¹½Ý¸¤€ôøì(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•Í9½Ñ¥”¡•ÉÉ½ÉQ•áÐ¡•ÉÈ¤¤(€€€€€€€€€€€€€€€€€Í•ÑI…Ñ•Í	ÕÍä¡™…±Í”¤(€€€€€€€€€€€€€€€ô¤(€€€€€€€€€€€õô(€€€€€€€€€€ø(€€€€€€€€€€€M…Ù”É…Ñ•Ì(€€€€€€€€€€ð½‰ÕÑÑ½¸ø(€€€€€€€€€íÉ…Ñ•Í9½Ñ¥”€˜˜€ñÀù±…ÍÍ9…µ”ô‰…±•ÉÐ½¬ˆÍÑå±”õíìµ…É¥¹Q½Àè€àõôùíI…Ñ•Í9½Ñ¥•ôð½Àùô(€€€€€€€€ð½Í•Ñ¥½¸ø((€€€€€€€€ñÍ•Ñ¥½¸±…ÍÍ9…µ”ô‰…Éˆø(€€€€€€€€€€ñ ÈùI•ÅÕ•ÍÑÌð½ Èø(€€€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰µÕÑ•Íµ…±°ˆùI•™É•Í¡•Ì‰ä…Í•±˜•Ù•Éä€ÌÍ•½¹‘Ì¸ð½Àø(€€€€€€€€€íÉ½ÕÁÌ¹±•¹Ñ €ôôô€À€ü€ (€€€€€€€€€€€€ñÀ±…ÍÍ9…µ”ô‰µÕÑ•ˆù9¼É•ÅÕ•ÍÑÌå•Ð¸M¡…É”å½ÕÈEH½‘”Ý¥Ñ ÕÍÑ½µ•ÉÌ¸ð½Àø(€€€€€€€€€€¤€è€ (€€€€€€€€€€€€ñÕ°ù±…ÍÍ9…µ”ô‰½É‘•Èµ±¥ÍÐˆø(€€€€€€€€€€€€€íÉ½ÕÁÌ¹µ…À ¡œ¤€ôøì(€€€€€€€€€€€€€€€½¹ÍÐÍÑ…ÑÕÌ€ôÉ½ÕÁAÑ…ÑÕÌ¡œ¤(€€€€€€€€€€€€€€€½¹ÍÐ‰ÕÍä€ô‰ÕÍå%€ôôôœ¹É•ÅÕ•ÍÑ}¥(€€€€€€€€€€€€€€€½¹ÍÐ¡…Í]…¥Ñ¥¹œ€ôœ¹™¥±•Ì¹Í½µ” ¡˜¤€ôø˜¹ÍÑ…ÑÕÌ€ôôô€Ý…¥Ñ¥¹œœ¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸€ (€€€€€€€€€€€€€€€€€€ñ±¤±…ÍÍ9…µ”ô‰½É‘•Èµ¥Ñ•´ˆ­•äõíœ¹É•ÅÕ•ÍÑ}¥‘ôø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•ÈµÑ½Àˆø(€€€€€€€€€€€€€€€€€€€€€€ñˆøÍíœ¹É•ÅÕ•ÍÑ}¹½ôð½ˆø(€€€€€€€€€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”õí‰…‘”€‘íÍÑ…ÑÕÌ€ôôô€Á…ÉÑ¥…°œ€ü€ÁÉ¥¹Ñ¥¹œœ€èÍÑ…ÑÕÍõôø(€€€€€€€€€€€€€€€€€€€€€€€íÉ½ÕÁ1…‰•°¡ÍÑ…ÑÕÌ¤õô(€€€€€€€€€€€€€€€€€€€€ð½ÍÁ…¸ø(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•ÈµÑ½Àˆø(€€€€€€€€€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰™¥±”µ¹…µ”ˆø(€€€€€€€€€€€€€€€€€€€€€€€€ñˆùìÄ¹ÕÍÑ½µ•É}¹…µ•ôð½ˆø(€€€€€€€€€€€€€€€€€€€€€€ð½ÍÁ…¸ø(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•Èµµ•Ñ„ˆø(€€€€€€€€€€€€€€€€€€€€€€œ¹áÑ½Ñ…±}Á…•Íôíœ¹Ñ½Ñ…±}Á…•Ì€ôôô€Ä€ü€Á…”œ€è€Á…•Íô€€íœ¹½Á¥•ÍôìÌ¹½Á¥•Ì€ôôô€Ä€ü€½Áäœ€è€½Á¥•Ìô€€íœ¹½±½É}µ½‘”€ôôô€½±½Èœ€ü€½±½ÕÈœ€è€	±…¬…¹Ý¡¥Ñ”ô€€íœ¹Í¥‘•Ì€ôôô€‘ÕÁ±•àœ€ü€	½Ñ Í¥‘•Ìœ€è€=¹”Í¥‘”ô(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•Èµµ•Ñ„ˆø(€€€€€€€€€€€€€€€€€€€€€€ñˆÍÑå±”õíì½±½Èè€Ù…È ´µ‰É…¹¤œõôù	¥±°è€%íœ¹Ñ½Ñ…±}‰¥±±ôð½ˆø(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•ÈµÑ½Àˆø(€€€€€€€€€€€€€€€€€€€€€€ñÍÁ…¸±…ÍÍ9…µ”ô‰™¥±”µ¹…µ”ˆø(€€€€€€€€€€€€€€€€€€€€€€€€ñˆùìÄ¹ÕÍÑ½µ•É}¹…µ•ôð½ˆø(€€€€€€€€€€€€€€€€€€€€€€ð½ÍÁ…¸ø(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•Èµµ•Ñ„ˆø(€€€€€€€€€€€€€€€€€€€€€€í˜¹Á…•Íôí˜¹Á…•Ì€ôôô€Ä€ü€Á…”œ€è€Á…•Íô(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰½É‘•Èµ…Ñ¥½¹Ìˆø(€€€€€€€€€€€€€€€€€€€€€í…¹=Á•¸¡˜¤€€˜˜€ (€€€€€€€€€€€€€€€€€€€€€€€€ñ‰ÕÑÑ½¸(€€€€€€€€€€€€€€€€€€€€€€€€€±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…ÉäÍµ…±°µ‰Ñ¸ˆ(€€€€€€€€€€€€€€€€€€€€€€€€€ÑåÁ”ô‰‰ÕÑÑ½¸ˆ(€€€€€€€€€€€€€€€€€€€€€€€€€½¹±¥¬õì ¤€ôø½¹=Á•¸¡˜¥ô(€€€€€€€€€€€€€€€€€€€€€€€€ø(€€€€€€€€€€€€€€€€€€€€€€€€€=Á•¸™¥±”(€€€€€€€€€€€€€€€€€€€€€€€€ð½‰ÕÑÑ½¸ø(€€€€€€€€€€€€€€€€€€€€€€¥ô(€€€€€€€€€€€€€€€€€€€€ð½‘¥Øø(€€€€€€€€€€€€€€€€€€ð½±¤ø(€€€€€€€€€€€€€€€€¤(€€€€€€€€€€€€€€ô¥ô(€€€€€€€€€€€€€€ð½Õ°ø(€€€€€€€€€€€¥ô(€€€€€€€€ð½Í•Ñ¥½¸ø((€€€€€€€€ñ‘¥Ø±…ÍÍ9…µ”ô‰É½Üˆø(€€€€€€€€€€ñ„±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…Éäˆ¡É•˜ôˆŒ¼ˆø(€€€€€€€€€€€!½µ”(€€€€€€€€€€ð½„ø(€€€€€€€€€€ñ‰ÕÑÑ½¸±…ÍÍ9…µ”ô‰‰Ñ¸Í•½¹‘…ÉäˆÑåÁ”ô‰‰ÕÑÑ½¸ˆ½¹±¥¬õíÍ¥¹=ÕÑôø(€€€€€€€€€€€M¥¸½ÕÐ(€€€€€€€€€€ð½‰ÕÑÑ½¸ø(€€€€€€€€ð½‘¥Øø(€€€€€€ð½‘¥Øø(€€€€ð½µ…¥¸ø(€€¤)ô(
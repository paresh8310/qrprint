/* global qrprint */

const DEFAULTS = {
  supabaseUrl: 'https://yzbwbrqoansnujvihstk.supabase.co',
  anonKey: 'sb_publishable__wSC6u0ailH_9xEY2Z6Seg_BQFLCPsx',
}

const STATUS_LABEL = {
  waiting: 'Waiting',
  printing: 'Approved - printing',
  printed: 'Printed',
  denied: 'Denied',
  failed: 'Print failed',
  expired: 'Expired',
}

const $ = (id) => document.getElementById(id)

const els = {
  supabaseUrl: $('supabaseUrl'),
  anonKey: $('anonKey'),
  loginName: $('loginName'),
  password: $('password'),
  printerName: $('printerName'),
  dryRun: $('dryRun'),
  refreshPrinters: $('refreshPrinters'),
  testBtn: $('testBtn'),
  saveBtn: $('saveBtn'),
  setupMsg: $('setupMsg'),
  statusPill: $('statusPill'),
  orders: $('orders'),
  refreshBtn: $('refreshBtn'),
  log: $('log'),
}

function formConfig() {
  return {
    supabaseUrl: els.supabaseUrl.value.trim(),
    anonKey: els.anonKey.value.trim(),
    login: els.loginName.value.trim(),
    password: els.password.value,
    printerName: els.printerName.value,
    dryRun: els.dryRun.checked,
  }
}

function setPill(running, text) {
  els.statusPill.textContent = text || (running ? 'Watching for orders' : 'Not started')
  els.statusPill.className = `pill ${running ? 'on' : 'off'}`
}

function showSetup(message, kind) {
  els.setupMsg.textContent = message
  els.setupMsg.className = `msg ${kind || ''}`
}

function addLog(line) {
  const div = document.createElement('div')
  div.className = 'log-line'
  div.textContent = line
  els.log.prepend(div)
  while (els.log.childElementCount > 60) els.log.removeChild(els.log.lastChild)
}

function orderTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function renderOrders(list) {
  els.orders.textContent = ''
  if (!Array.isArray(list) || list.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'muted small'
    empty.textContent = 'No orders yet.'
    els.orders.appendChild(empty)
    return
  }
  for (const order of list.slice(0, 30)) {
    const li = document.createElement('li')
    li.className = 'order'

    const top = document.createElement('div')
    top.className = 'order-top'
    const num = document.createElement('b')
    const reqNo = order.request_no || order.order_no
    const idx = order.file_index || 1
    num.textContent = `#${reqNo}.${idx} - ${order.customer_name}`
    const badge = document.createElement('span')
    badge.className = `badge ${order.status}`
    badge.textContent = STATUS_LABEL[order.status] || order.status
    top.append(num, badge)

    const file = document.createElement('div')
    file.className = 'order-file'
    file.textContent = order.file_name

    const meta = document.createElement('div')
    meta.className = 'order-meta'
    meta.textContent =
      `${order.pages} ${order.pages === 1 ? 'page' : 'pages'} × ${order.copies} ` +
      `${order.copies === 1 ? 'copy' : 'copies'} · ` +
      `${order.color_mode === 'color' ? 'Colour' : 'Black and white'} · ` +
      `${order.sides === 'duplex' ? 'Both sides' : 'One side'} · ` +
      `${orderTime(order.created_at)}`

    li.append(top, file, meta)

    if (order.error) {
      const err = document.createElement('div')
      err.className = 'order-error'
      err.textContent = order.error
      li.appendChild(err)
    }
    els.orders.appendChild(li)
  }
}

async function loadPrinters(selected) {
  const printers = await window.qrprint.listPrinters()
  const current = selected !== undefined ? selected : els.printerName.value
  els.printerName.textContent = ''
  const defaultOption = document.createElement('option')
  defaultOption.value = ''
  defaultOption.textContent = 'System default printer'
  els.printerName.appendChild(defaultOption)
  for (const printer of printers) {
    const option = document.createElement('option')
    option.value = printer.name
    option.textContent = printer.isDefault ? `${printer.displayName} (default)` : printer.displayName
    els.printerName.appendChild(option)
  }
  els.printerName.value = printers.some((p) => p.name === current) ? current : ''
}

async function init() {
  const state = await window.qrprint.getState()
  const saved = state.config || {}
  els.supabaseUrl.value = saved.supabaseUrl || DEFAULTS.supabaseUrl
  els.anonKey.value = saved.anonKey || DEFAULTS.anonKey
  els.loginName.value = saved.login || ''
  els.password.value = saved.password || ''
  els.dryRun.checked = Boolean(saved.dryRun)
  await loadPrinters(saved.printerName || '')
  if (state.running) {
    setPill(true)
    showSetup('Running. Approved orders open the print dialog here.', 'ok')
  }
}

els.refreshPrinters.addEventListener('click', async () => {
  await loadPrinters()
  showSetup('Printer list refreshed.', '')
})

els.testBtn.addEventListener('click', async () => {
  showSetup('Checking connection...', '')
  const result = await window.qrprint.testConnection(formConfig())
  if (result.ok) {
    showSetup(`Connected to ${result.name}.`, 'ok')
  } else {
    showSetup(`Connection failed: ${result.error}`, 'error')
  }
})

els.saveBtn.addEventListener('click', async () => {
  showSetup('Saving...', '')
  const result = await window.qrprint.saveConfig(formConfig())
  if (result.ok) {
    showSetup('Saved. Watching for approved orders.', 'ok')
    setPill(true)
    addLog('App started. Watching for approved orders.')
  } else {
    showSetup(`Could not save: ${result.error}`, 'error')
  }
})

els.refreshBtn.addEventListener('click', async () => {
  await window.qrprint.refresh()
})

window.qrprint.onOrders(renderOrders)
window.qrprint.onLog(addLog)
window.qrprint.onStatus((status) => {
  if (status.running) setPill(true)
  else setPill(false, status.error ? 'Connection problem' : 'Not started')
  if (status.error) showSetup(`Connection problem: ${status.error}`, 'error')
})

init()

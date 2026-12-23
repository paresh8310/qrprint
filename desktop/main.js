const { app, BrowserWindow, ipcMain, Menu } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { OrderWorker } = require('./lib/worker')
const rest = require('./lib/supabase-rest')
const { printWithDialog } = require('./lib/electron-print')

const POLL_MS = 1500

let mainWindow = null
let configPath = ''
let config = null
let worker = null
let timer = null
let tickBusy = false

function send(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data)
  }
}

function log(message) {
  const line = `${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} ${message}`
  console.log(line)
  send('log', line)
}

function loadConfig() {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    config = null
  }
}

function cleanConfig(next) {
  return {
    supabaseUrl: String(next.supabaseUrl || '').trim().replace(/\/+$/, ''),
    anonKey: String(next.anonKey || '').trim(),
    login: String(next.login || '').trim(),
    password: String(next.password || ''),
    printerName: String(next.printerName || '').trim(),
    dryRun: Boolean(next.dryRun),
  }
}

function saveConfig(next) {
  const clean = cleanConfig(next)
  if (!/^https:\/\//.test(clean.supabaseUrl)) throw new Error('Server URL must start with https://')
  if (!clean.anonKey) throw new Error('Publishable key is required.')
  if (!clean.login) throw new Error('Shop login is required.')
  if (clean.password.length < 6) throw new Error('Shop password is too short.')
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify(clean, null, 2), { mode: 0o600 })
  config = clean
  return clean
}

function stopLoop() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  worker = null
}

function startLoop() {
  stopLoop()
  if (!config) {
    send('status', { running: false })
    return
  }
  worker = new OrderWorker(config, printWithDialog, log)
  timer = setInterval(() => {
    runTick()
  }, POLL_MS)
  send('status', { running: true })
  runTick()
}

async function runTick() {
  if (tickBusy || !worker || !config) return
  tickBusy = true
  try {
    const results = await worker.tick()
    for (const r of results) {
      if (r.ok) log(`Order #${r.order.order_no} sent to the printer (${r.order.file_name})`)
      else if (r.cancelled) log(`Order #${r.order.order_no} cancelled in the print dialog. Marked denied.`)
      else log(`Order #${r.order.order_no} failed: ${r.error}`)
    }
    const token = await worker.token()
    send('orders', await rest.listOrders(config, token))
    send('status', { running: true })
  } catch (e) {
    const message = e && e.message ? e.message : String(e)
    log(`Connection problem: ${message}`)
    send('status', { running: false, error: message })
  } finally {
    tickBusy = false
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 800,
    minWidth: 640,
    minHeight: 560,
    title: 'QRPrint Shop',
    backgroundColor: '#f4f8f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.loadFile(path.join(__dirname, 'renderer.html'))
}

ipcMain.handle('get-state', () => ({
  config,
  running: Boolean(timer),
}))

ipcMain.handle('save-config', (_event, next) => {
  try {
    const saved = saveConfig(next)
    startLoop()
    return { ok: true, config: saved }
  } catch (e) {
    return { ok: false, error: e.message || String(e) }
  }
})

ipcMain.handle('list-printers', async () => {
  try {
    if (!mainWindow) return []
    const list = await mainWindow.webContents.getPrintersAsync()
    return list.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault),
    }))
  } catch {
    return []
  }
})

ipcMain.handle('test-connection', async (_event, cfg) => {
  try {
    const clean = cleanConfig(cfg)
    const session = await rest.signIn(clean)
    const shop = await rest.getOwnShop(clean, session.token)
    if (!shop) return { ok: false, error: 'No shop is linked to this login.' }
    if (!shop.active) return { ok: false, error: 'This shop is switched off.' }
    return { ok: true, name: shop.name }
  } catch (e) {
    return { ok: false, error: e.message || String(e) }
  }
})

ipcMain.handle('refresh', async () => {
  await runTick()
  return { ok: true }
})

const isMac = process.platform === 'darwin'

const menuTemplate = isMac ? [
  {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideothers' },
      { type: 'separator' },
      { role: 'closeall' },
      { type: 'separator' },
      {
        label: 'Quit',
        accelerator: 'Cmd+Q',
        click: () => app.quit()
      }
    ]
  }
] : [
  {
    label: 'File',
    submenu: [
      { role: 'quit' }
    ]
  }
]

Menu.setMenu(isMac ? Menu.buildFromTemplate(menuTemplate) : null)

app.whenReady().then(() => {
  configPath = path.join(app.getPath('userData'), 'config.json')
  loadConfig()
  createWindow()
  mainWindow.webContents.once('did-finish-load', () => {
    if (config) startLoop()
  })
})

app.on('window-all-closed', () => {
  stopLoop()
  if (!isMac) app.quit()
})

app.on('before-quit', () => {
  stopLoop()
})

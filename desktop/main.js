const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { OrderWorker } = require('./lib/worker')
const { rpc } = require('./lib/supabase-rest')
const { printFile } = require('./lib/electron-print')

const POLL_MS = 3000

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

function saveConfig(next) {
  const clean = {
    supabaseUrl: String(next.supabaseUrl || '').trim().replace(/\/+$/, ''),
    anonKey: String(next.anonKey || '').trim(),
    shopId: String(next.shopId || '').trim(),
    deviceKey: String(next.deviceKey || '').trim(),
    printerName: String(next.printerName || '').trim(),
    dryRun: Boolean(next.dryRun),
  }
  if (!/^https:\/\//.test(clean.supabaseUrl)) throw new Error('Supabase URL must start with https://')
  if (!clean.anonKey) throw new Error('Publishable key is required.')
  if (!clean.shopId) throw new Error('Shop ID is required.')
  if (clean.deviceKey.length < 16) throw new Error('Device key is too short.')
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
  worker = new OrderWorker(config, printFile, log)
  timer = setInterval(() => {
    runTick()
  }, POLL_MS)
  send('status', { running: true })
  runTick()
}

async function fetchOrders() {
  const list = await rpc(config, 'print_owner_list_orders', {
    p_shop_id: config.shopId,
    p_device_key: config.deviceKey,
  })
  send('orders', Array.isArray(list) ? list : [])
}

async function runTick() {
  if (tickBusy || !worker || !config) return
  tickBusy = true
  try {
    const results = await worker.tick()
    for (const r of results) {
      if (r.ok) log(`Sent order #${r.order.order_no} to the printer (${r.order.file_name})`)
      else log(`Order #${r.order.order_no} failed: ${r.error}`)
    }
    await fetchOrders()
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
    const list = await rpc(
      {
        supabaseUrl: String(cfg.supabaseUrl || '').trim(),
        anonKey: String(cfg.anonKey || '').trim(),
      },
      'print_owner_list_orders',
      {
        p_shop_id: String(cfg.shopId || '').trim(),
        p_device_key: String(cfg.deviceKey || '').trim(),
      },
    )
    return { ok: true, count: Array.isArray(list) ? list.length : 0 }
  } catch (e) {
    return { ok: false, error: e.message || String(e) }
  }
})

ipcMain.handle('refresh', async () => {
  await runTick()
  return { ok: true }
})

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
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  stopLoop()
})

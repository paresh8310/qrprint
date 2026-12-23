// Shows a visible print window with the file loaded, then opens the Windows
// system print dialog with the order's copies, colour and sides pre-set.
// Resolves when the dialog closes: { ok: true }, { ok: false, cancelled: true }
// or { ok: false, error }.

const { BrowserWindow } = require('electron')
const fs = require('node:fs/promises')
const { pathToFileURL } = require('node:url')

const DIALOG_TIMEOUT_MS = 10 * 60 * 1000

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isCancel(reason) {
  return /cancel/i.test(String(reason || ''))
}

function printInWindow(win, options) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => done({ ok: false, error: 'The print dialog timed out.' }), DIALOG_TIMEOUT_MS)
    function done(value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    win.webContents.print(options, (success, failureReason) => {
      if (success) return done({ ok: true })
      if (isCancel(failureReason)) return done({ ok: false, cancelled: true })
      done({ ok: false, error: failureReason || 'The printer did not accept the job.' })
    })
  })
}

async function printWithDialog(filePath, order, config) {
  const win = new BrowserWindow({
    width: 900,
    height: 760,
    show: true,
    title: `Print order #${order.order_no}`,
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      plugins: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  const printOptions = {
    silent: false,
    printBackground: true,
    color: order.color_mode === 'color',
    copies: order.copies,
    deviceName: config.printerName || '',
    duplexMode: order.sides === 'duplex' ? 'longEdge' : 'simplex',
    margins: { marginType: 'default' },
  }

  try {
    if (order.mime_type === 'application/pdf') {
      await win.loadURL(pathToFileURL(filePath).toString())
    } else {
      const base64 = (await fs.readFile(filePath)).toString('base64')
      const html =
        '<!doctype html><html><head><meta charset="utf-8"><style>' +
        '@page{margin:10mm}html,body{margin:0;padding:0}' +
        'img{display:block;width:100%;height:auto}' +
        '</style></head><body>' +
        `<img src="data:${order.mime_type};base64,${base64}">` +
        '</body></html>'
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    }

    // The PDF viewer needs a moment to finish loading before the dialog opens.
    await wait(1500)
    if (win.isDestroyed()) return { ok: false, cancelled: true }

    // Windows and Mac attach the system print dialog to the printed window.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      win.show()
      win.focus()
    }
    const closed = new Promise((resolve) => {
      win.once('closed', () => resolve({ ok: false, cancelled: true }))
    })
    return await Promise.race([printInWindow(win, printOptions), closed])
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

module.exports = { printWithDialog }

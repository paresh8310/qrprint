// Prints a downloaded file with Electron's hidden window and silent print.

const { BrowserWindow } = require('electron')
const fs = require('node:fs/promises')
const { pathToFileURL } = require('node:url')

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function printInWindow(win, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => done(reject, new Error('Print timed out.')), timeoutMs)
    function done(fn, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    win.webContents.print(options, (success, failureReason) => {
      if (success) done(resolve, null)
      else done(reject, new Error(failureReason || 'The printer did not accept the job.'))
    })
  })
}

async function printFile(filePath, order, config) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { plugins: true, sandbox: true, contextIsolation: true },
  })

  const printOptions = {
    silent: true,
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

    // Silent print can race the PDF viewer. Give it a moment to render all pages.
    await wait(900)
    await printInWindow(win, printOptions, Math.max(90000, order.copies * 60000))
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

module.exports = { printFile }

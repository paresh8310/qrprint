// Order worker: claims approved orders one by one, downloads the file with a
// short-lived signed link, opens the print dialog on the shop PC, then marks
// the order printed, denied (shop cancelled the dialog) or failed. The file is
// deleted only after it is printed or denied. It does not need Electron, so
// the same code runs in the dry-run test script.

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const rest = require('./supabase-rest')

function extensionFor(mimeType) {
  if (mimeType === 'application/pdf') return '.pdf'
  if (mimeType === 'image/png') return '.png'
  return '.jpg'
}

class OrderWorker {
  constructor(config, printFile, log) {
    this.config = config
    this.printFile = printFile
    this.log = log || (() => {})
    this.running = false
    this.session = null
  }

  resetSession() {
    this.session = null
  }

  async token() {
    if (!this.session || Date.now() > this.session.expiresAt - 60000) {
      this.session = await rest.signIn(this.config)
    }
    return this.session.token
  }

  // Handles up to 5 approved orders, oldest first. Returns a short result list.
  async tick() {
    if (this.running) return []
    this.running = true
    const results = []
    try {
      while (results.length < 5) {
        const token = await this.token()
        const claimed = await rest.rpc(this.config, token, 'claim_order', {})
        const order = Array.isArray(claimed) ? claimed[0] : null
        if (!order) break

        const result = await this.process(token, order)
        results.push({ order, ...result })
        await this.finish(token, order, result)
      }
    } catch (e) {
      this.resetSession()
      throw e
    } finally {
      this.running = false
    }
    return results
  }

  async process(token, order) {
    let tempFile = null
    try {
      const url = await rest.signedFileUrl(this.config, token, order.file_path)
      const res = await fetch(url)
      if (!res.ok) throw new Error(`Could not download the file (${res.status})`)

      tempFile = path.join(os.tmpdir(), `qrprint-${order.id}${extensionFor(order.mime_type)}`)
      await fs.writeFile(tempFile, Buffer.from(await res.arrayBuffer()))

      if (this.config.dryRun) {
        this.log(
          `[dry run] Would open the print dialog for order #${order.order_no}: ${order.file_name} ` +
            `(${order.pages} pages x ${order.copies} copies, ${order.color_mode}, ${order.sides})`,
        )
        await new Promise((resolve) => setTimeout(resolve, 500))
        return { ok: true }
      }

      if (typeof this.printFile !== 'function') throw new Error('Printer is not set up.')
      const result = await this.printFile(tempFile, order, this.config)
      if (result && result.ok) return { ok: true }
      if (result && result.cancelled) return { ok: false, cancelled: true }
      return { ok: false, error: (result && result.error) || 'The print dialog failed.' }
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) }
    } finally {
      if (tempFile) fs.unlink(tempFile).catch(() => {})
    }
  }

  async finish(token, order, result) {
    const pResult = result.ok ? 'printed' : result.cancelled ? 'cancelled' : 'failed'
    const pError = result.error ? String(result.error).slice(0, 500) : null
    try {
      const done = await rest.rpc(this.config, token, 'finish_order', {
        p_order_id: order.id,
        p_result: pResult,
        p_error: pError,
      })
      if (!done) {
        this.log(`Could not mark order #${order.order_no} as finished.`)
        return
      }
      if (result.ok || result.cancelled) {
        if (await rest.deleteFile(this.config, token, order.file_path)) {
          await rest.rpc(this.config, token, 'mark_file_deleted', { p_order_id: order.id })
        }
      }
    } catch (e) {
      this.log(`Could not update order #${order.order_no}: ${e.message}`)
    }
  }
}

module.exports = { OrderWorker }

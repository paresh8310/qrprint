// Order worker: claims paid orders one by one, downloads the file, prints it,
// then marks the order printed or failed. It does not need Electron, so the
// same code runs in the dry-run test script.

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { rpc, publicFileUrl } = require('./supabase-rest')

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
  }

  // Prints up to 5 paid orders, oldest first. Returns a short result list.
  async tick() {
    if (this.running) return []
    this.running = true
    const results = []
    try {
      while (results.length < 5) {
        const claimed = await rpc(this.config, 'print_desktop_claim_next', {
          p_shop_id: this.config.shopId,
          p_device_key: this.config.deviceKey,
        })
        const order = Array.isArray(claimed) ? claimed[0] : null
        if (!order) break

        const result = await this.process(order)
        results.push({ order, ok: result.ok, error: result.error })
        await this.finish(order, result.ok, result.error)
      }
    } finally {
      this.running = false
    }
    return results
  }

  async process(order) {
    let tempFile = null
    try {
      const res = await fetch(publicFileUrl(this.config, order.file_path))
      if (!res.ok) throw new Error(`Could not download the file (${res.status})`)

      tempFile = path.join(os.tmpdir(), `qrprint-${order.id}${extensionFor(order.mime_type)}`)
      await fs.writeFile(tempFile, Buffer.from(await res.arrayBuffer()))

      if (this.config.dryRun) {
        this.log(
          `[dry run] Would print order #${order.order_no}: ${order.file_name} ` +
            `(${order.pages} pages x ${order.copies} copies, ${order.color_mode}, ${order.sides})`,
        )
        await new Promise((resolve) => setTimeout(resolve, 1000))
      } else {
        if (typeof this.printFile !== 'function') throw new Error('Printer is not set up.')
        await this.printFile(tempFile, order, this.config)
      }
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) }
    } finally {
      if (tempFile) fs.unlink(tempFile).catch(() => {})
    }
  }

  async finish(order, ok, error) {
    try {
      await rpc(this.config, 'print_desktop_finish_order', {
        p_order_id: order.id,
        p_shop_id: this.config.shopId,
        p_device_key: this.config.deviceKey,
        p_ok: ok,
        p_error: error ? String(error).slice(0, 500) : null,
      })
    } catch (e) {
      this.log(`Could not update order #${order.order_no}: ${e.message}`)
    }
  }
}

module.exports = { OrderWorker }

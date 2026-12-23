// Runs one worker pass in dry-run mode against the live backend.
// Usage:
//   QRPRINT_URL=... QRPRINT_KEY=... QRPRINT_SHOP=... QRPRINT_DEVICE=... node scripts/dry-run.js

const { OrderWorker } = require('../lib/worker')

const config = {
  supabaseUrl: process.env.QRPRINT_URL,
  anonKey: process.env.QRPRINT_KEY,
  shopId: process.env.QRPRINT_SHOP,
  deviceKey: process.env.QRPRINT_DEVICE,
  dryRun: true,
}

if (!config.supabaseUrl || !config.anonKey || !config.shopId || !config.deviceKey) {
  console.error('Set QRPRINT_URL, QRPRINT_KEY, QRPRINT_SHOP and QRPRINT_DEVICE.')
  process.exit(1)
}

const worker = new OrderWorker(config, null, (line) => console.log(line))

worker
  .tick()
  .then((results) => {
    if (results.length === 0) console.log('No paid orders.')
    for (const r of results) {
      console.log(
        r.ok
          ? `Order #${r.order.order_no}: printed (dry run)`
          : `Order #${r.order.order_no}: FAILED - ${r.error}`,
      )
    }
    process.exit(results.some((r) => !r.ok) ? 1 : 0)
  })
  .catch((e) => {
    console.error(`Worker error: ${e.message}`)
    process.exit(1)
  })

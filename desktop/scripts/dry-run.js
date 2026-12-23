// Runs one worker pass in dry-run mode against the live backend.
// Usage:
//   QRPRINT_URL=... QRPRINT_KEY=... QRPRINT_LOGIN=... QRPRINT_PASSWORD=... node scripts/dry-run.js

const { OrderWorker } = require('../lib/worker')

const config = {
  supabaseUrl: process.env.QRPRINT_URL,
  anonKey: process.env.QRPRINT_KEY,
  login: process.env.QRPRINT_LOGIN,
  password: process.env.QRPRINT_PASSWORD,
  dryRun: true,
}

if (!config.supabaseUrl || !config.anonKey || !config.login || !config.password) {
  console.error('Set QRPRINT_URL, QRPRINT_KEY, QRPRINT_LOGIN and QRPRINT_PASSWORD.')
  process.exit(1)
}

const worker = new OrderWorker(config, null, (line) => console.log(line))

worker
  .tick()
  .then((results) => {
    if (results.length === 0) console.log('No approved orders.')
    for (const r of results) {
      if (r.ok) {
        console.log(
          `Order #${r.order.order_no}: printed (dry run) - ${r.order.pages} pages x ${r.order.copies} copies, ${r.order.color_mode}, ${r.order.sides}`,
        )
      } else if (r.cancelled) {
        console.log(`Order #${r.order.order_no}: cancelled in print dialog (dry run)`)
      } else {
        console.log(`Order #${r.order.order_no}: FAILED - ${r.error}`)
      }
    }
    process.exit(results.some((r) => !r.ok && !r.cancelled) ? 1 : 0)
  })
  .catch((e) => {
    console.error(`Worker error: ${e.message}`)
    process.exit(1)
  })

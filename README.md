# QRPrint demo

A small demo of a QR print shop app. A customer scans a QR code, uploads a file, pays with a fake payment, and a Windows app on the shop computer prints the file.

## What is in this folder

| Folder | What it is |
| --- | --- |
| `web/` | Customer page (upload, fake pay, order status) and shop owner dashboard. React + Vite. |
| `desktop/` | Windows app in Electron. It watches for paid orders, downloads the file, prints it, and updates the order. |
| `supabase/migrations/0001_qrprint.sql` | Database tables, functions, access rules and the storage bucket. Already applied to the live project. |
| `test-files/demo.pdf` | A 2-page test PDF. |

## Live Supabase backend

The Supabase free org already has 2 active projects (its limit), so this demo uses the existing `cafeconnect` project. All demo names start with `print_` so they do not touch the CafeConnect tables.

- Project URL: `https://fyypvnspbbzpingmsvnu.supabase.co`
- Publishable key: in `web/.env.local` and `desktop/renderer.js`
- Storage bucket: `print-files` (public bucket, 10 MB limit, PDF / PNG / JPG only)
- Tables: `print_shops`, `print_orders`. Row level security is on. The browser cannot read or write them directly. It can only call the RPC functions.
- Demo shop: `Demo Xerox Shop`
  - Shop ID: `4eb413dd-3e10-4677-9f78-de5866c66a5a`
  - Device key: `qrprint-demo-key-8f3a2c9e7b1d4f60`
  - Prices: black and white ₹2 per page, colour ₹5 per page
- Owner dashboard: `#/owner?shop=4eb413dd-3e10-4677-9f78-de5866c66a5a&key=qrprint-demo-key-8f3a2c9e7b1d4f60`

The device key is a demo value. Change it from the Supabase SQL editor before real use.

## Run the web page

```bash
cd web
npm install
npm run dev      # http://localhost:3000
npm run build    # static files in web/dist
```

Open `#/` for the counter QR poster, `#/shop/<shop-id>` for the customer page, and `#/owner` for the owner dashboard.

The web env file is `web/.env.local` (not committed). Copy `web/.env.example` and fill it in on a new machine.

## Run the Windows app

Needs Node.js 20 or newer on the Windows PC.

```bash
cd desktop
npm install
npm start
```

In the app window:

1. The demo Supabase URL, publishable key and shop ID are already filled in. Paste the device key from above.
2. Pick your printer from the list (or keep the system default).
3. Tick **Dry run** first if you want to test without printing.
4. Click **Test connection**, then **Save and start**.

The app checks for paid orders every 3 seconds. It claims one order, downloads the file, prints it silently, and marks it `printed` or `failed`. Settings are saved in the Electron user data folder on that computer.

Make a single-file `.exe` on Windows:

```bash
npm run dist     # dist/QRPrint-0.1.0-portable.exe
```

### Printer options

- Colour: `color` is set from the order (black and white or colour).
- Copies: `copies` is set from the order.
- Both sides: the app passes `duplexMode: 'longEdge'`. Some printer drivers ignore this. Check on your printer.
- Paper size: the printer default is used. The PDF keeps its own size.
- Printing uses Electron `webContents.print` with `silent: true` in a hidden window. The callback fires when the job is sent to the printer, not when paper comes out.

## How the flow works

1. Customer page uploads the file to the `print-files` bucket at `<shop-id>/<random-uuid>.<ext>`.
2. Customer page calls `print_create_order`. The database checks every field, works out the price itself, and inserts a `paid` order with `payment_ref = 'demo'`.
3. The Windows app calls `print_desktop_claim_next`. That function picks the oldest paid order and marks it `printing` in one step, so two app copies cannot print the same order.
4. The app downloads the file, prints it, then calls `print_desktop_finish_order`.
5. The customer page checks `print_get_order` every 3 seconds and shows the new status.

## Test the worker without Electron

`desktop/scripts/dry-run.js` runs one worker pass in dry-run mode using plain Node. Useful for checking the backend without a printer or a window.

```bash
cd desktop
QRPRINT_URL=https://fyypvnspbbzpingmsvnu.supabase.co \
QRPRINT_KEY=<publishable key> \
QRPRINT_SHOP=4eb413dd-3e10-4677-9f78-de5866c66a5a \
QRPRINT_DEVICE=<device key> \
node scripts/dry-run.js
```

## What was tested

- Web build (`tsc --noEmit` + `vite build`) passes.
- Live browser test: home QR poster loads, upload `test-files/demo.pdf` (2 pages), fake payment ₹4, order #1 created, desktop worker printed it in dry-run mode, customer page changed to "Printed. Collect your pages.", owner dashboard showed the order and ₹4 demo earnings.
- Access checks: direct table read as anon is denied, wrong device key is rejected, bad page count is rejected, storage upload without a key is rejected.
- Desktop code passes `node --check`. The worker logic ran live against Supabase in dry-run mode.

Not tested here:

- Real printing on Windows (this demo was built on Linux with no printer). Do the first print with a real shop PC and printer.
- The portable `.exe` build (`npm run dist`). Run it on Windows.
- The Electron window itself (no display available here). Open `npm start` on Windows to see it.

## Demo limits (fix before real use)

- **Payment is fake.** `print_create_order` marks every order paid. For real money, add Cashfree or Razorpay, create the order only after the payment webhook confirms it, and remove anon access to `print_create_order`.
- **Files are public.** The bucket is public and file links use random UUIDs. For real use, make the bucket private and give the desktop app short-lived signed links.
- **No login for shops.** Access uses a device key. A real product needs shop accounts.
- **No DOCX support.** Only PDF, PNG and JPG. Word files need a converter on the desktop app.
- **Files are not deleted after printing.** Add a cleanup job (for example a Supabase cron) to delete old files.
- **One demo shop only.** Add a shop signup page later.
- **Shared Supabase project.** It lives in the CafeConnect project because of the free plan limit. Make a new project if you want a split.

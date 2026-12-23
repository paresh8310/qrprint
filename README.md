# QRPrint

A QR print shop app for xerox and print shops in India. A customer scans the shop QR code, uploads a PDF, JPG or PNG, and the shop approves or denies the order in the browser. The Windows app on the shop computer opens the Windows print dialog as soon as an order is approved, with the order's copies, colour and sides pre-set.

There is **no payment** in the app. The shop collects money at the counter.

- Live web app: https://paresh8310.github.io/qrprint/
- Backend: Supabase project `qrprint` (`yzbwbrqoansnujvihstk`, region `ap-south-1`)
- Windows app: Electron app in `desktop/`

## What is in this folder

| Path | What it is |
| --- | --- |
| `web/` | Web app (React + Vite + TypeScript): home, shop login, shop dashboard with permanent QR, customer upload page, admin page. |
| `desktop/` | Windows print app (Electron). It logs in as the shop, watches approved orders, downloads the file with a short-lived signed link, opens the Windows print dialog with the order's copies, colour and sides, then deletes the file and marks the order printed (or denied if the shop cancels the dialog). |
| `supabase/migrations/0001_qrprint.sql` | Database tables, RPCs, row level security, private storage bucket and storage policies. |
| `supabase/functions/admin/index.ts` | Edge function for the admin page: create shop, reset password, switch shop on or off. |
| `supabase/functions/cleanup/index.ts` | Edge function that deletes files after print, deny or 24 hours and marks the order record. |
| `.github/workflows/deploy.yml` | Builds `web/` and deploys it to GitHub Pages on each push to `main`. |
| `test-files/demo.pdf` | A small 2-page PDF for tests. |

## Product rules

1. No payment of any kind. No price fields, no pay button, no UPI or card code.
2. No shop sign-up. The owner (admin) creates each shop login from `#/admin`.
3. Each shop has one permanent QR code. The QR encodes only the permanent shop link. Offers or settings can change without changing the QR.
4. Customer form asks only: name, file, copies, black and white or colour, single side or both sides. Page count and a short summary show before submit.
5. New orders appear in the shop dashboard with the customer name, file, copies, colour, sides and an Open file button, plus Approve and Deny buttons.
6. Approve marks the order for printing. The desktop app immediately opens the Windows print dialog on the shop computer with the chosen copies, colour and sides. The shop clicks Print to confirm. Deny marks it denied.
7. Customer page shows one short status line: waiting for the shop, printing, ready, or denied.
8. Files are private. Only short-lived signed links are used (60 seconds in the browser, 120 seconds in the desktop app). The file is kept while the print dialog is open and deleted only after the print succeeds, the shop cancels the dialog (order becomes denied) or the shop denies the order. The scheduled cleanup deletes anything left after 24 hours.
9. Many shops share one app. Row level security and storage policies keep each shop on its own files, orders and data.

## Supabase setup

The project is ready. To recreate it on a new Supabase project:

1. Run `supabase/migrations/0001_qrprint.sql` in the SQL editor.
2. Set Edge Function secrets: `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `CLEANUP_KEY`.
3. Deploy the functions: `supabase functions deploy admin --no-verify-jwt` and `supabase functions deploy cleanup --no-verify-jwt`. The source is in `supabase/functions/`. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by Supabase at runtime.
4. Schedule cleanup. In the SQL editor, enable `pg_cron` and `pg_net`, then run (with your own `CLEANUP_KEY`):

```sql
select cron.schedule('qrprint-cleanup', '*/10 * * * *', $$
  select net.http_post(
    url := 'https://yzbwbrqoansnujvihstk.supabase.co/functions/v1/cleanup',
    headers := '{"Content-Type": "application/json", "x-cleanup-key": "<CLEANUP_KEY>"}'::jsonb,
    body := '{}'::jsonb
  );
$$);
```

Run cleanup by hand at any time:

```bash
curl -X POST https://yzbwbrqoansnujvihstk.supabase.co/functions/v1/cleanup \
  -H "Content-Type: application/json" -H "x-cleanup-key: <CLEANUP_KEY>" -d '{}'
```

The admin secrets and the service-role key are never in the web app or in this repo. The publishable key in `web/.env.production` and in `desktop/renderer.js` is a public client key.

## Use the admin page

1. Open https://paresh8310.github.io/qrprint/#/admin.
2. Log in with the admin username and password (stored in Supabase secrets `ADMIN_USERNAME` / `ADMIN_PASSWORD`).
3. Fill shop name, address, city, login (email or username) and password. Click **Create shop**.
4. Give the shop login and password to the shop owner.
5. Use **Reset password** or **Switch off / Switch on** for any shop. A switched-off shop cannot log in and cannot open files or orders.

A username login maps to `<username>@qrprint.app` inside Supabase Auth. The login form accepts the username or the full email.

## Use the shop dashboard

1. Open https://paresh8310.github.io/qrprint/#/login and log in.
2. The dashboard shows the shop name, the permanent QR code, Download QR, Print QR and the live order list (refreshes every 3 seconds).
3. **Open file** opens a 60-second signed link. **Approve** sends the order to the desktop app, which opens the Windows print dialog on the shop computer. **Deny** marks it denied and deletes the file.
4. The shop link has the form `https://paresh8310.github.io/qrprint/#/shop/<shop-id>`. The QR code encodes only this link. It never changes.

## Use the customer page

Open the shop QR link (or scan the counter QR). The form asks for name, file (PDF, JPG or PNG, up to 10 MB), copies, colour and sides. The page shows the page count and a summary before submit. After submit, the status line updates by itself: `Waiting for the shop.`, `Printing your file.`, `Ready. Collect your pages at the counter.`, or `Denied by the shop.` Refreshing the page keeps the current order status.

## Run the web app locally

```bash
cd web
npm install
npm run dev       # http://localhost:3000/qrprint/
npm run build     # tsc --noEmit + vite build -> web/dist
npm run preview   # serves web/dist at http://localhost:4173/qrprint/
```

`web/.env.local` (not committed) holds `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. `web/.env.production` is committed for the GitHub Pages build and holds only the public URL and publishable key.

The Vite base path is `./` (relative). Routes use hash URLs (`#/login`, `#/dashboard`, `#/admin`, `#/shop/<id>`), so direct open and refresh work on GitHub Pages and Vercel. The build also copies `index.html` to `404.html`.

## Run the Windows print app

Needs Node.js 20 or newer on the Windows PC.

```bash
cd desktop
npm install
npm start
```

In the app window:

1. Server URL and publishable key are filled in already. The shop enters the same login (email or username) and password as the dashboard.
2. Pick the printer, or keep the system default.
3. Tick **Dry run** first to test without printing.
4. Click **Test connection**, then **Save and start**.

The app checks for approved orders every 1.5 seconds. When an order is approved, it claims it, downloads the file with a signed link and opens a print window with the file loaded. After 1.5 seconds it opens the Windows system print dialog for that window, with copies, colour and sides pre-set from the order. **The shop only has to confirm the print in the dialog.**

Order states after Approve:

- Dialog opens: order stays `printing`. Customer sees `Printing your file.`
- Shop clicks Print and the job is sent to the printer: order becomes `printed`. Customer sees `Ready. Collect your pages at the counter.` File is deleted from storage and `file_deleted_at` is set.
- Shop cancels or closes the dialog without printing: order becomes `denied`. Customer sees `Denied by the shop.` File is deleted from storage and `file_deleted_at` is set. This is how "shop chose not to print" is recorded.
- Real print error (for example printer offline): order becomes `failed` with the error text shown in the dashboard. The file is kept for the 24-hour cleanup so the shop can still open it.
- The dialog is left open for 10 minutes: treated as a failure (`failed`), dialog closes, file kept.

The file is never deleted while the dialog is open. The callback fires when the job is sent to the printer spooler, not when paper comes out. Settings are saved in the Electron user data folder on that PC; the shop password is stored in that local config file.

Make a single-file .exe on Windows:

```bash
npm run dist      # dist/QRPrint-0.1.0-portable.exe
```

## Run the macOS print app

Needs Node.js 20 or newer on the Mac.

```bash
cd desktop
npm install
npm start
```

In the app window:

1. Server URL and publishable key are filled in already. The shop enters the same login (email or username) and password as the dashboard.
2. Pick the printer, or keep the system default.
3. Tick **Dry run** first to test without printing.
4. Click **Test connection**, then **Save and start**.

The app checks for approved orders every 1.5 seconds. When an order is approved, it claims it, downloads the file with a signed link and opens a print window with the file loaded. After 1.5 seconds it opens the macOS system print dialog for that window, with copies, colour and sides pre-set from the order. **The shop only has to confirm the print in the dialog.**

Order states after Approve:

- Dialog opens: order stays `printing`. Customer sees `Printing your file.`
- Shop clicks Print and the job is sent to the printer: order becomes `printed`. Customer sees `Ready. Collect your pages at the counter.` File is deleted from storage and `file_deleted_at` is set.
- Shop cancels or closes the dialog without printing: order becomes `denied`. Customer sees `Denied by the shop.` File is deleted from storage and `file_deleted_at` is set. This is how "shop chose not to print" is recorded.
- Real print error (for example printer offline): order becomes `failed` with the error text shown in the dashboard. The file is kept for the 24-hour cleanup so the shop can still open it.
- The dialog is left open for 10 minutes: treated as a failure (`failed`), dialog closes, file kept.

The file is never deleted while the dialog is open. The callback fires when the job is sent to the printer spooler, not when paper comes out. Settings are saved in the Electron user data folder on that Mac; the shop password is stored in that local config file.

Make a single-file .dmg on macOS:

```bash
npm run mac-dist      # dist/QRPrint-0.1.0-mac.dmg
```

### Mac printer notes (check on each printer model)

The app opens a visible print window with the file loaded, then calls Electron `webContents.print({ silent: false, copies, color, duplexMode, deviceName })`. On macOS this opens the system print dialog (Electron has no print preview; macOS may show a preview section in the dialog).

- **Copies:** the app passes `copies` from the order. Check that the dialog opens with the right number. The shop can change it in the dialog if needed.
- **Colour:** the app passes `color: true` for colour and `color: false` for black and white. Some macOS printer drivers ignore colour set from the app and use the printer's own colour setting. Check the dialog and one test print.
- **Both sides:** the app passes `duplexMode: 'longEdge'` for both sides and `'simplex'` for one side. Some drivers ignore duplex set from the app, and some printers without a duplex unit cannot print both sides. Check the dialog and one test print.
- **Printer choice:** if a printer is picked in the app, it is passed as `deviceName` (the system name). Leave "System default printer" to use the macOS default printer. The shop can pick another printer in the dialog.
- **Paper size:** the printer default is used. The PDF keeps its own page size; images print one per page.
- **Electron version:** the app pins Electron `^40.0.0`. Electron 38+ has the PDF printing fix, and Electron 40 is the last line where `duplexMode` works. Electron 41+ ignores `duplexMode`/`printBackground` (electron/electron#52048), so do not upgrade past 40 until that is fixed.
- **Callback meaning:** success means the job was sent to the printer spooler, not that paper came out. Check the printer queue for paper errors.
- **PDF load wait:** the app waits 1.5 seconds after the PDF loads before opening the dialog. If a large PDF opens slowly on a shop Mac, increase the wait in `desktop/lib/electron-print.js`.
- **macOS PC requirements:** install the printer driver, keep the Mac awake, and keep the app open and logged in.

Per-printer check list for Paresh (fill this in after testing on the shop PC):

| Printer model | Copies pre-filled | Colour pre-filled | Both sides pre-filled | Notes |
| --- | --- | --- | --- | --- |
| (example) HP LaserJet M1005 | yes | driver ignores it | no duplex unit | set colour in dialog |
|  |  |  |  |  |
| (Mac model) |  |  |  |  |

### Printer notes (check on each printer model)

The app opens a visible print window with the file loaded, then calls Electron `webContents.print({ silent: false, copies, color, duplexMode, deviceName })`. On Windows this opens the system print dialog (Electron has no print preview; Windows 11 shows "This app doesn't support print preview" in the dialog, which is normal).

- **Copies:** the app passes `copies` from the order. Check that the dialog opens with the right number. The shop can change it in the dialog if needed.
- **Colour:** the app passes `color: true` for colour and `color: false` for black and white. Some Windows printer drivers ignore colour set from the app and use the printer's own colour setting. Check the dialog and one test print.
- **Both sides:** the app passes `duplexMode: 'longEdge'` for both sides and `'simplex'` for one side. Some drivers ignore duplex set from the app, and some printers without a duplex unit cannot print both sides. Check the dialog and one test print.
- **Printer choice:** if a printer is picked in the app, it is passed as `deviceName` (the system name). Leave "System default printer" to use the Windows default. The shop can pick another printer in the dialog.
- **Paper size:** the printer default is used. The PDF keeps its own page size; images print one per page.
- **Electron version:** the app pins Electron `^40.0.0`. Electron 38+ has the PDF printing fix, and Electron 40 is the last line where `duplexMode` works. Electron 41+ ignores `duplexMode`/`printBackground` (electron/electron#52048), so do not upgrade past 40 until that is fixed.
- **Callback meaning:** success means the job was sent to the printer spooler, not that paper came out. Check the printer queue for paper errors.
- **PDF load wait:** the app waits 1.5 seconds after the PDF loads before opening the dialog. If a large PDF opens slowly on a shop PC, increase the wait in `desktop/lib/electron-print.js`.
- **Windows PC requirements:** install the printer driver, keep the PC awake, and keep the app open and logged in.

Per-printer check list for Paresh (fill this in after testing on the shop PC):

| Printer model | Copies pre-filled | Colour pre-filled | Both sides pre-filled | Notes |
| --- | --- | --- | --- | --- |
| (example) HP LaserJet M1005 | yes | driver ignores it | no duplex unit | set colour in dialog |
|  |  |  |  |  |

## Test the desktop worker without Electron

`desktop/scripts/dry-run.js` runs one worker pass in dry-run mode using plain Node against the live backend.

```bash
cd desktop
QRPRINT_URL=https://yzbwbrqoansnujvihstk.supabase.co \
QRPRINT_KEY=<publishable key> \
QRPRINT_LOGIN=<shop login> \
QRPRINT_PASSWORD=<shop password> \
node scripts/dry-run.js
```

## How the flow works

1. Customer page uploads the file to the private `print-files` bucket at `<shop-id>/<uuid>.<ext>`. Storage policy allows insert only into an active shop folder. There is no public read.
2. Customer page calls `create_order`. The database checks every field and inserts an order with status `waiting`.
3. Shop dashboard reads its own orders through row level security. Approve calls `approve_order` (`waiting` -> `printing`). Deny calls `deny_order` (`waiting` -> `denied`), deletes the file with the shop's login and calls `mark_file_deleted`.
4. Desktop worker logs in with the shop login, calls `claim_order` (`printing` + `claimed_at` set in one step), downloads the file with a 120-second signed link, shows the print window and opens the Windows print dialog. When the dialog closes it calls `finish_order(p_order_id, p_result, p_error)`: `printed` -> `printed`, `cancelled` -> `denied`, `failed` -> `failed`. On printed or cancelled it deletes the file and calls `mark_file_deleted`. On failed the file is kept for the 24-hour cleanup.
5. Customer page polls `get_order` every 3 seconds and shows one status line.
6. The `cleanup` edge function runs every 10 minutes by `pg_cron`. It removes any file for printed, denied or expired orders, removes any file older than 24 hours, marks `file_deleted_at`, and expires old `waiting` / `printing` orders.

## Security checks

- `anon` has no rights on `shops` and `orders` tables. Direct reads fail with `permission denied`.
- A shop login can read only its own shop and its own orders (RLS + security definer ownership checks in every RPC).
- A shop cannot approve or deny another shop's order, cannot claim it, and cannot get a signed link or list files in another shop's folder.
- The bucket is private. Public URLs do not work. Signed links last 60 seconds in the browser and 120 seconds in the desktop app.
- Admin credentials stay in Supabase Edge Function secrets. The admin function uses the service-role key only on the server.

## Deploy the web app to GitHub Pages

Pages is set to GitHub Actions as the source. Each push to `main` that changes `web/` or the workflow builds `web/` and deploys `web/dist` to https://paresh8310.github.io/qrprint/.

To redeploy by hand: GitHub repo -> Actions -> **Deploy web to GitHub Pages** -> Run workflow.

## Tested

- `npm run build` in `web/` passes (`tsc --noEmit` + Vite build) and writes `index.html`, `404.html` and `assets/`.
- `node --check` passes on all `desktop/` JavaScript files.
- Order state flow against the live Supabase backend (after changing `finish_order` to take `p_result`):
  - Approve: status `printing`, customer status `printing`, file present in storage, `mark_file_deleted` returns false while printing.
  - Dry-run desktop worker (`desktop/scripts/dry-run.js`): claims the approved order, logs the dialog values (2 pages x 2 copies, bw, duplex), marks it `printed`, deletes the file and sets `file_deleted_at`.
  - Dialog cancel path: `finish_order(p_result: 'cancelled')` after `claim_order` sets status `denied`, customer status `denied`, file still present until the worker deletes it, then deleted and `file_deleted_at` set.
  - Print error path: `finish_order(p_result: 'failed', p_error: ...)` sets status `failed` with error text, keeps the file, and `mark_file_deleted` returns false before 24 hours.
  - Old `finish_order(uuid, boolean, text)` signature is removed (call rejected with 404); invalid `p_result` is rejected (400).
- Earlier live tests (unchanged flow): admin create/reset/switch off-on, upload PDF, dashboard QR page, deny from dashboard, shop isolation, cleanup after 24 hours, `pg_cron` job scheduled every 10 minutes, customer status after refresh.

Not tested here (Linux VM, no Windows PC or printer):

- The real Windows system print dialog opening on Approve, and whether copies, colour and both sides are pre-filled on each printer model.
- The Electron print window itself (`npm start`).
- The portable `.exe` build (`npm run dist`).

Check these on the shop's Windows PC before selling (see the per-printer check list above).

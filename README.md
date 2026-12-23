# QRPrint

A QR print shop app for xerox and print shops in India. A customer scans the shop QR code, uploads a PDF, JPG or PNG, and the shop approves or denies the order in the browser. The Windows app on the shop computer prints approved orders silently.

There is **no payment** in the app. The shop collects money at the counter.

- Live web app: https://paresh8310.github.io/qrprint/
- Backend: Supabase project `qrprint` (`yzbwbrqoansnujvihstk`, region `ap-south-1`)
- Windows app: Electron app in `desktop/`

## What is in this folder

| Path | What it is |
| --- | --- |
| `web/` | Web app (React + Vite + TypeScript): home, shop login, shop dashboard with permanent QR, customer upload page, admin page. |
| `desktop/` | Windows print app (Electron). It logs in as the shop, watches approved orders, downloads the file with a short-lived signed link, prints it silently, deletes the file and marks the order printed. |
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
6. Approve marks the order for printing. The desktop app prints it with the chosen copies, colour and sides. Deny marks it denied.
7. Customer page shows one short status line: waiting for the shop, printing, ready, or denied.
8. Files are private. Only short-lived signed links are used (60 seconds in the browser, 120 seconds in the desktop app). Files are deleted after print or deny, and the scheduled cleanup deletes anything left after 24 hours.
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
3. **Open file** opens a 60-second signed link. **Approve** sends the order to the desktop app. **Deny** marks it denied and deletes the file.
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

The Vite base path is `/qrprint/`. Routes use hash URLs (`#/login`, `#/dashboard`, `#/admin`, `#/shop/<id>`), so direct open and refresh work on GitHub Pages. The build also copies `index.html` to `404.html`.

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

The app checks for approved orders every 3 seconds. It claims one order, downloads the file with a signed link, prints it silently with the order's copies, colour and duplex setting, deletes the file and marks the order printed. On a print error it marks the order `failed` with the error text. Settings are saved in the Electron user data folder on that PC; the shop password is stored in that local config file.

Make a single-file `.exe` on Windows:

```bash
npm run dist      # dist/QRPrint-0.1.0-portable.exe
```

### Printer notes

- Colour: Electron `color` option comes from the order (black and white or colour).
- Copies: Electron `copies` option comes from the order.
- Both sides: the app passes `duplexMode: 'longEdge'` for both sides and `'simplex'` for one side. Some printer drivers ignore this. Check on the real printer.
- Paper size: the printer default is used. The PDF keeps its own size.
- Printing uses Electron `webContents.print` with `silent: true` in a hidden window. The callback fires when the job is sent to the printer, not when paper comes out.
- Windows PC requirements: install the printer driver, keep the PC awake, and keep the app open and logged in.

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
4. Desktop worker logs in with the shop login, calls `claim_order` (`printing` + `claimed_at` set in one step), downloads the file with a 120-second signed link, prints it, calls `finish_order` (`printing` -> `printed`), deletes the file and calls `mark_file_deleted`.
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
- Live browser test against the live Supabase backend: admin login, create shop, shop login, dashboard with shop name and permanent QR, customer upload of `test-files/demo.pdf` (2 pages, copies 2, black and white), order appears in the dashboard, Open file signed link works (HTTP 200), Approve, desktop worker dry run marks the order printed with 2 copies and `bw`, file is removed from storage and `file_deleted_at` is set, customer status becomes ready.
- Second order: Deny in dashboard marks it denied, removes the file, and the customer page shows `Denied by the shop.`
- Shop isolation: second shop sees no orders, only its own shop row, cannot approve or deny the first shop's order, cannot claim it, cannot get a signed link or list the first shop's folder. Logged-out table reads fail with `permission denied`.
- Admin: reset password works (old password stops working), switch off blocks login (`User is banned`) and switch on restores it.
- Cleanup: an order older than 24 hours was expired, its file deleted and `file_deleted_at` set. `pg_cron` job `qrprint-cleanup` is scheduled every 10 minutes.
- Customer status page keeps the order after a page refresh.
- Live GitHub Pages site: home, shop login, demo QR page, dashboard load with no console errors.

Not tested here (no Windows PC or printer):

- Real printing on Windows (copies, colour, duplex, paper size).
- The portable `.exe` build (`npm run dist`).
- The Electron window itself (`npm start`).

Check these on the shop's Windows PC before selling.

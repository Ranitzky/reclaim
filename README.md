# reclaim

Send it. Track it. Reclaim it.

Reclaim is a self-hosted return tracker for one person. Create a return for each dropped-off parcel, keep the receipt, and follow the refund until it arrives. The web app is available in English and German.

## Run with Docker

```sh
docker compose up --build -d
```

Open [localhost:7575](http://localhost:7575) and choose password protection or passwordless access. Reclaim supplies one HTTP service. Use HTTPS through your reverse proxy to sign in securely and install the app on a phone. Preserve the request's host and set `X-Forwarded-Proto: https` at the proxy.

The Dockerfile supports Linux AMD64 and ARM64. Compose builds for the local architecture. To build one local tag for both architectures with a multi-platform image store:

```sh
docker build --platform linux/amd64,linux/arm64 --tag reclaim:latest .
```

The container runs as UID/GID 10001 and stores everything in `/data`. The Compose file uses a named volume. If you prefer a bind mount, give UID 10001 write permission to its host directory. Run one container per data directory. `TZ` controls the initial reminder time zone. The app's settings take precedence after setup.

### Unraid

Pushes to `main` and `v*` tags build and publish multi-architecture images (`linux/amd64`, `linux/arm64`) to `ghcr.io/ranitzky/reclaim`.

Unraid Compose defaults to `nobody:users` (`99:100`). Set **Extra Parameters** in the [Unraid template](https://github.com/Ranitzky/unraid-docker-templates/blob/main/templates/reclaim.xml) to `--user=99:100` to use the same identity. The template's **App Data** path and Compose's `RECLAIM_DATA_DIR` both map the host directory to `/data` in the container.

For a new installation using the default IDs, prepare the appdata directory before starting Reclaim. Prefer a cache-only/exclusive `appdata` share or `/mnt/cache/appdata/reclaim` for SQLite WAL performance.

```sh
mkdir -p /mnt/user/appdata/reclaim && chown 99:100 /mnt/user/appdata/reclaim
```

Install the template in Unraid or deploy `compose.unraid.yaml` with `.env` via Unraid **Compose Manager** or SSH.

```sh
cp .env.example .env
docker compose -f compose.unraid.yaml up -d
```

When switching between Compose and the template, stop the existing container first. Use the same host directory and the same UID and GID as the previous container so Reclaim can still write the SQLite database and receipts. For a Compose installation with custom `PUID` and `PGID`, set the matching `--user=UID:GID` in the template's **Advanced View**. For an older template installation using the image's `10001:10001` default, keep that identity in **Extra Parameters** or set `PUID=10001` and `PGID=10001` when switching to Compose.

### Update Reclaim

Official images with a published build revision check GitHub Container Registry at startup and every six hours. If `latest` points to a different build, a dot appears on the Settings button. Open Settings to find **Update available** and a link to this guide. The check fetches registry metadata. Local builds skip the check.

On Unraid, pull the image and recreate the container using your existing Compose configuration and data directory:

```sh
docker compose -f compose.unraid.yaml pull
docker compose -f compose.unraid.yaml up -d
```

If you set `RECLAIM_TAG` to a specific build in `.env`, change it to the tag you want to install before pulling.

## Track a return

The returns overview shows how much is outstanding and how much is overdue, grouped by currency. Overdue parcels appear under **Follow up now**. The remaining parcels show their next reminder under **Awaiting refunds**. Search by description, merchant, order number, carrier, or tracking number. Select the overdue subtotal to focus on overdue parcels.

Open **Settings** using the sliders icon in the top-right corner of the header. The overlay keeps your current list and search in place. Language applies as soon as you select it and is saved on the server. Expand **Reminders** to change the schedule and save it there. Channel setup, access settings, ZIP preview, and token actions open within the same overlay. Use **Back** to return to the expanded section.

Choose Light, Dark, or System setting in the overlay. The choice applies immediately and is saved in this browser. Reclaim follows the device by default. Light mode uses the landing page's lime accent. Dark mode uses violet surfaces and an apricot accent. The app header, favicon, and home screen icon use the landing page's return arrow.

- Select **New return** to the left of **Settings** in the header and enter a short description. Reclaim defaults to today's drop-off date. Add the date printed on the receipt if you log the parcel later.
- Photograph the receipt, upload images or PDFs, or reuse a receipt already attached to another parcel. Each file can be up to 20 MiB and each upload up to 100 MiB. If your phone has no connection to Reclaim, use its camera and upload the photo later.
- When creating a return with one JPEG or PNG receipt photo (up to 30 megapixels), Reclaim reads it on your server and fills in the tracking number and carrier when it finds a clear match. Carrier recognition covers DHL, Hermes, DPD, GLS and UPS. Review the suggested details before saving. You can always enter the details manually.
- To fill in missing shipping details for a saved return, open **Edit return** and choose **Read receipt** under **More details**. Review the suggested values and save.
- Closing, cancelling, or saving the return editor stops any scan still in progress. Start another scan to fill empty shipping fields again.
- Add a merchant, order number, expected refund, carrier or tracking number when available. Reclaim creates tracking links for DHL, Hermes, DPD, GLS and UPS. You can also paste a custom tracking link.
- Record partial payments with their dates. Reclaim subtracts them from the expected amount and keeps open totals separate by currency. Confirm the full refund once it arrives, or close the parcel with an optional note if you decide to accept a shortfall.
- Use the archive to find completed returns and reopen them.

## Reminders

Reclaim shows overdue parcels in the app. Defaults are seven calendar days after drop-off and every three days thereafter at 09:00 in the configured time zone. Set the first interval per parcel, snooze it to a date, or pause it indefinitely. The overdue indicator follows the first due date. Snoozing changes the notification schedule. A partial payment leaves the schedule in place.

Configure one or more channels in Settings to get messages while the app is closed:

- **ntfy.** Enter the full topic URL and an access token if required. Reclaim posts a plain-text message. [ntfy publish documentation](https://docs.ntfy.sh/publish/)
- **Pushover.** Enter your application token and user or group key. [Pushover Message API](https://pushover.net/api)
- **Webhook.** Enter an HTTP or HTTPS endpoint and optional bearer token. Reclaim sends a JSON POST with `title`, `message` and `count`. Tests include `test: true`. Opt in to include `returns` with merchant names, outstanding amounts in minor currency units, and currency codes.

Each channel sends a single message for the parcels currently due. After downtime it sends the current batch and resumes its schedule. A failed delivery is retried after 15 minutes on the affected channel. Reclaim checks the parcel state again before retrying. Channel settings show the last delivery error. The default payload contains only the count of parcels due.

## Export and backup

- **ZIP** contains `returns.json` and original receipt files under `attachments/`. Shared receipts keep their links. The portable archive covers returns, payments and receipts. Reclaim previews additions, identical records and conflicts. Keep local data or choose the imported version per conflict. The archive limit is 1 GiB.
- **CSV** has one row per parcel and uses minor currency units for amounts. Blank values indicate unknown amounts. The final-payment flag distinguishes a refund confirmed without entering the final amount. Individual payments are available in the ZIP export.
- **Full backup.** Stop Reclaim and copy its entire persistent data directory or Docker volume. Restore it to the same mount point before starting the container. This includes the database, receipts, settings, credentials and reminder history.

## REST API

Create a named token under **Settings → API tokens**. Save the raw token when displayed and pass it in `Authorization: Bearer <token>`. Revoking a token takes effect for subsequent requests. Configuration and data transfer use the browser session.

| Methods | Path | Purpose |
| --- | --- | --- |
| GET, POST | `/api/parcels` | List or create parcels |
| GET, PUT, DELETE | `/api/parcels/{id}` | Read, replace editable details, or delete a parcel |
| POST | `/api/parcels/{id}/state` | Set `state` to `open`, `refunded` or `waived` |
| PUT | `/api/parcels/{id}/reminder` | Set `paused` and `day` (empty or YYYY-MM-DD) |
| POST | `/api/parcels/{id}/payments` | Record a payment with `amount` and `date` |
| PUT, DELETE | `/api/parcels/{id}/payments/{payment}` | Correct or delete a payment |
| POST | `/api/parcels/{id}/attachments` | Upload `files` or link existing `attachment` IDs with multipart form data |
| DELETE | `/api/parcels/{id}/attachments/{attachment}` | Remove a receipt link |
| GET | `/api/attachments/{id}` | Read the original receipt |

Minimal create body: `{"description":"Winter jacket"}`. Optional editable fields are `merchant`, `orderNumber`, `carrier`, `tracking`, `trackingURL`, `notes`, `shipped` (YYYY-MM-DD), `currency` (defaults to EUR), `expected` (nullable integer in minor units) and `firstDays` (nullable integer). For a single request with receipts, send multipart data with the JSON in `parcel`, repeating `files` for uploads and `attachment` for receipt IDs to reuse. Listing accepts `q` and `state` (`open`, `due`, `archive`, `refunded`, or `waived`).

Use `If-Match: "<revision>"` on writes to detect concurrent updates. For refund confirmation, pass `bookBalance: true` to record the remaining known amount, or provide an optional integer `amount` for the final payment. For `waived`, pass an optional `note`.

## Development

Requires Go 1.26 or later, a C compiler, and Node.js 24 or later. Go serves the embedded frontend. esbuild bundles vanilla TypeScript. SQLite and the local filesystem hold persistent data. The app bundles DM Sans for the interface and Instrument Serif for display headings and the receipt total. [Font licenses](web/public/fonts/)

To try receipt scanning outside Docker, install [Tesseract](https://tesseract-ocr.github.io/tessdoc/Installation.html) with the German (`deu`) and English (`eng`) language data and make `tesseract` available on the server's PATH. The Docker image includes both languages.

Reclaim scales oversized JPEG and PNG images to a maximum edge of 2,400 pixels for OCR. If Tesseract fails, check the server log for the error and its diagnostic output.

```sh
npm ci
npm run dev
npm run check
go test ./...
npx playwright install chromium
npm run test:e2e
```

By default, local development uses `./data` and port 7575. Set `RECLAIM_DATA` or `RECLAIM_ADDR` to override either.

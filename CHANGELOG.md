# Changelog

## v0.1.0 (unreleased)

### What's new

- Track one return per parcel, search by merchant, order or tracking number, and see outstanding and overdue refunds by currency. Record partial refunds, close returns with a shortfall, and reopen archived returns.
- Attach receipt photos and PDFs, or reuse a receipt across parcels. Reclaim reads tracking numbers and carriers from JPEG and PNG receipts on your server. It recognizes DHL, Hermes, DPD, GLS, and UPS.
- Get due reminders in the app, via ntfy or Pushover, or through a webhook. Set a first reminder per parcel, snooze it, or pause it.
- Pick from previously saved merchants when creating or editing a return. Use Reclaim in English or German with Light, Dark, or System appearance, including as an installed web app on your phone.
- Export returns to CSV or transfer returns, payments, and receipts with a ZIP archive. Preview import conflicts before accepting changes. Manage returns through the REST API with named access tokens.
- Open settings and related forms in a single overlay. Published builds show when a new Docker image is available.

### Fixes

- Align drop-off date fields and refund buttons on iPhones, and improve header button contrast and layout on small screens.
- Dismiss save confirmations after three seconds. Return to the main list with a confirmation after recording a full refund or closing a return.
- Stop in-progress receipt scans when the return editor closes or saves.

### Docker and Unraid

- Publish named releases for Linux AMD64 and ARM64 to `ghcr.io/ranitzky/reclaim` after the CI checks pass. Unraid Compose stacks can follow `latest` or pin a version with `RECLAIM_TAG`.
- Use port `7575` by default. If a custom stack still maps to the previous container port `8080`, update its container port to `7575`. Keep the existing `/data` mount.

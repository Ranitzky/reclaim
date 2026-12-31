# Reclaim development quick reference

Run these commands from the repository root. Local development requires Go 1.26+, a C compiler for SQLite (CGO), and Node.js 24+. Install frontend and test dependencies with `npm ci` in a fresh worktree or after the lockfile changes.

## Run locally

`npm run dev` builds the frontend and starts the Go server. Open `http://localhost:7575`. By default, the server listens on `:7575` and stores data in `./data`.

Use a free port and a fresh data directory for an isolated local preview.

```sh
RECLAIM_ADDR=127.0.0.1:7576 RECLAIM_DATA="$(mktemp -d)" npm run dev
```

Open `http://127.0.0.1:7576`. `GET /healthz` returns `204` when SQLite is reachable. If the example port is in use, pick another free port and adjust the URL. Local dev and test servers are authorized. Access to a remote server requires explicit permission for that server and scope.

For manual receipt scanning, install Tesseract with `deu` and `eng` language data and make `tesseract` available on `PATH`. The Docker image includes both languages.

## Build and test

| Task | Command |
| --- | --- |
| Bundle the frontend into `web/public/app.js` | `npm run build` |
| Type-check the frontend | `npm run check` |
| Build a local executable | `npm run build && go build -o reclaim ./cmd/reclaim` |
| Run Go tests | `npm test` |
| Run a focused Go test | `go test ./internal/reclaim -run '^TestParseReceipt$'` |
| Install the browser for E2E tests | `npx playwright install chromium` |
| Run browser tests | `npm run test:e2e` |

Go embeds `web/public` at build time. After changing frontend assets, restart `npm run dev` to rebuild and serve them. `web/public/app.js` is generated and gitignored.

The E2E suite uses Node's test runner with Playwright Chromium. It builds the frontend and starts its own Go server on a free loopback port with temporary data. This example runs one browser test.

```sh
npm run build && node --test --test-name-pattern='^capture mobile receipts' tests/browser.test.mjs
```

If the sandbox blocks Go's build cache, set `GOCACHE` to a writable temporary directory. If `listen EPERM` blocks the E2E setup, rerun with local listener permission.

Before pushing, run `npm test` and `npm run test:e2e`. CI also runs TypeScript checks, `go vet ./...`, `go test -race ./...`, Compose validation, and a container smoke test. See [CI checks](.github/workflows/checks.yml) and the [release process](README.md#publish-a-release).

## Find the entry points

| Area | Path |
| --- | --- |
| Server startup and environment defaults | [`cmd/reclaim/main.go`](cmd/reclaim/main.go) |
| Go handlers, data storage, and Go tests | [`internal/reclaim/`](internal/reclaim/) |
| TypeScript UI and interface copy | [`web/src/`](web/src/) |
| Static assets, styles, and service worker | [`web/public/`](web/public/) |
| Browser tests | [`tests/browser.test.mjs`](tests/browser.test.mjs) |
| Docker setup and product documentation | [`README.md`](README.md) |

Use umlauts in German UI text and German replies. Reply in German for `/review`. Write source code comments in English and update the README in English for relevant feature changes. Update this quick reference when the documented workflows change.

import {after, before, test} from "node:test";
import assert from "node:assert/strict";
import {spawn, execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:net";
import {chromium, devices} from "playwright";

let browser;
let server;
let directory;
let url;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "reclaim-browser-"));
  const file = join(directory, "reclaim");
  execFileSync("go", ["build", "-o", file, "./cmd/reclaim"], {stdio: "inherit"});
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  url = `http://127.0.0.1:${port}`;
  server = spawn(file, [], {
    env: {...process.env, RECLAIM_ADDR: `127.0.0.1:${port}`, RECLAIM_DATA: join(directory, "data"), TZ: "Europe/Berlin"},
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(url + "/healthz").catch(() => undefined);
    if (response?.ok) break;
    if (attempt === 49) throw new Error("Reclaim did not start");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
  if (directory) await rm(directory, {force: true, recursive: true});
});

test("capture mobile receipts, track a partial payment and archive the full refund", async () => {
  const page = await browser.newPage({...devices["Pixel 7"], locale: "de-DE", baseURL: url});
  page.setDefaultTimeout(7500);
  const failures = [];
  page.on("pageerror", error => failures.push(error.message));
  await page.goto(url);
  await page.getByRole("heading", {name: "Reclaim einrichten"}).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const manifest = await page.request.get("/manifest.webmanifest");
  assert.equal(manifest.headers()["content-type"], "application/manifest+json");
  const pwa = await manifest.json();
  assert.equal(pwa.display, "standalone");
  assert.equal(pwa.icons.find(icon => icon.purpose === "maskable")?.src, "/icon-maskable-512.png");
  for (const icon of pwa.icons) {
    const asset = await page.request.get(icon.src);
    assert.equal(asset.headers()["content-type"], "image/png");
  }
  await page.getByLabel("Passwortloser Zugriff").check();
  await page.getByRole("button", {name: "Loslegen"}).click();
  await page.getByRole("button", {name: "Erste Retoure erfassen"}).click();

  const editor = page.getByRole("dialog");
  await editor.getByLabel("Dateien auswählen").setInputFiles({
    name: "Einlieferungsbeleg.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r5sAAAAASUVORK5CYII=", "base64"),
  });
  await editor.getByLabel("Beschreibung", {exact: true}).fill("Winterjacke");
  await editor.getByLabel("Händler", {exact: true}).fill("Beispielladen");
  await editor.getByLabel("Erwartete Erstattung").fill("100,00");
  await editor.getByText("Weitere Angaben").click();
  await editor.getByLabel("Einlieferungsdatum").fill("2020-12-01");
  await editor.getByLabel("Versanddienstleister", {exact: true}).selectOption("DHL");
  await editor.getByLabel("Sendungsnummer").fill("0012345");
  await editor.getByRole("button", {name: "Speichern", exact: true}).click();
  const returnRow = page.getByRole("button", {name: /Winterjacke/});
  await returnRow.waitFor();
  assert.match(await returnRow.innerText(), /fällig/i);
  assert.match(await page.locator(".receipt-total").innerText(), /100,00/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  if (process.env.RECLAIM_SCREENSHOT) await page.screenshot({path: process.env.RECLAIM_SCREENSHOT});

  await returnRow.click();
  const tracking = editor.getByRole("link", {name: "Sendung verfolgen"});
  assert.match(await tracking.getAttribute("href"), /piececode=0012345$/);
  const receipt = editor.getByRole("link", {name: "Einlieferungsbeleg.png"});
  const receiptResponse = await page.request.get(await receipt.getAttribute("href"));
  assert.equal(receiptResponse.headers()["content-type"], "image/png");

  await editor.getByRole("button", {name: "Zahlung erfassen"}).click();
  await editor.getByLabel("Betrag", {exact: true}).fill("60");
  await editor.getByRole("button", {name: "Speichern", exact: true}).click();
  await editor.getByText(/40,00/).waitFor();
  assert.match(await page.locator(".due-card").filter({hasText: "Winterjacke"}).innerText(), /60,00.*erhalten/);
  assert.match(await page.locator(".receipt-total").innerText(), /40,00/);
  await editor.getByRole("button", {name: "Erinnerungen", exact: true}).click();
  await editor.getByRole("button", {name: "Bis auf Weiteres pausieren"}).click();
  await editor.getByText("Erinnerungen pausiert").waitFor();
  await editor.getByRole("button", {name: "Erstattung bestätigen", exact: true}).click();
  await editor.getByRole("button", {name: /40,00.*erhalten und abschließen/}).click();
  await editor.getByRole("button", {name: "Retoure wieder öffnen"}).waitFor();
  await editor.getByRole("button", {name: "Schließen", exact: true}).click();
  await page.getByRole("button", {name: "Archiv", exact: true}).click();
  await page.getByRole("searchbox").fill("keine passende retoure");
  await page.getByRole("heading", {name: "Keine passenden Retouren"}).waitFor();
  await page.getByRole("searchbox").fill("0012345");
  await returnRow.waitFor();
  assert.match(await returnRow.innerText(), /Erstattet/);
  assert.deepEqual(failures, []);
  await page.close();
});

test("download and preview a ZIP, switch language and issue a script token", async () => {
  const page = await browser.newPage({locale: "de-DE", baseURL: url, viewport: {width: 1280, height: 900}});
  page.setDefaultTimeout(7500);
  const bootstrap = await page.request.get(url + "/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post(url + "/api/setup", {data: {mode: "open"}});
  }
  const created = await page.request.post(url + "/api/parcels", {data: {description: "ZIP test"}});
  assert.equal(created.status(), 201);
  const all = await page.request.get(url + "/api/parcels");
  const count = (await all.json()).length;
  await page.goto(url);
  await page.getByRole("heading", {name: "Auf Erstattung warten"}).waitFor();
  await page.getByRole("button", {name: /ZIP test/}).waitFor();
  await page.locator("nav").getByRole("button", {name: "Einstellungen", exact: true}).click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", {name: "ZIP exportieren"}).click();
  const downloaded = await downloadPromise;
  const file = join(directory, "export.zip");
  await downloaded.saveAs(file);
  await page.getByLabel("ZIP importieren", {exact: true}).setInputFiles(file);
  await page.getByRole("heading", {name: "Importvorschau"}).waitFor();
  await page.getByText(new RegExp(`${count} identisch`)).waitFor();
  await page.getByRole("dialog").getByRole("button", {name: "ZIP importieren", exact: true}).click();
  await page.getByRole("dialog").waitFor({state: "hidden"});

  await page.getByLabel("Sprache", {exact: true}).selectOption("en");
  await page.getByRole("button", {name: "Speichern", exact: true}).click();
  await page.getByRole("heading", {name: "Settings", exact: true}).waitFor();
  await page.getByLabel("Token name").fill("test script");
  await page.getByRole("button", {name: "Create token"}).click();
  const raw = await page.getByRole("dialog").getByRole("textbox", {name: "API tokens"}).inputValue();
  const headers = {Authorization: `Bearer ${raw}`};
  const response = await page.request.get("/api/parcels?q=ZIP%20test", {headers});
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).length, 1);
  assert.equal((await page.request.get("/api/channels", {headers})).status(), 401);
  await page.close();
});

test("group overdue and waiting parcels and keep receipt totals separate by currency", async () => {
  const page = await browser.newPage({locale: "de-DE", colorScheme: "light", baseURL: url, viewport: {width: 860, height: 800}});
  page.setDefaultTimeout(7500);
  const fontRequests = [];
  page.on("request", request => {
    if (request.resourceType() === "font") fontRequests.push(request.url());
  });
  let bootstrap = await (await page.request.get("/api/bootstrap")).json();
  if (bootstrap.setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
    bootstrap = await (await page.request.get("/api/bootstrap")).json();
  }
  const updated = await page.request.put("/api/settings", {data: {...bootstrap.settings, language: "de"}});
  assert.equal(updated.status(), 200);
  const daysAgo = days => new Date(Date.parse(bootstrap.today) - days * 86_400_000).toISOString().slice(0, 10);
  const fixtures = [
    {description: "USB-C-Dockingstation", merchant: "Amazon", carrier: "DHL", shipped: daysAgo(12), expected: 8995},
    {description: "Winterparka", merchant: "Zalando", carrier: "Hermes", shipped: daysAgo(9), expected: 10000},
    {description: "Schreibtischzubehör", merchant: "IKEA", expected: 6600},
    {description: "Laufschuhe", merchant: "SportScheck", expected: 6900},
    {description: "Leinenhemd", merchant: "COS", expected: 2000},
  ];
  for (const data of fixtures) {
    const response = await page.request.post("/api/parcels", {data});
    assert.equal(response.status(), 201);
    if (data.description === "Winterparka") {
      const parcel = await response.json();
      const paid = await page.request.post(`/api/parcels/${parcel.id}/payments`, {data: {amount: 6000, date: daysAgo(1)}});
      assert.equal(paid.status(), 200);
    }
  }

  await page.goto(url);
  const due = page.getByRole("region", {name: "Jetzt nachfassen"});
  const waiting = page.getByRole("region", {name: "Auf Erstattung warten"});
  const receipt = page.getByRole("region", {name: "Offene Erstattungen"});
  await due.getByRole("button", {name: /USB-C-Dockingstation/}).waitFor();
  await waiting.getByRole("button", {name: /Schreibtischzubehör/}).waitFor();
  assert.match(await receipt.locator(".receipt-total").innerText(), /284,95/);
  assert.match(await receipt.locator(".receipt-footer").innerText(), /129,95/);
  await page.evaluate(() => document.fonts.ready);
  assert.deepEqual([...new Set(fontRequests)].sort(), [
    new URL("/fonts/dm-sans.woff2", url).href,
    new URL("/fonts/instrument-serif.woff2", url).href,
  ]);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgb(248, 248, 242)");
  const appearance = () => page.evaluate(() => ({
    accent: getComputedStyle(document.querySelector(".create")).backgroundColor,
    receipt: getComputedStyle(document.querySelector(".refund-receipt")).backgroundColor,
    logo: new URL(document.querySelector(".brand img").currentSrc).pathname,
  }));
  assert.deepEqual(await appearance(), {accent: "rgb(213, 239, 102)", receipt: "rgb(36, 40, 32)", logo: "/mark.svg"});

  if (process.env.RECLAIM_DASHBOARD_SCREENSHOT) await page.screenshot({path: process.env.RECLAIM_DASHBOARD_SCREENSHOT});
  await page.emulateMedia({colorScheme: "dark"});
  await page.waitForFunction(() => document.querySelector(".brand img").currentSrc.endsWith("/mark-dark.svg"));
  assert.deepEqual(await appearance(), {accent: "rgb(255, 186, 131)", receipt: "rgb(52, 50, 76)", logo: "/mark-dark.svg"});
  if (process.env.RECLAIM_DARK_SCREENSHOT) await page.screenshot({path: process.env.RECLAIM_DARK_SCREENSHOT});
  await page.emulateMedia({colorScheme: "light"});
  await page.waitForFunction(() => document.querySelector(".brand img").currentSrc.endsWith("/mark.svg"));
  await receipt.getByRole("button", {name: /nur fällige/i}).click();
  assert.equal(await waiting.isVisible(), false);
  await receipt.getByRole("button", {name: /nur fällige/i}).click();
  await waiting.waitFor();
  await page.getByRole("searchbox").fill("IKEA");
  assert.equal(await due.getByRole("button").count(), 0);
  assert.equal(await waiting.getByRole("button").count(), 1);
  await page.getByRole("searchbox").clear();

  const foreign = await page.request.post("/api/parcels", {data: {description: "CHF return", expected: 1234, currency: "CHF"}});
  assert.equal(foreign.status(), 201);
  await page.reload();
  await waiting.getByRole("button", {name: /CHF return/}).waitFor();
  const totals = await receipt.locator(".receipt-total").innerText();
  assert.match(totals, /284,95\s*€/);
  assert.match(totals, /12,34\s*CHF/);
  await page.close();
});

test("switch appearance immediately, persist it, and follow the system again", async () => {
  const page = await browser.newPage({locale: "de-DE", colorScheme: "light", baseURL: url});
  page.setDefaultTimeout(7500);
  const bootstrap = await page.request.get("/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
  }

  const appearance = page.getByLabel(/^(Farbschema|Color scheme)$/);
  const favicon = page.locator('link[rel="icon"]');
  const themeColor = page.locator('meta[name="theme-color"]');
  async function openSettings() {
    await page.locator("nav").getByRole("button", {name: /^(Einstellungen|Settings)$/}).click();
    await appearance.waitFor();
  }
  async function expectTheme(theme) {
    const dark = theme === "dark";
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
    await page.waitForFunction(
      path => document.querySelector(".brand img")?.currentSrc.endsWith(path),
      dark ? "/mark-dark.svg" : "/mark.svg",
    );
    assert.match(await favicon.getAttribute("href"), dark ? /\/mark-dark\.svg$/ : /\/mark\.svg$/);
    assert.equal(await themeColor.getAttribute("content"), dark ? "#181820" : "#f6f5ef");
  }

  await page.goto(url);
  await openSettings();
  assert.equal(await appearance.inputValue(), "system");
  await expectTheme("light");

  await appearance.selectOption("dark");
  await expectTheme("dark");
  await page.reload();
  await openSettings();
  assert.equal(await appearance.inputValue(), "dark");
  await expectTheme("dark");

  await page.emulateMedia({colorScheme: "dark"});
  await appearance.selectOption("light");
  await expectTheme("light");
  await appearance.selectOption("system");
  await expectTheme("dark");
  await page.emulateMedia({colorScheme: "light"});
  await expectTheme("light");
  await page.close();
});

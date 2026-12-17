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
  await page.clock.install();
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
  const toast = page.locator("#toast");
  const saveNotice = toast.getByText("Gespeichert", {exact: true});
  const fade = await saveNotice.evaluate(element => {
    const [animation] = element.getAnimations();
    const {delay, duration} = animation.effect.getComputedTiming();
    animation.currentTime = delay + duration / 2;
    return {delay, opacity: Number(getComputedStyle(element).opacity)};
  });
  assert.equal(fade.delay, 3000);
  assert.ok(fade.opacity > 0 && fade.opacity < 1, "The save toast should fade out");
  await saveNotice.waitFor({state: "detached"});
  assert.equal(await toast.isVisible(), false);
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
  const paymentStatus = editor.getByRole("status").filter({hasText: "Gespeichert"});
  await paymentStatus.waitFor();
  await page.clock.runFor(3000);
  assert.equal(await paymentStatus.isVisible(), false, "The payment confirmation should disappear after 3 seconds");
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

test("prefill shipping details from a receipt and preserve manual edits", async () => {
  const page = await browser.newPage({locale: "de-DE", baseURL: url});
  const bootstrap = await page.request.get("/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
  }
  await page.route("**/api/receipts/scan", route => route.fulfill({
    json: {carrier: "DHL", tracking: "001234567890"},
  }));
  await page.goto(url);
  await page.getByRole("button", {name: "Retoure erfassen", exact: true}).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Beleg fotografieren").setInputFiles({
    name: "Einlieferungsbeleg.jpg", mimeType: "image/jpeg", buffer: Buffer.from("receipt"),
  });
  const tracking = editor.getByLabel("Sendungsnummer");
  const carrier = editor.getByLabel("Versanddienstleister", {exact: true});
  await editor.getByText("Bitte prüfe die übernommenen Angaben.").waitFor();
  assert.equal(await tracking.inputValue(), "001234567890");
  assert.equal(await carrier.inputValue(), "DHL");

  await tracking.fill("1234567890");
  await editor.getByRole("button", {name: "Entfernen", exact: true}).click();
  assert.equal(await tracking.inputValue(), "1234567890");
  assert.equal(await carrier.inputValue(), "");

  await tracking.fill("");
  await carrier.selectOption("Hermes");
  await carrier.selectOption("");
  await editor.getByLabel("Beleg fotografieren").setInputFiles({
    name: "Richtiger Beleg.jpg", mimeType: "image/jpeg", buffer: Buffer.from("another receipt"),
  });
  await editor.getByText("Bitte prüfe die übernommenen Angaben.").waitFor();
  assert.equal(await tracking.inputValue(), "001234567890");
  assert.equal(await carrier.inputValue(), "DHL");
  await page.close();
});

test("cancel pending receipt scans and retry them when editing a saved return", async () => {
  const page = await browser.newPage({locale: "de-DE", baseURL: url});
  page.setDefaultTimeout(7500);
  const bootstrap = await page.request.get("/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
  }
  const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r5sAAAAASUVORK5CYII=", "base64");
  const created = await page.request.post("/api/parcels", {
    multipart: {
      parcel: JSON.stringify({description: "Versandangaben nachtragen", carrier: "DHL"}),
      files: {name: "Beleg.png", mimeType: "image/png", buffer: photo},
    },
  });
  assert.equal(created.status(), 201);
  const parcel = await created.json();
  const scanPath = `**/api/attachments/${parcel.attachments[0].id}/scan`;
  const parcelPath = `**/api/parcels/${parcel.id}`;
  await page.route(scanPath, () => {});
  await page.goto(url);
  const row = page.getByRole("button", {name: /Versandangaben nachtragen/});
  const editor = page.getByRole("dialog");
  const edit = editor.getByRole("button", {name: "Retoure bearbeiten", exact: true});
  const scan = editor.getByRole("button", {name: "Beleg auslesen", exact: true});
  const dismiss = editor.getByRole("button", {name: "Schließen", exact: true});
  const save = editor.getByRole("button", {name: "Speichern", exact: true});
  const tracking = editor.getByLabel("Sendungsnummer");

  async function expectScanAbort(leave) {
    await row.click();
    await edit.click();
    const [started] = await Promise.all([page.waitForRequest(scanPath), scan.click()]);
    const [aborted] = await Promise.all([
      page.waitForEvent("requestfailed", {predicate: request => request === started, timeout: 3500}),
      leave(),
    ]);
    assert.match(aborted.failure().errorText, /ERR_ABORTED/);
  }
  await expectScanAbort(() => dismiss.click());
  await editor.waitFor({state: "hidden"});
  await expectScanAbort(() => page.keyboard.press("Escape"));
  await editor.waitFor({state: "hidden"});
  await expectScanAbort(() => editor.getByRole("button", {name: "Abbrechen", exact: true}).click());
  await edit.waitFor();
  await dismiss.click();
  await editor.waitFor({state: "hidden"});

  const releaseSave = Promise.withResolvers();
  await page.route(parcelPath, async route => {
    if (route.request().method() === "PUT") await releaseSave.promise;
    await route.continue();
  });
  await expectScanAbort(() => save.click());
  releaseSave.resolve();
  await edit.waitFor();
  await dismiss.click();
  await editor.waitFor({state: "hidden"});
  await page.unroute(parcelPath);
  await page.unroute(scanPath);

  const finishScan = Promise.withResolvers();
  await page.route(scanPath, async route => {
    await finishScan.promise;
    await route.fulfill({json: {carrier: "DHL", tracking: "001234567890"}});
  });
  await row.click();
  await edit.click();
  await Promise.all([page.waitForRequest(scanPath), scan.click()]);
  await tracking.fill("1234567890");
  await tracking.fill("");
  finishScan.resolve();
  await editor.getByText("Bitte gleiche die Angaben im Formular mit dem Beleg ab.").waitFor();
  assert.equal(await tracking.inputValue(), "");

  await scan.click();
  await editor.getByText("Bitte prüfe die übernommenen Angaben.").waitFor();
  assert.equal(await tracking.inputValue(), "001234567890");
  const before = await page.request.get(`/api/parcels/${parcel.id}`);
  assert.equal((await before.json()).tracking, "");
  await save.click();
  await editor.getByRole("link", {name: "Sendung verfolgen"}).waitFor();
  assert.equal(await editor.getByRole("link", {name: "Beleg.png"}).count(), 1);
  await page.close();
});

test("show an update in the settings without resetting an open form", async () => {
  const page = await browser.newPage({...devices["Pixel 7"], viewport: {width: 290, height: 800}, locale: "de-DE", baseURL: url});
  const bootstrap = await page.request.get("/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
  }
  await page.clock.install();
  let available = false;
  await page.route("**/api/update", route => route.fulfill({json: {available}}));
  const initialCheck = page.waitForResponse("**/api/update");
  await page.goto(url);
  await initialCheck;
  const header = page.getByRole("banner");
  const settingsButton = header.getByRole("button", {name: "Einstellungen"});
  const create = header.getByRole("button", {name: "Retoure erfassen", exact: true});
  await settingsButton.waitFor();
  const settingsBounds = await settingsButton.boundingBox();
  const navBounds = await header.getByRole("navigation").boundingBox();
  const createBounds = await create.boundingBox();
  assert.ok(createBounds.x + createBounds.width < settingsBounds.x);
  assert.ok(Math.abs(createBounds.y + createBounds.height / 2 - settingsBounds.y - settingsBounds.height / 2) < 1);
  assert.ok(settingsBounds.y + settingsBounds.height <= navBounds.y);
  assert.ok(Math.abs(settingsBounds.x + settingsBounds.width - navBounds.x - navBounds.width) < 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await settingsButton.getAttribute("aria-describedby"), null);
  await settingsButton.click();

  const settings = page.locator("#settings-dialog");
  const update = settings.locator(".update-notice");
  const draft = settings.locator('[name="firstDays"]');
  await settings.locator("#reminder-settings summary").click();
  await draft.fill("13");
  assert.equal(await update.isVisible(), false);
  available = true;
  await page.clock.fastForward(60_000);
  await update.waitFor();
  assert.match(await update.innerText(), /Update verfügbar/);
  assert.equal(await update.getByRole("link", {name: "Zur Update-Anleitung"}).getAttribute("href"),
    "https://github.com/Ranitzky/reclaim#update-reclaim");
  assert.equal(await draft.inputValue(), "13");
  assert.equal(await settings.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);
  await page.keyboard.press("Escape");
  assert.equal(await settingsButton.getAttribute("aria-describedby"), "settings-update-description");
  assert.equal(await settingsButton.evaluate(button => getComputedStyle(button, "::after").width), "7px");

  available = false;
  await settingsButton.click();
  await update.waitFor();
  await page.clock.fastForward(60_000);
  await update.waitFor({state: "hidden"});
  assert.equal(await settingsButton.getAttribute("aria-describedby"), null);
  await page.close();
});

test("keep the return list in place while using the settings overlay", async () => {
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
  await page.getByRole("searchbox").fill("ZIP test");
  await page.getByRole("button", {name: /ZIP test/}).waitFor();
  const settings = page.locator("#settings-dialog");
  const detail = settings.locator("#settings-detail");
  const reminders = settings.locator("#reminder-settings");
  const channels = settings.locator("#channels");
  const data = settings.locator("#settings-data");
  const tokens = settings.locator("#settings-tokens");
  await page.getByRole("banner").getByRole("button", {name: "Einstellungen", exact: true}).click();
  await settings.getByRole("heading", {name: "Einstellungen", exact: true}).waitFor();
  assert.equal(await settings.locator("details[open]").count(), 0);
  assert.equal(await settings.getByRole("button", {name: "Speichern", exact: true}).count(), 0);

  await channels.locator("summary").click();
  await channels.getByRole("listitem").filter({hasText: "Pushover"}).getByRole("button", {name: "Einstellungen"}).click();
  await detail.getByRole("heading", {name: "Pushover"}).waitFor();
  await detail.getByLabel("Benutzerschlüssel").waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  assert.equal(await channels.isVisible(), false);
  await detail.getByRole("button", {name: "Zurück"}).click();
  await channels.getByRole("listitem").filter({hasText: "Pushover"}).waitFor();

  const access = settings.locator("#settings-access");
  await access.locator("summary").click();
  await access.getByRole("button", {name: "Zugriff speichern"}).click();
  await detail.getByRole("heading", {name: "Zugriff"}).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  await page.keyboard.press("Escape");
  await access.getByRole("button", {name: "Zugriff speichern"}).waitFor();

  await data.locator("summary").click();
  const downloadPromise = page.waitForEvent("download");
  await settings.getByRole("link", {name: "ZIP exportieren"}).click();
  const downloaded = await downloadPromise;
  const file = join(directory, "export.zip");
  await downloaded.saveAs(file);
  await settings.getByLabel("ZIP importieren", {exact: true}).setInputFiles(file);
  await detail.getByRole("heading", {name: "Importvorschau"}).waitFor();
  await detail.getByText(new RegExp(`${count} identisch`)).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  await detail.getByRole("button", {name: "ZIP importieren", exact: true}).click();
  await settings.getByRole("link", {name: "ZIP exportieren"}).waitFor();

  await reminders.locator("summary").click();
  const originalSettings = (await (await page.request.get("/api/bootstrap")).json()).settings;
  const nextFirstDays = originalSettings.firstDays + 1;
  await reminders.getByLabel("Tage bis zur ersten Erinnerung").fill(String(nextFirstDays));
  await reminders.getByRole("button", {name: "Speichern", exact: true}).waitFor();
  await settings.getByLabel("Sprache", {exact: true}).selectOption("en");
  await settings.getByRole("heading", {name: "Settings", exact: true}).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "en");
  assert.equal(await reminders.getByLabel("Days until first reminder").inputValue(), String(nextFirstDays));
  assert.deepEqual((await (await page.request.get("/api/bootstrap")).json()).settings, {...originalSettings, language: "en"});
  await reminders.getByRole("button", {name: "Save", exact: true}).click();
  await reminders.getByRole("status").getByText("Saved").waitFor();
  assert.deepEqual((await (await page.request.get("/api/bootstrap")).json()).settings, {
    ...originalSettings, language: "en", firstDays: nextFirstDays,
  });
  await tokens.locator("summary").click();
  assert.equal(await reminders.getAttribute("open"), null);
  await tokens.getByLabel("Token name").fill("test script");
  await tokens.getByRole("button", {name: "Create token"}).click();
  const raw = await detail.getByRole("textbox", {name: "API tokens"}).inputValue();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  const headers = {Authorization: `Bearer ${raw}`};
  const response = await page.request.get("/api/parcels?q=ZIP%20test", {headers});
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).length, 1);
  assert.equal((await page.request.get("/api/channels", {headers})).status(), 401);
  await page.keyboard.press("Escape");
  await tokens.getByRole("button", {name: "Create token"}).waitFor();
  await tokens.getByRole("button", {name: "Revoke"}).click();
  await detail.getByRole("button", {name: "Revoke"}).click();
  await tokens.getByRole("button", {name: "Create token"}).waitFor();
  assert.equal((await page.request.get("/api/parcels", {headers})).status(), 401);
  await page.keyboard.press("Escape");
  await settings.waitFor({state: "hidden"});
  await page.waitForFunction(() => document.activeElement?.dataset.action === "nav-settings");
  assert.equal(await page.getByRole("searchbox").inputValue(), "ZIP test");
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
  const page = await browser.newPage({...devices["Pixel 7"], locale: "de-DE", colorScheme: "light", baseURL: url});
  page.setDefaultTimeout(7500);
  const bootstrap = await page.request.get("/api/bootstrap");
  if ((await bootstrap.json()).setup) {
    await page.request.post("/api/setup", {data: {mode: "open"}});
  }

  const appearance = page.getByLabel(/^(Farbschema|Color scheme)$/);
  const favicon = page.locator('link[rel="icon"]');
  const themeColor = page.locator('meta[name="theme-color"]');
  async function openSettings() {
    await page.getByRole("banner").getByRole("button", {name: /^(Einstellungen|Settings)$/}).click();
    await appearance.waitFor();
    assert.equal(await page.locator("#settings-dialog").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);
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

import {appearanceOptions, getAppearance, logoURL, setAppearance} from "./appearance";
import {words, type Word} from "./copy";
import {setupMerchantAutocomplete} from "./merchant-autocomplete";
import type {Attachment, Bootstrap, Channel, ImportResult, Parcel, Payment, Settings, Token} from "./types";

const root = document.querySelector<HTMLDivElement>("#app")!;
const dialog = document.querySelector<HTMLDialogElement>("#dialog")!;
const settingsDialog = document.querySelector<HTMLDialogElement>("#settings-dialog")!;
const settingsOverview = document.querySelector<HTMLDivElement>("#settings-overview")!;
const settingsDetail = document.querySelector<HTMLDivElement>("#settings-detail")!;
const toast = document.querySelector<HTMLDivElement>("#toast")!;
const lang = () => boot?.settings.language || (navigator.language.startsWith("de") ? "de" : "en");
const t = (key: Word) => words[key][lang() === "de" ? 1 : 0];
const escape = (value: string | number | undefined | null) =>
  String(value ?? "").replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[char]!));

let boot: Bootstrap;
let items: Parcel[] = [];
let channels: Record<string, Channel> = {};
let tokens: Token[] = [];
let page: "open" | "archive" = "open";
let onlyDue = false;
let query = "";
let dialogNoticeTimer: ReturnType<typeof setTimeout>;
let trigger: HTMLElement | null = null;
let disposeDialogContent: (() => void) | undefined;
let settingsTrigger: HTMLElement | null = null;
let settingsBack: (() => void) | null = null;
let updateAvailable = false;
let updateCheckPending = false;

const errors: Record<string, Word> = {
  network: "offline", conflict: "conflict", unauthorized: "unauthorized", login: "loginError",
  login_wait: "loginWait", amount: "invalidAmount", payment: "invalidAmount",
  file_type: "invalidFile", file_size: "invalidFile", archive: "invalidArchive", archive_size: "archiveSize",
  schedule: "invalidSchedule", date: "invalidSchedule", channel: "invalidChannel", currency_payments: "currencyPayments",
  balance: "knownBalance", password: "passwordHint",
};

async function api<T>(url: string, method = "GET", data?: object, revision?: string, signal?: AbortSignal): Promise<T> {
  const headers = new Headers();
  if (revision) headers.set("If-Match", `"${revision}"`);
  let body: BodyInit | undefined;
  if (data instanceof FormData || data instanceof Blob) body = data;
  else if (data !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(data);
  }
  let response: Response;
  try {
    response = await fetch(url, {method, headers, body, signal});
  } catch {
    throw new Error(t("offline"));
  }
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(t(errors[result.error] ?? "requestError"));
  }
  return response.status === 204 ? undefined as T : response.json();
}

function notice(message: string) {
  clearTimeout(dialogNoticeTimer);
  const activeSettings = settingsOverview.hidden ? settingsDetail : settingsOverview;
  const activeDialog = dialog.open ? dialog : settingsDialog.open ? activeSettings : null;
  const status = activeDialog?.querySelector<HTMLElement>("[data-dialog-status]");
  if (status) {
    toast.replaceChildren();
    status.textContent = message;
    dialogNoticeTimer = setTimeout(() => { status.textContent = ""; }, 3000);
    return;
  }

  const content = document.createElement("span");
  content.textContent = message;
  content.addEventListener("animationend", () => content.remove(), {once: true});
  toast.replaceChildren(content);
}

function showError(error: unknown, element = root.querySelector(".error") ?? toast) {
  const message = error instanceof Error ? error.message : t("requestError");
  if (element === toast) notice(message);
  else element.textContent = message;
}

function formSubmit(form: HTMLFormElement, action: (data: FormData) => Promise<void>) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector<HTMLButtonElement>('[type="submit"]');
    if (button?.disabled) return;
    if (button) button.disabled = true;
    const errorBox = form.querySelector(".error") ?? form.closest("dialog")?.querySelector(".error") ?? toast;
    if (errorBox !== toast) errorBox.textContent = "";
    try {
      await action(new FormData(form));
    } catch (error) {
      showError(error, errorBox);
    } finally {
      if (button) button.disabled = false;
    }
  });
}

function button(label: Word, action: string, style = "") {
  return `<button type="button" class="${style}" data-action="${action}">${t(label)}</button>`;
}

function submit(label: Word) {
  return `<button type="submit" class="primary">${t(label)}</button>`;
}

function input(label: Word, name: string, value: string | number = "", attributes = "") {
  return `<label class="field"><span>${t(label)}</span><input name="${name}" value="${escape(value)}" ${attributes}></label>`;
}

function target<T extends HTMLElement>(parent: ParentNode, selector: string) {
  return parent.querySelector<T>(selector)!;
}

function click(parent: ParentNode, action: string, run: () => void | Promise<void>) {
  parent.querySelector<HTMLElement>(`[data-action="${action}"]`)?.addEventListener("click", async () => {
    try { await run(); } catch (error) { showError(error, dialog.open ? dialog.querySelector(".error") ?? toast : toast); }
  });
}

function dialogHeading(id: string, title: string, withBack = false) {
  const heading = `<h2 id="${id}">${escape(title)}</h2>`;
  return `<div class="dialog-head">${withBack ? `<div class="dialog-heading-with-back">
    <button class="icon-close" type="button" data-action="settings-back" aria-label="${t("back")}">←</button>${heading}</div>` : heading}
    <button class="icon-close" type="button" data-action="dismiss" aria-label="${t("close")}" autofocus>×</button></div>`;
}

function dialogBody(content: string) {
  return `<div class="dialog-body">${content}<p class="dialog-status" data-dialog-status role="status"></p></div>`;
}

function cleanupDialogContent() {
  disposeDialogContent?.();
  disposeDialogContent = undefined;
}

function modal(title: string, content: string, wide = false) {
  cleanupDialogContent();
  if (!dialog.open) trigger = document.activeElement as HTMLElement | null;
  dialog.classList.toggle("wide", wide);
  dialog.innerHTML = dialogHeading("dialog-title", title) + dialogBody(content);
  click(dialog, "dismiss", () => dialog.close());
  if (!dialog.open) dialog.showModal();
  else target<HTMLElement>(dialog, ".icon-close").focus();
}

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  cleanupDialogContent();
  if (trigger?.isConnected) trigger.focus();
  dialog.innerHTML = "";
  trigger = null;
});

settingsDialog.addEventListener("cancel", event => {
  if (!settingsBack) return;
  event.preventDefault();
  settingsBack();
});

settingsDialog.addEventListener("close", () => {
  if (settingsDialog.open) return;
  settingsOverview.innerHTML = "";
  resetSettingsDetail();
  (settingsTrigger?.isConnected ? settingsTrigger : root.querySelector<HTMLElement>('[data-action="nav-settings"]'))?.focus();
  settingsTrigger = null;
});

function amountParts(value: number, currency: string) {
  const digits = boot.currencies[currency] ?? 2;
  return new Intl.NumberFormat(lang(), {
    style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).formatToParts(value / 10 ** digits);
}

function amount(value: number, currency: string) {
  return amountParts(value, currency).map(part => part.value).join("");
}

function numeric(value: number | null | undefined, currency: string) {
  if (value == null) return "";
  const digits = boot.currencies[currency] ?? 2;
  return (value / 10 ** digits).toFixed(digits).replace(".", lang() === "de" ? "," : ".");
}

function parseAmount(raw: string, currency: string) {
  const value = raw.trim().replace(",", ".");
  if (!value) return null;
  const digits = boot.currencies[currency] ?? 2;
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error(t("invalidAmount"));
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > digits) throw new Error(t("invalidAmount"));
  const parsed = Number(whole + fraction.padEnd(digits, "0"));
  if (!Number.isSafeInteger(parsed) || parsed > 999_999_999_999) throw new Error(t("invalidAmount"));
  return parsed;
}

function date(value: string) {
  const isDay = value.length === 10;
  return new Intl.DateTimeFormat(lang(), {
    dateStyle: "medium", timeZone: isDay ? "UTC" : boot.settings.zone,
  }).format(new Date(isDay ? value + "T12:00:00Z" : value));
}

function formText(data: FormData, key: string) {
  return String(data.get(key) ?? "").trim();
}

function bootLanguage() {
  document.documentElement.lang = lang();
}

function brandMark(classes = "brand-icon") {
  return `<img class="${classes}" src="${logoURL()}" width="40" height="40" alt="">`;
}

function brand() {
  return `<div class="brand">${brandMark()}<span>reclaim</span></div>`;
}

async function start() {
  boot = await api<Bootstrap>("/api/bootstrap");
  bootLanguage();
  if (!boot.authorized) {
    updateAvailable = false;
    renderAccess();
    return;
  }
  [items, channels] = await Promise.all([api<Parcel[]>("/api/parcels"), api<Record<string, Channel>>("/api/channels")]);
  render();
  void refreshUpdateNotice();
}

function updateSettingsIndicator() {
  const button = root.querySelector('[data-action="nav-settings"]');
  if (updateAvailable) button?.setAttribute("aria-describedby", "settings-update-description");
  else button?.removeAttribute("aria-describedby");
}

async function refreshUpdateNotice() {
  if (!boot?.authorized || document.hidden || updateCheckPending) return;
  updateCheckPending = true;
  try {
    const status = await api<{available: boolean}>("/api/update");
    if (!boot.authorized) return;
    updateAvailable = status.available === true;
    updateSettingsIndicator();
    const notice = settingsOverview.querySelector<HTMLElement>(".update-notice");
    if (notice) notice.hidden = !updateAvailable;
  } catch {
    // Keep the last known status when the server is temporarily unreachable.
  } finally {
    updateCheckPending = false;
  }
}

function renderAccess() {
  const setup = boot.setup;
  root.innerHTML = `<main class="welcome">${brand()}<section class="welcome-card">
    <h1>${t(setup ? "setup" : "login")}</h1>
    <form class="stack">
    ${setup ? `<fieldset class="choices"><legend>${t("access")}</legend>
      <label><input type="radio" name="mode" value="password" checked> ${t("protect")}</label>
      <label><input type="radio" name="mode" value="open"> ${t("openAccess")}</label></fieldset>
      <p class="muted" id="open-hint" hidden>${t("openHint")}</p>` : ""}
    ${input("password", "password", "", `type="password" required autocomplete="${setup ? "new-password" : "current-password"}" ${setup ? 'minlength="8"' : ""}`)}
    <p class="error" role="alert"></p>
    ${submit(setup ? "start" : "login")}
    </form></section></main>`;
  const form = target<HTMLFormElement>(root, "form");
  if (setup) {
    form.addEventListener("change", () => {
      const open = new FormData(form).get("mode") === "open";
      const field = target<HTMLInputElement>(form, '[name="password"]');
      field.disabled = open;
      field.required = !open;
      field.closest("label")!.hidden = open;
      target<HTMLElement>(form, "#open-hint").hidden = !open;
    });
  }
  formSubmit(form, async data => {
    const password = String(data.get("password") ?? "");
    await api(setup ? "/api/setup" : "/api/login", "POST", setup ? {mode: data.get("mode"), password} : {password});
    await start();
  });
}

const nav = ["open", "archive"] as const;

async function showSettings(section?: string) {
  const opener = document.activeElement as HTMLElement | null;
  tokens = await api<Token[]>("/api/tokens");
  if (settingsDialog.open || dialog.open) return;
  settingsTrigger = opener;
  renderSettings(section);
  settingsDialog.showModal();
  if (section) document.getElementById(section)?.querySelector("summary")?.focus();
}

function render() {
  const title = page === "open" ? t("returns") : t(page);
  root.innerHTML = `<div class="shell">
    <header class="site-header"><div class="header-content">${brand()}
      <nav aria-label="reclaim">${nav.map(key => `<button type="button" class="nav-link" data-action="nav-${key}" ${page === key ? 'aria-current="page"' : ""}>
        ${t(key === "open" ? "returns" : key)}
      </button>`).join("")}</nav>
      <div class="header-actions">
        <button type="button" class="primary create" data-action="new"><span aria-hidden="true">+</span> ${t("new")}</button>
        <button type="button" class="settings-button" data-action="nav-settings" aria-haspopup="dialog" aria-controls="settings-dialog" aria-label="${t("settings")}" title="${t("settings")}">
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round">
            <path d="M5 3v18M12 3v18M19 3v18" stroke-width="2.5"/>
            <path d="M5 7h.01M12 15h.01M19 11h.01" stroke-width="5"/>
          </svg>
          <span id="settings-update-description" hidden>${t("updateAvailable")}</span>
        </button>
      </div>
    </div></header>
    <main class="workspace">
      <header class="page-header"><h1>${title}</h1>
        <label class="search"><span class="search-icon" aria-hidden="true"></span>
          <input type="search" aria-label="${t("search")}" placeholder="${t("searchPlaceholder")}" value="${escape(query)}"></label>
      </header>
      <div id="view"></div>
    </main></div>`;
  for (const key of nav) {
    click(root, `nav-${key}`, () => {
      onlyDue = false;
      query = "";
      page = key;
      render();
    });
  }
  click(root, "nav-settings", () => showSettings());
  click(root, "new", () => showEditor());
  updateSettingsIndicator();
  renderListView(target<HTMLDivElement>(root, "#view"));
}

function refundTotals(parcels: Parcel[], highlightCurrency = false) {
  const totals = new Map<string, number>();
  for (const {outstanding, currency} of parcels) {
    if (outstanding !== null) totals.set(currency, (totals.get(currency) ?? 0) + outstanding);
  }
  return [...totals].sort(([first], [second]) => first.localeCompare(second)).map(([currency, value]) => {
    const parts = amountParts(value, currency);
    const formatted = parts.map(({type, value: part}) =>
      type === "currency" && highlightCurrency ? `<span class="receipt-currency">${escape(part)}</span>` : escape(part)).join("");
    return `<span>${formatted}</span>`;
  }).join("") || "—";
}

function refundReceipt(open: Parcel[]) {
  const overdue = open.filter(p => p.overdue);
  if (!overdue.length) onlyDue = false;
  const unknown = open.filter(p => p.outstanding === null).length;
  return `<section class="refund-receipt" aria-labelledby="outstanding-title">
    <header class="receipt-head"><h2 id="outstanding-title">${t("outstanding")}</h2><span class="receipt-icon" aria-hidden="true"></span></header>
    <strong class="receipt-total">${refundTotals(open, true)}</strong>
    <p class="receipt-count">${open.length} ${t(open.length === 1 ? "openParcelOne" : "openParcelMany")}
      ${unknown ? ` · ${unknown} ${t("unknownCount")}` : ""}</p>
    <button type="button" class="receipt-footer" data-action="due" aria-pressed="${onlyDue}" aria-label="${t("showDue")}" ${overdue.length ? "" : "disabled"}>
      <span>${t("dueSubtotal")}</span><strong>${overdue.length ? refundTotals(overdue) : "—"}</strong>
    </button>
  </section>`;
}

function renderListView(view: HTMLElement) {
  const isOpen = page === "open";
  const source = items.filter(p => isOpen ? p.state === "open" : p.state !== "open");
  const dashboard = isOpen && source.length > 0;
  view.innerHTML = dashboard ? `
    <div class="focus-area">${refundReceipt(source)}
      <section class="due-section" aria-labelledby="follow-up-title">
        <header class="section-title"><h2 id="follow-up-title">${t("followUp")}</h2><p data-due-count></p></header>
        <div data-due-parcels></div>
      </section>
    </div>
    <section class="waiting-section" aria-labelledby="waiting-title" hidden>
      <header class="section-title"><h2 id="waiting-title">${t("waiting")}</h2></header>
      <div id="parcels"></div>
    </section>
    ${!Object.keys(channels).length ?
      `<aside class="notice"><p>${t("channelHint")}</p>${button("settings", "notify-settings", "quiet")}</aside>` : ""}`
    : '<div id="parcels"></div>';

  const list = target<HTMLElement>(view, "#parcels");
  const search = target<HTMLInputElement>(root, ".search input");
  function paintList(container: HTMLElement, rows: Parcel[], kind: "due" | "quiet") {
    container.innerHTML = `<ul class="${kind === "due" ? "due-cards" : "quiet-cards"}">${rows.map(kind === "due" ? dueCard : quietCard).join("")}</ul>`;
    for (const p of rows) click(container, p.id, () => showParcel(p));
  }

  function updateList() {
    const term = query.trim().toLocaleLowerCase(lang());
    const rows = source.filter(p => [p.description, p.merchant, p.orderNumber, p.carrier, p.tracking]
      .join(" ").toLocaleLowerCase(lang()).includes(term));
    if (dashboard) {
      const due = rows.filter(p => p.overdue);
      const waiting = rows.filter(p => !p.overdue);
      const dueList = target<HTMLElement>(view, "[data-due-parcels]");
      target<HTMLElement>(view, "[data-due-count]").textContent = `${due.length} ${t(due.length === 1 ? "parcelOne" : "parcelMany")}`;
      if (due.length) paintList(dueList, due, "due");
      else dueList.innerHTML = `<p class="empty-due">${t(term && (onlyDue || !waiting.length) ? "noResults" : "noneDue")}</p>`;
      target<HTMLElement>(view, ".waiting-section").hidden = onlyDue || waiting.length === 0;
      if (waiting.length) paintList(list, waiting, "quiet");
      return;
    }
    if (rows.length) {
      paintList(list, rows, "quiet");
      return;
    }
    list.innerHTML = `<section class="empty">
      ${brandMark("brand-icon empty-icon")}
      <h2>${t(term ? "noResults" : isOpen ? "empty" : "emptyArchive")}</h2>
      ${!term && isOpen ? `<p>${t("emptyText")}</p>${button("first", "first", "secondary")}` : ""}</section>`;
    click(list, "first", () => showEditor());
  }

  search.addEventListener("input", () => {
    query = search.value;
    updateList();
  });
  click(view, "due", () => {
    onlyDue = !onlyDue;
    target<HTMLButtonElement>(view, '[data-action="due"]').setAttribute("aria-pressed", String(onlyDue));
    updateList();
  });
  click(view, "notify-settings", () => showSettings("channels"));
  updateList();
}

function status(p: Parcel): Word {
  if (p.state !== "open") return p.state;
  if (p.overdue) return "due";
  return p.payments.length ? "partial" : "awaiting";
}

function dueCaption(p: Parcel) {
  // The server returns the original due date in the configured time zone.
  const day = Date.parse(`${p.due.slice(0, 10)}T00:00:00Z`);
  const elapsed = (Date.parse(`${boot.today}T00:00:00Z`) - day) / 86_400_000;
  if (elapsed < 1) return t("dueToday");
  return t(elapsed === 1 ? "dueOneDay" : "dueManyDays").replace("{days}", String(elapsed));
}

function reminderCaption(p: Parcel) {
  if (p.paused) return t("paused");
  if (p.next) return t("reminderOnDate").replace("{date}", date(p.next));
  return "";
}

function dueCard(p: Parcel) {
  const reminder = p.paused || p.remindOn ? reminderCaption(p) : "";
  return `<li><button type="button" class="due-card" data-action="${p.id}">
    <span class="due-meta"><span>${dueCaption(p)}</span><span>${escape(p.carrier)}</span></span>
    <span class="due-body"><span class="due-title"><strong>${escape(p.description)}</strong><small>${escape(p.merchant || t("noMerchant"))}</small></span>
      <span class="due-amount"><strong>${p.outstanding === null ? "—" : escape(amount(p.outstanding, p.currency))}</strong>
        ${p.payments.length ? `<small>${escape(t("receivedAmount").replace("{amount}", amount(p.received, p.currency)))}</small>` : ""}
      </span>
    </span>
    <span class="due-footer"><span>${t("show")} <span class="card-arrow" aria-hidden="true">↗</span></span>${reminder ? `<small>${escape(reminder)}</small>` : ""}</span>
  </button></li>`;
}

function quietCard(p: Parcel) {
  const archived = p.state !== "open";
  const balance = archived ? (p.payments.length ? p.received : null) : p.outstanding;
  const caption = archived ? [t(status(p)), p.closedAt ? date(p.closedAt) : ""].filter(Boolean).join(" · ") : reminderCaption(p);
  return `<li><button type="button" class="quiet-card" data-action="${p.id}">
    <span class="quiet-top"><span>${escape(p.merchant || t("noMerchant"))}</span><span class="card-arrow" aria-hidden="true">↗</span></span>
    <strong>${escape(p.description)}</strong>
    <span class="quiet-footer"><span>${escape(caption)}</span><b>${balance === null ? "—" : escape(amount(balance, p.currency))}</b></span>
    ${!archived && p.payments.length ? `<small>${escape(t("receivedAmount").replace("{amount}", amount(p.received, p.currency)))}</small>` : ""}
  </button></li>`;
}

const carriers = ["DHL", "Hermes", "DPD", "GLS", "UPS"];
const accept = "image/*,application/pdf,.heic,.heif";
const receiptStatus = '<small class="receipt-scan-status" role="status"></small>';
const scannableReceipt = (type: string) => type === "image/jpeg" || type === "image/png";

function reusable() {
  const result = new Map<string, {file: Attachment; description: string}>();
  for (const p of items) {
    for (const file of p.attachments) result.set(file.id, {file, description: p.description});
  }
  return [...result.values()];
}

function attachmentPicker(scan = false) {
  const existing = reusable();
  return `<div class="upload">
    <div class="upload-actions">
    <label class="file-button"><input type="file" data-files accept="image/*" capture="environment"><span>${t("camera")}</span></label>
    <label class="file-button"><input type="file" data-files accept="${accept}" multiple><span>${t("file")}</span></label>
    </div><div class="selected-files"></div>
    ${scan ? receiptStatus : ""}
    ${existing.length ? `<div class="field"><label for="existing-receipt">${t("reuse")}</label><select name="existing" id="existing-receipt">
      <option value="">—</option>${existing.map(({file, description}) => `<option value="${file.id}">${escape(file.name)} · ${escape(description)}</option>`).join("")}
    </select></div>` : ""}
  </div>`;
}

function collectFiles(form: HTMLFormElement, onFilesChanged?: (files: File[]) => void) {
  let files: File[] = [];
  const selected = target<HTMLElement>(form, ".selected-files");
  function paint() {
    selected.innerHTML = files.map((file, index) => `<div class="selected-file"><span>${escape(file.name)}</span><button type="button" data-index="${index}" aria-label="${t("remove")}">×</button></div>`).join("");
    selected.querySelectorAll<HTMLButtonElement>("button").forEach(element => element.onclick = () => {
      files = files.filter((_, index) => index !== Number(element.dataset.index));
      paint();
    });
    onFilesChanged?.(files);
  }
  form.querySelectorAll<HTMLInputElement>("[data-files]").forEach(element => {
    element.addEventListener("change", () => {
      files.push(...Array.from(element.files ?? []));
      element.value = "";
      paint();
    });
  });
  return (uploads: FormData, data: FormData) => {
    for (const file of files) uploads.append("files", file);
    const existing = data.get("existing");
    if (typeof existing === "string" && existing) uploads.append("attachment", existing);
  };
}

function receiptAutofill(form: HTMLFormElement, carrier: HTMLSelectElement) {
  const tracking = target<HTMLInputElement>(form, '[name="tracking"]');
  const more = target<HTMLDetailsElement>(form, "details.more");
  const status = target<HTMLElement>(form, ".receipt-scan-status");
  let photo: File | undefined;
  let scan: AbortController | undefined;
  let automaticCarrier = false;
  let automaticTracking = false;
  let editedCarrier = false;
  let editedTracking = false;
  carrier.addEventListener("change", () => { editedCarrier = true; automaticCarrier = false; });
  tracking.addEventListener("input", () => { editedTracking = true; automaticTracking = false; });

  function abort() {
    if (!scan) return;
    scan.abort();
    scan = undefined;
    status.textContent = "";
  }

  async function readReceipt(url?: string, file?: File, emptyStatus?: Word) {
    abort();
    if (automaticCarrier) carrier.value = "";
    if (automaticTracking) tracking.value = "";
    automaticCarrier = automaticTracking = false;
    status.textContent = emptyStatus ? t(emptyStatus) : "";
    if (!url) return;

    editedCarrier = editedTracking = false;
    const request = new AbortController();
    scan = request;
    const {signal} = request;
    const active = () => !signal.aborted && form.isConnected && dialog.open;
    status.textContent = t("receiptScanning");
    try {
      const read = await api<{carrier: string; tracking: string}>(url, "POST", file, undefined, signal);
      if (!active()) return;
      if ((carrier.value && read.carrier && carrier.value !== read.carrier)
        || (tracking.value && read.tracking && tracking.value !== read.tracking)) {
        status.textContent = t("receiptScanReview");
        more.open = true;
        return;
      }
      if (!carrier.value && !editedCarrier && carriers.includes(read.carrier)) {
        carrier.value = read.carrier;
        automaticCarrier = true;
      }
      if (!tracking.value && !editedTracking && read.tracking) {
        tracking.value = read.tracking;
        automaticTracking = true;
      }
      if (automaticCarrier || automaticTracking) {
        more.open = true;
        status.textContent = t("receiptScanFilled");
      } else {
        status.textContent = t(read.carrier || read.tracking ? "receiptScanReview" : "receiptScanEmpty");
      }
    } catch {
      if (active()) status.textContent = t("receiptScanFailed");
    } finally {
      if (scan === request) scan = undefined;
    }
  }

  return {
    abort,
    uploaded(files: File[]) {
      const photos = files.filter(file => scannableReceipt(file.type) || (!file.type && /\.(jpe?g|png)$/i.test(file.name)));
      const next = photos.length === 1 ? photos[0] : undefined;
      if (next && next === photo) return;
      photo = next;
      return readReceipt(next ? "/api/receipts/scan" : undefined, next, photos.length > 1 ? "receiptScanOnePhoto" : undefined);
    },
    saved(id: string) {
      return readReceipt(`/api/attachments/${id}/scan`);
    },
  };
}

function showEditor(p?: Parcel) {
  const curr = p?.currency ?? "EUR";
  const firstDays = p?.firstDays ?? "";
  const known = carriers.includes(p?.carrier ?? "") ? p?.carrier : "";
  const custom = Boolean(p?.carrier && !known);
  const receipts = p && (!p.tracking || !p.carrier) ? p.attachments.filter(file => scannableReceipt(file.type)) : [];
  modal(t(p ? "edit" : "new"), `<form class="stack">
    ${p ? "" : attachmentPicker(true)}
    ${input("description", "description", p?.description, `required maxlength="200" placeholder="${t("example")}"`)}
    <div class="fields-two"><div class="field">
      <label for="parcel-merchant">${t("merchant")}</label>
      <input id="parcel-merchant" name="merchant" value="${escape(p?.merchant)}" maxlength="200" autocomplete="off"
        role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="merchant-suggestions">
      <ul id="merchant-suggestions" class="merchant-suggestions" role="listbox" aria-label="${t("merchantSuggestions")}" tabindex="-1" hidden></ul>
    </div>
      ${input("expected", "amount", numeric(p?.expected, curr), 'inputmode="decimal"')}</div>
    <details class="more" ${p ? "open" : ""}><summary>${t("optional")}</summary><div class="stack">
      <div class="fields-two">
        ${input("date", "shipped", p?.shipped || boot.today, 'type="date" required')}
        <div class="field"><label for="parcel-currency">${t("currency")}</label><select name="currency" id="parcel-currency">${Object.keys(boot.currencies).sort().map(code =>
          `<option ${code === curr ? "selected" : ""}>${code}</option>`).join("")}</select></div>
      </div>
      <div class="fields-two">${input("order", "orderNumber", p?.orderNumber, 'maxlength="200"')}
      ${input("firstDays", "firstDays", firstDays, `type="number" min="0" max="3650" placeholder="${t("defaultDays")}"`)}</div>
      <div class="fields-two"><div class="field"><label for="parcel-carrier">${t("carrier")}</label><select name="carrier" id="parcel-carrier">
        <option value="">—</option>${carriers.map(c => `<option ${known === c ? "selected" : ""}>${c}</option>`).join("")}
        <option value="other" ${custom ? "selected" : ""}>${t("other")}</option>
      </select></div>${input("tracking", "tracking", p?.tracking, 'maxlength="200"')}</div>
      <div data-custom ${custom ? "" : "hidden"}>${input("other", "custom", custom ? p?.carrier : "", 'maxlength="200"')}</div>
      ${receipts.length ? `<div class="button-row">${receipts.map(file =>
        `<button type="button" class="quiet small" data-action="scan-${file.id}">${t("receiptScan")}${receipts.length > 1 ? ` · ${escape(file.name)}` : ""}</button>`
      ).join("")}</div>${receiptStatus}` : ""}
      ${input("trackingURL", "trackingURL", p?.trackingURL, 'type="url" maxlength="2048"')}
      <label class="field"><span>${t("notes")}</span><textarea name="notes" rows="3" maxlength="4000">${escape(p?.notes)}</textarea></label>
    </div></details>
    <p class="error" role="alert"></p><footer class="dialog-actions">${button("cancel", "cancel", "quiet")}${submit("save")}</footer>
  </form>`);
  click(dialog, "cancel", () => p ? showParcel(p) : dialog.close());
  const form = target<HTMLFormElement>(dialog, "form");
  const merchant = target<HTMLInputElement>(form, "#parcel-merchant");
  const originalMerchant = merchant.value;
  const disposeMerchant = setupMerchantAutocomplete(merchant, target<HTMLUListElement>(form, "#merchant-suggestions"), items, lang());
  const carrier = target<HTMLSelectElement>(form, '[name="carrier"]');
  const scan = !p || receipts.length ? receiptAutofill(form, carrier) : undefined;
  disposeDialogContent = () => {
    disposeMerchant();
    scan?.abort();
  };
  const append = p ? undefined : collectFiles(form, scan?.uploaded);
  for (const file of receipts) click(form, `scan-${file.id}`, () => scan?.saved(file.id));
  carrier.onchange = () => { target<HTMLElement>(form, "[data-custom]").hidden = carrier.value !== "other"; };
  form.addEventListener("invalid", event => {
    const more = (event.target as HTMLElement).closest("details");
    if (more) more.open = true;
  }, true);
  formSubmit(form, async data => {
    scan?.abort();
    const currency = formText(data, "currency");
    const first = formText(data, "firstDays");
    const details = {
      description: formText(data, "description"),
      merchant: p && merchant.value === originalMerchant ? p.merchant : formText(data, "merchant"),
      expected: parseAmount(formText(data, "amount"), currency), currency,
      orderNumber: formText(data, "orderNumber"), carrier: carrier.value === "other" ? formText(data, "custom") : carrier.value,
      tracking: formText(data, "tracking"), trackingURL: formText(data, "trackingURL"), notes: formText(data, "notes"),
      shipped: formText(data, "shipped"), firstDays: first ? Number(first) : null,
    };
    if (p) {
      const value = await api<Parcel>(parcelURL(p), "PUT", details, p.revision);
      await refresh();
      showParcel(value);
    } else {
      const uploads = new FormData();
      uploads.set("parcel", JSON.stringify(details));
      append?.(uploads, data);
      await api("/api/parcels", "POST", uploads);
      dialog.close();
      page = "open";
      query = "";
      onlyDue = false;
      await refresh();
    }
    notice(t("saved"));
  });
}

function parcelURL(p: Parcel) { return `/api/parcels/${p.id}`; }

async function refresh() {
  [boot, items] = await Promise.all([api<Bootstrap>("/api/bootstrap"), api<Parcel[]>("/api/parcels")]);
  bootLanguage();
  render();
}

async function changeParcel(p: Parcel, path: string, method: string, data?: object) {
  const updated = await api<Parcel>(parcelURL(p) + path, method, data, p.revision);
  await refresh();
  showParcel(updated);
  notice(t("saved"));
}

function attachmentRows(p: Parcel) {
  return p.attachments.length ? `<ul class="detail-list">${p.attachments.map(file => `<li>
    <a target="_blank" rel="noopener" href="/api/attachments/${file.id}">${escape(file.name)}</a>
    ${button("remove", `remove-${file.id}`, "quiet small")}</li>`).join("")}</ul>` :
    `<p class="muted">${t("noAttachments")}</p>`;
}

function showParcel(p: Parcel) {
  const isOpen = p.state === "open";
  const balance = isOpen ? p.outstanding : p.payments.length ? p.received : null;
  modal(p.description, `<div class="stack">
    <div class="detail-summary"><div><span class="status status-${status(p)}">${t(status(p))}</span>
      <p>${escape(p.merchant || t("noMerchant"))}</p></div>
      <div class="detail-amount"><strong>${balance === null ? "—" : escape(amount(balance, p.currency))}</strong><small>${t(isOpen ? "outstanding" : p.unspecifiedFinal ? "recorded" : "received")}</small></div>
    </div>
    <dl class="facts">
      <div><dt>${t("date")}</dt><dd>${date(p.shipped)}</dd></div>
      <div><dt>${t("expected")}</dt><dd>${p.expected === null ? t("unknown") : escape(amount(p.expected, p.currency))}</dd></div>
      ${isOpen ? `<div><dt>${t("originalDue")}</dt><dd>${date(p.due)}</dd></div>
        <div><dt>${t("remind")}</dt><dd>${p.paused ? t("paused") : p.next ? date(p.next) : "—"}</dd></div>` :
        p.closedAt ? `<div><dt>${t("completed")}</dt><dd>${date(p.closedAt)}</dd></div>` : ""}
      ${p.orderNumber ? `<div><dt>${t("order")}</dt><dd>${escape(p.orderNumber)}</dd></div>` : ""}
      ${p.carrier || p.tracking ? `<div><dt>${t("tracking")}</dt><dd>${escape([p.carrier, p.tracking].filter(Boolean).join(" · "))}</dd></div>` : ""}
    </dl>
    ${p.trackLink ? `<a class="secondary link-button" href="${escape(p.trackLink)}" target="_blank" rel="noopener noreferrer">${t("track")} ↗</a>` : ""}
    ${p.notes ? `<p class="preline">${escape(p.notes)}</p>` : ""}
    ${p.unspecifiedFinal ? `<p class="muted">${t("unknownFinal")}</p>` : ""}
    ${p.closeNote ? `<p class="preline">${escape(p.closeNote)}</p>` : ""}
    <div class="button-row${isOpen ? " refund-actions" : ""}">${isOpen ? button("markRefunded", "refund", "primary") + button("closeReturn", "waive", "secondary") :
      button("reopen", "reopen", "secondary")}
    </div>
    <section class="detail-section">
      <header><h3>${t("payments")}</h3>${isOpen ? button("payment", "pay", "quiet small") : ""}</header>
      ${p.payments.length ? `<ul class="detail-list">${[...p.payments].sort((a, b) => b.date.localeCompare(a.date)).map(payment => `<li>
        <span><strong>${escape(amount(payment.amount, p.currency))}</strong> · ${date(payment.date)}</span>
        ${button("editPayment", `pay-${payment.id}`, "quiet small")}</li>`).join("")}</ul>` : `<p class="muted">${t("noPayments")}</p>`}
    </section>
    <section class="detail-section"><header><h3>${t("attachments")}</h3>${button("attach", "attach", "quiet small")}</header>${attachmentRows(p)}</section>
    <div class="button-row">
      ${button("edit", "edit", "secondary")}${isOpen ? button("reminders", "reminders", "secondary") : ""}
      ${button("deleteReturn", "delete", "danger quiet")}
    </div><p class="error" role="alert"></p>
  </div>`);
  click(dialog, "edit", () => showEditor(p));
  click(dialog, "refund", () => showClose(p, "refunded"));
  click(dialog, "waive", () => showClose(p, "waived"));
  click(dialog, "reopen", () => changeParcel(p, "/state", "POST", {state: "open"}));
  click(dialog, "pay", () => showPayment(p));
  click(dialog, "attach", () => showAttach(p));
  click(dialog, "reminders", () => showReminder(p));
  click(dialog, "delete", () => confirmAction("deleteReturn", "deleteText", async () => {
    await api(parcelURL(p), "DELETE", undefined, p.revision);
    dialog.close();
    await refresh();
    notice(t("deleted"));
  }, () => showParcel(p)));
  for (const payment of p.payments) click(dialog, `pay-${payment.id}`, () => showPayment(p, payment));
  for (const file of p.attachments) click(dialog, `remove-${file.id}`, () => confirmAction(
    "deleteReceipt", "deleteReceiptText", () => changeParcel(p, `/attachments/${file.id}`, "DELETE"), () => showParcel(p),
  ));
}

function confirmAction(label: Word, message: Word, action: () => Promise<void>, back: () => void, view: HTMLElement = dialog) {
  const content = `<form class="stack"><p>${t(message)}</p><p class="error" role="alert"></p>
    <footer class="dialog-actions">${button("cancel", "back", "quiet")}<button class="danger-fill" type="submit">${t(label)}</button></footer></form>`;
  if (view === settingsDetail) showSettingsDetail(t(label), content, back);
  else modal(t(label), content);
  click(view, "back", back);
  formSubmit(target<HTMLFormElement>(view, "form"), action);
}

function showAttach(p: Parcel) {
  modal(t("attach"), `<form class="stack">${attachmentPicker()}<p class="error" role="alert"></p>
    <footer class="dialog-actions">${button("back", "back", "quiet")}${submit("save")}</footer></form>`);
  click(dialog, "back", () => showParcel(p));
  const form = target<HTMLFormElement>(dialog, "form");
  const collect = collectFiles(form);
  formSubmit(form, async data => {
    const uploads = new FormData();
    collect(uploads, data);
    if (!Array.from(uploads.keys()).length) throw new Error(t("invalidFile"));
    await changeParcel(p, "/attachments", "POST", uploads);
  });
}

function showPayment(p: Parcel, entry?: Payment) {
  modal(t(entry ? "editPayment" : "payment"), `<form class="stack">
    ${input("amount", "amount", numeric(entry?.amount, p.currency), 'inputmode="decimal" required')}
    ${input("paymentDate", "date", entry?.date ?? boot.today, 'type="date" required')}
    <p class="error" role="alert"></p><footer class="dialog-actions">
    ${entry ? button("deletePayment", "delete", "danger quiet") : ""}${button("back", "back", "quiet")}${submit("save")}</footer></form>`);
  click(dialog, "back", () => showParcel(p));
  if (entry) click(dialog, "delete", () => confirmAction("deletePayment", "deletePaymentText",
    () => changeParcel(p, `/payments/${entry.id}`, "DELETE"), () => showPayment(p, entry)));
  formSubmit(target<HTMLFormElement>(dialog, "form"), async data => {
    const value = parseAmount(formText(data, "amount"), p.currency);
    if (!value) throw new Error(t("invalidAmount"));
    const updated = await api<Parcel>(parcelURL(p) + (entry ? `/payments/${entry.id}` : "/payments"),
      entry ? "PUT" : "POST", {amount: value, date: formText(data, "date")}, p.revision);
    await refresh();
    if (updated.state === "open" && updated.outstanding === 0) showClose(updated, "refunded");
    else showParcel(updated);
    notice(t("saved"));
  });
}

function showClose(p: Parcel, state: "refunded" | "waived") {
  const waived = state === "waived";
  const balance = p.outstanding;
  const label = waived ? "closeWithout" : "markRefunded";
  modal(t(waived ? "closeWithout" : "confirmRefundTitle"), `<form class="stack">
    ${waived ? input("closeNote", "note", "", 'maxlength="4000"') :
      balance === null ? input("recordFinal", "amount", "", 'inputmode="decimal"') : ""}
    <p class="error" role="alert"></p><footer class="dialog-actions">${button("back", "back", "quiet")}
    ${!waived && balance ? `<button class="primary" type="submit">${escape(amount(balance, p.currency))} ${t("bookBalance")}</button>` : submit(label)}</footer></form>`);
  click(dialog, "back", () => showParcel(p));
  formSubmit(target<HTMLFormElement>(dialog, "form"), async data => {
    await api(parcelURL(p) + "/state", "POST", {
      state, note: formText(data, "note"), amount: parseAmount(formText(data, "amount"), p.currency),
      bookBalance: !waived && balance !== null,
    }, p.revision);
    page = "open";
    query = "";
    onlyDue = false;
    await refresh();
    dialog.close();
    target<HTMLElement>(root, '[data-action="nav-open"]').focus();
    notice(t("returnCompleted"));
  });
}

function showReminder(p: Parcel) {
  modal(t("reminders"), `<form class="stack">
    ${input("remindOn", "date", p.remindOn ?? "", `type="date" min="${boot.today}" required`)}
    <p class="error" role="alert"></p><footer class="dialog-actions">${button("back", "back", "quiet")}${submit("save")}</footer>
    <div class="button-row">${button("pause", "pause", "secondary")}${button("resume", "resume", "secondary")}</div>
  </form>`);
  click(dialog, "back", () => showParcel(p));
  click(dialog, "pause", () => changeParcel(p, "/reminder", "PUT", {paused: true, day: ""}));
  click(dialog, "resume", () => changeParcel(p, "/reminder", "PUT", {paused: false, day: ""}));
  formSubmit(target<HTMLFormElement>(dialog, "form"), data =>
    changeParcel(p, "/reminder", "PUT", {paused: false, day: formText(data, "date")}));
}

const channelKinds = ["ntfy", "pushover", "webhook"];
const channelNames: Record<string, string> = {ntfy: "ntfy", pushover: "Pushover", webhook: "Webhook"};

function channelError(code: string) {
  if (code === "network") return t("offline");
  if (code === "channel") return t("invalidChannel");
  return /^HTTP \d{3}$/.test(code) ? code : t("requestError");
}

function settingsSection(id: string, title: Word, body: string, expanded?: string) {
  return `<details name="settings-group" class="settings-section" id="${id}" ${id === expanded ? "open" : ""}>
    <summary>${t(title)}</summary><div class="settings-section-body">${body}</div>
  </details>`;
}

function showSettingsDetail(title: string, content: string, back = returnToSettings, wide = false) {
  settingsBack = back;
  settingsOverview.hidden = true;
  settingsDetail.hidden = false;
  settingsDialog.setAttribute("aria-labelledby", "settings-detail-title");
  settingsDialog.classList.toggle("wide", wide);
  settingsDetail.innerHTML = dialogHeading("settings-detail-title", title, true) + dialogBody(content);
  click(settingsDetail, "settings-back", back);
  click(settingsDetail, "dismiss", () => settingsDialog.close());
  settingsDialog.scrollTop = 0;
  target<HTMLButtonElement>(settingsDetail, '[data-action="settings-back"]').focus({preventScroll: true});
}

function resetSettingsDetail() {
  settingsBack = null;
  settingsDetail.hidden = true;
  settingsDetail.innerHTML = "";
  settingsOverview.hidden = false;
  settingsDialog.classList.remove("wide");
  settingsDialog.setAttribute("aria-labelledby", "settings-title");
}

function returnToSettings() {
  resetSettingsDetail();
  renderSettings();
  const control = settingsOverview.querySelector<HTMLElement>("details[open] summary") ??
    target<HTMLButtonElement>(settingsOverview, '[data-action="dismiss"]');
  control.focus();
}

function renderSettings(expanded = settingsOverview.querySelector<HTMLDetailsElement>(".settings-section[open]")?.id) {
  const config = boot.settings;
  const view = settingsOverview;
  const previousForm = view.querySelector<HTMLFormElement>("#reminder-form");
  const reminderDraft = previousForm && new FormData(previousForm);
  view.innerHTML = `${dialogHeading("settings-title", t("settings"))}
      <div role="status"><div class="update-notice" ${updateAvailable ? "" : "hidden"}>
        <strong>${t("updateAvailable")}</strong>
        <a href="https://github.com/Ranitzky/reclaim#update-reclaim" target="_blank" rel="noopener noreferrer">${t("updateInstructions")}</a>
      </div></div>
      <div class="settings-general fields-two">
        <div class="field"><label for="locale">${t("language")}</label><select id="locale" aria-describedby="language-error">
          <option value="">${t("browser")}</option><option value="de" ${config.language === "de" ? "selected" : ""}>Deutsch</option>
          <option value="en" ${config.language === "en" ? "selected" : ""}>English</option></select>
          <p id="language-error" class="error" role="alert"></p></div>
        <div class="field"><label for="appearance">${t("colorScheme")}</label>
          <select id="appearance">${appearanceOptions.map(option =>
            `<option value="${option}" ${getAppearance() === option ? "selected" : ""}>${t(option)}</option>`).join("")}</select></div>
      </div>
      ${settingsSection("reminder-settings", "reminders", `
      <form id="reminder-form" class="stack"><div class="fields-two">
        ${input("firstDays", "firstDays", config.firstDays, 'type="number" min="0" max="3650" required')}
        ${input("repeatDays", "repeatDays", config.repeatDays, 'type="number" min="1" max="3650" required')}
        ${input("time", "hour", config.hour, 'type="time" required')}
        ${input("timezone", "zone", config.zone, 'required maxlength="100" placeholder="Europe/Berlin"')}
      </div><p class="error" role="alert"></p><footer class="dialog-actions">${submit("save")}</footer>
      <p class="dialog-status" data-reminder-status role="status"></p></form>`, expanded)}
    ${settingsSection("channels", "channels", `<ul class="detail-list channel-list">${channelKinds.map(kind => {
      const current = channels[kind];
      return `<li><div><strong>${channelNames[kind]}</strong><small>${t(current ? "configured" : "unconfigured")}</small>
        ${current?.error ? `<small class="error">${t("channelError")} · ${escape(channelError(current.error))}</small>` : ""}</div>
        ${button("settings", `ch-${kind}`, "quiet small")}</li>`;
    }).join("")}</ul>`, expanded)}
    ${settingsSection("settings-data", "data", `<p class="muted">${t("dataNote")}</p><div class="button-row">
      <a class="secondary link-button" href="/api/export.zip">${t("exportZIP")}</a>
      <a class="secondary link-button" href="/api/export.csv">${t("exportCSV")}</a>
      <label class="file-button"><input type="file" id="import-file" accept=".zip,application/zip"><span>${t("importZIP")}</span></label>
      </div>`, expanded)}
    ${settingsSection("settings-access", "access", `<p class="muted">${t(boot.mode === "password" ? "protect" : "openAccess")}</p><div>${button("saveAccess", "access", "secondary")}</div>`, expanded)}
    ${settingsSection("settings-tokens", "tokens", `<form id="tokens" class="stack">${input("tokenLabel", "label", "", 'required maxlength="100"')}
      <p class="error" role="alert"></p><div>${submit("issue")}</div></form>
      <ul class="detail-list">${tokens.map(token => `<li><span>${escape(token.label)}</span>${button("revoke", `revoke-${token.id}`, "danger quiet small")}</li>`).join("")}</ul>`, expanded)}
    <p class="dialog-status settings-status" data-dialog-status role="status"></p>
    ${boot.mode === "password" ? `<footer class="settings-footer">${button("logout", "logout", "danger quiet")}</footer>` : ""}`;
  click(view, "dismiss", () => settingsDialog.close());
  click(view, "logout", async () => {
    await api("/api/logout", "POST");
    settingsDialog.close();
    page = "open";
    await start();
  });
  const appearance = target<HTMLSelectElement>(view, "#appearance");
  appearance.addEventListener("change", () => setAppearance(appearance.value));
  const locale = target<HTMLSelectElement>(view, "#locale");
  const languageError = target<HTMLElement>(view, "#language-error");
  locale.addEventListener("change", async () => {
    if (locale.disabled) return;
    languageError.textContent = "";
    locale.disabled = true;
    try {
      const saved = await api<Settings>("/api/settings", "PATCH", {language: locale.value});
      boot.settings.language = saved.language;
      bootLanguage();
      render();
      if (settingsDialog.open && !view.hidden) {
        renderSettings();
        target<HTMLSelectElement>(view, "#locale").focus({preventScroll: true});
      }
    } catch (error) {
      locale.value = boot.settings.language;
      showError(error, languageError);
      if (settingsDialog.open && !view.hidden && locale.isConnected) {
        locale.disabled = false;
        locale.focus({preventScroll: true});
      }
    } finally {
      locale.disabled = false;
    }
  });
  const reminders = target<HTMLFormElement>(view, "#reminder-form");
  for (const [name, value] of reminderDraft ?? []) {
    const field = reminders.elements.namedItem(name);
    if (field instanceof HTMLInputElement) field.value = String(value);
  }
  formSubmit(reminders, async data => {
    const status = target<HTMLElement>(reminders, "[data-reminder-status]");
    status.textContent = "";
    await api("/api/settings", "PATCH", {
      firstDays: Number(data.get("firstDays")),
      repeatDays: Number(data.get("repeatDays")), hour: formText(data, "hour"), zone: formText(data, "zone"),
    });
    await refresh();
    status.textContent = t("saved");
  });
  const tokenForm = target<HTMLFormElement>(view, "#tokens");
  formSubmit(tokenForm, async data => {
    const result = await api<Token & {token: string}>("/api/tokens", "POST", {label: formText(data, "label")});
    tokens = [...tokens, {id: result.id, label: result.label}].sort((a, b) => a.label.localeCompare(b.label, lang()));
    if (settingsDialog.open && !view.hidden && tokenForm.isConnected) {
      tokenForm.reset();
      showToken(result.token);
    }
  });
  for (const token of tokens) click(view, `revoke-${token.id}`, () => confirmAction("revoke", "revokeText", async () => {
    const form = target<HTMLFormElement>(settingsDetail, "form");
    await api(`/api/tokens/${token.id}`, "DELETE");
    tokens = tokens.filter(value => value.id !== token.id);
    if (settingsDialog.open && form.isConnected) {
      returnToSettings();
      notice(t("deleted"));
    }
  }, returnToSettings, settingsDetail));
  for (const kind of channelKinds) click(view, `ch-${kind}`, () => showChannel(kind));
  click(view, "access", showAccessSettings);
  const importFile = target<HTMLInputElement>(view, "#import-file");
  importFile.onchange = async () => {
    const file = importFile.files?.[0];
    importFile.value = "";
    if (!file) return;
    try {
      const metadata = await api<ImportResult>("/api/import?preview=1", "POST", file);
      if (settingsDialog.open && !view.hidden && importFile.isConnected) showImport(file, metadata);
    } catch (error) {
      showError(error, toast);
    }
  };
}

function showAccessSettings() {
  const protectedMode = boot.mode === "password";
  showSettingsDetail(t("access"), `<form class="stack">
    <fieldset class="choices"><legend>${t("access")}</legend>
      <label><input type="radio" name="mode" value="password" ${protectedMode ? "checked" : ""}> ${t("protect")}</label>
      <label><input type="radio" name="mode" value="open" ${!protectedMode ? "checked" : ""}> ${t("openAccess")}</label>
    </fieldset>
    ${protectedMode ? input("currentPassword", "current", "", 'required type="password" autocomplete="current-password"') : ""}
    ${input("newPassword", "password", "", 'type="password" minlength="8" autocomplete="new-password"')}
    <p class="muted" id="open-hint">${t("openHint")}</p>
    <p class="error" role="alert"></p><footer class="dialog-actions">${button("cancel", "cancel", "quiet")}${submit("saveAccess")}</footer>
  </form>`);
  click(settingsDetail, "cancel", returnToSettings);
  const form = target<HTMLFormElement>(settingsDetail, "form");
  const password = target<HTMLInputElement>(form, '[name="password"]');
  function mode() {
    const open = new FormData(form).get("mode") === "open";
    password.required = !open;
    password.disabled = open;
    password.closest("label")!.hidden = open;
    target<HTMLElement>(form, "#open-hint").hidden = !open;
  }
  form.addEventListener("change", mode);
  mode();
  formSubmit(form, async data => {
    await api("/api/access", "PUT", {mode: data.get("mode"), password: data.get("password") ?? "", current: data.get("current") ?? ""});
    await refresh();
    if (settingsDialog.open && form.isConnected) {
      returnToSettings();
      notice(t("saved"));
    }
  });
}

function showChannel(kind: string) {
  const current = channels[kind];
  const push = kind === "pushover";
  const extra = current ? `placeholder="${t("keepSecret")}"` : "required";
  showSettingsDetail(channelNames[kind], `<form class="stack">
    ${push ? input("userKey", "user", "", `type="password" autocomplete="off" ${extra}`) :
      input(kind === "ntfy" ? "topicURL" : "webhookURL", "endpoint", "", `type="url" autocomplete="off" ${extra}`)}
    ${input(push ? "applicationToken" : "accessToken", "token", "", `type="password" autocomplete="off" ${push ? extra : current ? `placeholder="${t("keepSecret")}"` : ""}`)}
    ${current && !push ? `<label class="check"><input type="checkbox" name="clearToken"> ${t("clearToken")}</label>` : ""}
    <label class="check"><input type="checkbox" name="details" ${current?.details ? "checked" : ""}> ${t("includeDetails")}</label>
    <p class="error" role="alert">${current?.error ? escape(channelError(current.error)) : ""}</p>
    <footer class="dialog-actions">${button("cancel", "cancel", "quiet")}${submit("save")}</footer>
    ${current ? `<div class="button-row">${button("sendTest", "test", "secondary")}${button("disconnect", "remove", "danger quiet")}</div>` : ""}
  </form>`);
  click(settingsDetail, "cancel", returnToSettings);
  const path = `/api/channels/${kind}`;
  const form = target<HTMLFormElement>(settingsDetail, "form");
  click(settingsDetail, "test", async () => {
    const result = await api<Channel>(path + "/test", "POST");
    channels[kind] = result;
    if (!settingsDialog.open || !form.isConnected) return;
    target<HTMLElement>(form, ".error").textContent = result.error ? channelError(result.error) : "";
    if (!result.error) notice(t("testSent"));
  });
  click(settingsDetail, "remove", () => confirmAction("disconnect", "disconnectText", async () => {
    const confirmation = target<HTMLFormElement>(settingsDetail, "form");
    await api(path, "DELETE");
    delete channels[kind];
    render();
    if (settingsDialog.open && confirmation.isConnected) {
      returnToSettings();
      notice(t("deleted"));
    }
  }, () => showChannel(kind), settingsDetail));
  formSubmit(form, async data => {
    channels[kind] = await api<Channel>(path, "PUT", {endpoint: formText(data, "endpoint"), user: formText(data, "user"), token: formText(data, "token"),
      details: data.has("details"), clearToken: data.has("clearToken")});
    render();
    if (settingsDialog.open && form.isConnected) {
      showChannel(kind);
      notice(t("saved"));
    }
  });
}

function showToken(value: string) {
  showSettingsDetail(t("tokens"), `<div class="stack"><p>${t("tokenOnce")}</p>
    <input class="token" readonly aria-label="${t("tokens")}" value="${escape(value)}"><p class="error" role="alert"></p>
    <div class="dialog-actions">${button("done", "done", "quiet")}${button("copy", "copy", "primary")}</div></div>`);
  click(settingsDetail, "done", returnToSettings);
  click(settingsDetail, "copy", async () => {
    const token = target<HTMLInputElement>(settingsDetail, ".token");
    token.select();
    if (navigator.clipboard) await navigator.clipboard.writeText(value);
    else if (!document.execCommand("copy")) return;
    notice(t("copied"));
  });
}

function importDetails(p: Parcel) {
  const fields: [Word, string | undefined][] = [
    ["description", p.description], ["merchant", p.merchant], ["order", p.orderNumber], ["carrier", p.carrier],
    ["tracking", p.tracking], ["trackingURL", p.trackingURL], ["date", date(p.shipped)], ["notes", p.notes],
    ["currency", p.currency], ["expected", p.expected == null ? t("unknown") : amount(p.expected, p.currency)],
    ["firstDays", p.firstDays == null ? t("defaultDays") : String(p.firstDays)],
    ["remind", p.paused ? t("paused") : p.remindOn ? date(p.remindOn) : undefined],
    ["completed", p.closedAt ? `${t(p.state === "open" ? "awaiting" : p.state)} · ${date(p.closedAt)}` : t("awaiting")],
    ["closeNote", p.closeNote], ["unknownFinal", p.unspecifiedFinal ? t("unknown") : undefined], ["payments", p.payments.map(entry => `${amount(entry.amount, p.currency)} · ${date(entry.date)}`).join("\n")],
    ["attachments", p.attachments.map(file => file.name).join("\n")],
  ];
  return `<dl>${fields.filter(([, value]) => value).map(([label, value]) => `<div><dt>${t(label)}</dt><dd class="preline">${escape(value)}</dd></div>`).join("")}</dl>`;
}

function showImport(file: File, preview: ImportResult) {
  showSettingsDetail(t("preview"), `<form class="stack">
    <p>${preview.new} ${t("newImports")} · ${preview.identical} ${t("identicalImports")} · ${preview.conflicts.length} ${t("conflicts")}</p>
    ${preview.conflicts.map(({local, incoming}) => `<fieldset class="import-conflict"><legend>${escape(local.description)}</legend>
      <div class="fields-two"><div><label class="check"><input type="radio" name="${local.id}" value="local" checked> ${t("local")}</label>
      ${importDetails(local)}</div><div><label class="check"><input type="radio" name="${local.id}" value="incoming"> ${t("replace")}</label>
      ${importDetails(incoming)}</div></div>
    </fieldset>`).join("")}
    <p class="error" role="alert"></p><footer class="dialog-actions">${button("cancel", "cancel", "quiet")}${submit("importZIP")}</footer>
  </form>`, returnToSettings, true);
  click(settingsDetail, "cancel", returnToSettings);
  const form = target<HTMLFormElement>(settingsDetail, "form");
  formSubmit(form, async data => {
    const params = new URLSearchParams();
    for (const [id, value] of data) if (value === "incoming") params.append("replace", id);
    const result = await api<ImportResult>(`/api/import?${params}`, "POST", file, preview.version);
    await refresh();
    if (settingsDialog.open && form.isConnected) {
      returnToSettings();
      notice(`${t("imported")} · ${result.imported}`);
    }
  });
}

function initialize() {
  start().catch(error => {
    bootLanguage();
    root.innerHTML = `<main class="welcome">${brand()}<section class="welcome-card">
      <p class="error" role="alert"></p>${button("retry", "retry", "secondary")}</section></main>`;
    showError(error);
    click(root, "retry", initialize);
  });
}

initialize();
document.addEventListener("visibilitychange", refreshUpdateNotice);
setInterval(refreshUpdateNotice, 60_000);
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

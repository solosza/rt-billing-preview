// RT Billing Preview page shell (backlog 488, story S1.1).
// Loads the self-hosted Pyodide runtime from vendor/pyodide/, installs the vendored packages and
// wheels through py/bridge.py (bridge.install), then shows "Ready". Nothing is fetched from outside
// this site: indexURL points at vendor/pyodide/ and the wheels come from vendor/wheels/.
// Story S1.2 adds the sign-in gate below boot(): see auth.js and config.js.
import { loadPyodide } from "./vendor/pyodide/pyodide.mjs";
import { createAuth } from "./auth.js";

const VENDOR_URL = new URL("vendor/", document.baseURI).href;
const PYODIDE_URL = new URL("pyodide/", VENDOR_URL).href;
const BRIDGE_URL = new URL("py/bridge.py", document.baseURI).href;

function setStatus(state, text, detail = "") {
  const el = document.getElementById("status");
  el.dataset.state = state;
  el.textContent = text;
  el.title = detail;
}

async function fetchOk(url, kind) {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`${url}: HTTP ${resp.status}`);
  }
  return kind === "json" ? resp.json() : resp.text();
}

async function boot() {
  const started = performance.now();
  const [pyodide, manifest, bridgeSource] = await Promise.all([
    loadPyodide({ indexURL: PYODIDE_URL }),
    fetchOk(new URL("manifest.json", VENDOR_URL).href, "json"),
    fetchOk(BRIDGE_URL, "text"),
  ]);
  // bridge.py goes into the in-memory file system so Python can import it by name.
  pyodide.FS.mkdirTree("/app");
  pyodide.FS.writeFile("/app/bridge.py", bridgeSource);
  pyodide.runPython("import sys\nif '/app' not in sys.path:\n    sys.path.insert(0, '/app')");
  const bridge = pyodide.pyimport("bridge");
  await bridge.install(VENDOR_URL, pyodide.toPy(manifest));
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  // Later stories (drop, parse, bill) use these handles.
  window.rtPreview = { pyodide, bridge, manifest, loadSeconds: Number(seconds) };
  setStatus("ready", "Ready", `Engine loaded in ${seconds} s`);
  setEngineGate(true);
}

// Round 2 finding: the login screen showed "Loading the billing engine..." next to an active Sign in
// button. Sign in and the file picker now open only once the engine is Ready.
function setEngineGate(ready) {
  document.body.dataset.engine = ready ? "ready" : "loading";
  const submit = document.getElementById("login-submit");
  submit.disabled = !ready;
  submit.textContent = ready ? "Sign in" : "Sign in (the engine is loading...)";
  document.getElementById("file-input").disabled = !ready;
  document.getElementById("drop-wait").hidden = ready;
}

setEngineGate(false);

// --- Sign-in gate (story S1.2) ---------------------------------------------------------------
// No billing screen shows without a session: the drop zone stays hidden and the login screen shows,
// whatever the URL (index.html#drop included). document.body.dataset.auth is "checking", then
// "signed-in" or "signed-out" (read by the e2e runner).

function showSignedIn(user) {
  document.getElementById("signed-in-user").textContent = user.name;
  document.getElementById("user-bar").hidden = false;
  document.getElementById("login").hidden = true;
  document.getElementById("drop-zone").hidden = false;
  document.body.dataset.auth = "signed-in";
}

function showSignedOut() {
  // Walkthrough finding (round 2): after Sign out the billed month, with patient names, stayed on screen.
  // Signing out now drops the parsed and billed month and clears every result on the page.
  clearParsed();
  if (document.body.dataset.parse) {
    showParseState("idle");
  }
  document.getElementById("parse-result").hidden = true;
  document.getElementById("signed-in-user").textContent = "";
  document.getElementById("user-bar").hidden = true;
  document.getElementById("drop-zone").hidden = true;
  document.getElementById("login").hidden = false;
  document.body.dataset.auth = "signed-out";
}

function showLoginError(text) {
  const el = document.getElementById("login-error");
  el.textContent = text || "";
  el.hidden = !text;
}

// Round 2 finding: the login screen did not say this is a test build or which account to use.
// In mock mode only, the sign-in card names the synthetic test account.
async function showTestAccountHint(auth) {
  const hint = document.getElementById("login-hint");
  if (auth.mode !== "mock" || typeof auth.testAccount !== "function") {
    hint.hidden = true;
    return;
  }
  const acct = await auth.testAccount();
  if (!acct) {
    return;
  }
  document.getElementById("hint-email").textContent = acct.email;
  document.getElementById("hint-password").textContent = acct.password;
  hint.hidden = false;
}

async function startAuth() {
  document.body.dataset.auth = "checking";
  const auth = createAuth(window.RT_PREVIEW_CONFIG);
  window.rtPreviewAuth = auth;
  showTestAccountHint(auth);
  const form = document.getElementById("login-form");
  const submit = document.getElementById("login-submit");

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const email = document.getElementById("login-email").value;
    const password = document.getElementById("login-password").value;
    if (!email.trim() || !password) {
      showLoginError("Enter an email and a password.");
      return;
    }
    submit.disabled = true;
    try {
      const { user, error } = await auth.signIn(email, password);
      if (error || !user) {
        showLoginError(error || "Sign-in failed. Try again.");
        return;
      }
      showLoginError("");
      document.getElementById("login-password").value = "";
      showSignedIn(user);
    } catch (err) {
      showLoginError("Sign-in could not reach the sign-in service. Try again in a moment.");
      window.rtPreviewAuthError = String(err);
    } finally {
      submit.disabled = document.body.dataset.engine !== "ready";
    }
  });

  document.getElementById("sign-out").addEventListener("click", async () => {
    await auth.signOut();
    showSignedOut();
  });

  const user = await auth.getUser();
  if (user) {
    showSignedIn(user);
  } else {
    showSignedOut();
  }
}

startAuth().catch((err) => {
  // Fail closed: with no working sign-in the billing screens stay hidden.
  window.rtPreviewAuthError = String(err && err.stack ? err.stack : err);
  showSignedOut();
  showLoginError("Sign-in is not available right now. Reload the page to try again.");
});

const engineReady = boot();
engineReady.catch((err) => {
  // The error text goes on the status tooltip and window.rtPreviewError (read by the e2e runner);
  // the rejection is rethrown so it also reaches the browser console as an uncaught error.
  window.rtPreviewError = String(err && err.stack ? err.stack : err);
  setStatus("error", "The billing engine could not load. Reload the page to try again.", String(err));
  throw err;
});

// --- Drop a PDF (story S1.3) -----------------------------------------------------------------
// A dropped or picked PDF goes to bridge.parse as bytes, in this browser only. The page then shows
// "Parsed: N treatments, N orders, N exceptions" and the period. document.body.dataset.parse is
// "idle", "parsing", "parsed" or "error" (read by the e2e runner). window.rtPreview.parsed keeps the
// bridge's Parsed object for the later stories (month view, claim download).

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

function periodLabel(month) {
  // "2026-03" -> "March 2026"
  const [y, m] = String(month).split("-").map(Number);
  return m >= 1 && m <= 12 ? `${MONTHS[m - 1]} ${y}` : String(month);
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function showParseState(state, { status = "", error = "" } = {}) {
  document.body.dataset.parse = state;
  const statusEl = document.getElementById("parse-status");
  statusEl.textContent = status;
  statusEl.hidden = !status;
  const errorEl = document.getElementById("parse-error");
  errorEl.textContent = error;
  errorEl.hidden = !error;
  if (state !== "parsed") {
    document.getElementById("parse-result").hidden = true;
    hideMonth();
  }
}

// --- The month by patient (story S1.5) -------------------------------------------------------
// After a parse the page bills the month (bridge.bill) and lists each patient with the billed lines
// (code, date, units) and a count of items to review. document.body.dataset.month is "none",
// "shown" or "error" (read by the e2e runner). window.rtPreview.billed keeps the plain-data bill
// for the claim download (story S1.7).

function hideMonth() {
  setDownload(null);
  document.body.dataset.month = "none";
  document.getElementById("month-view").hidden = true;
  document.getElementById("month-patients").replaceChildren();
}

function el(tag, attrs = {}, text = "") {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function dayLabel(iso) {
  // "2026-03-04" -> "Mar 4, 2026"
  const [y, m, d] = String(iso).split("-").map(Number);
  return m >= 1 && m <= 12 ? `${MONTHS[m - 1].slice(0, 3)} ${d}, ${y}` : String(iso);
}

// Round 2 finding: two lines with the same code and date looked identical. The modifier (76 = a repeat
// of the same procedure that day) and the times the treatments were given tell them apart.
const MODIFIER_NAMES = { "76": "76 repeat", "77": "77 repeat, other clinician", "59": "59 distinct", "GP": "GP" };

function modifierLabel(m) {
  return MODIFIER_NAMES[m] || String(m);
}

function timesLabel(times, minutes) {
  // ["0900", "2100"] -> "09:00, 21:00"; a timed code shows its minutes instead ("45 min").
  const list = (times || []).map((t) => `${t.slice(0, 2)}:${t.slice(2)}`);
  if (minutes) {
    list.push(`${minutes} min`);
  }
  return list.length ? list.join(", ") : "\u2014";
}

// Walkthrough finding (round 2): "3 items to review" blocked the download without saying what the items
// were. Each patient now lists its items in the engine's own words, and the rows they point at are flagged.
// Round 3 (488 decision W2): an error blocks the download until the reviewer confirms it ("bill as shown",
// only where the engine's review policy allows) or drops the line it points at; a warning is listed and
// never blocks. Decisions live in window.rtPreview.decisions (item id -> "confirm" | "drop") and the
// dropped treatments in window.rtPreview.excluded; a drop re-bills the month without them.
// Round 4 (the biller: "I dont understand what its telling me to review"): every item shows one plain sentence,
// what is wrong and what to do, built by the bridge (item.plain). No rule ids on screen.
function reviewText(item) {
  if (item.plain) {
    return String(item.plain);
  }
  if (item.type === "exception") {
    return item.page ? `${item.detail} (page ${item.page})` : String(item.detail);
  }
  return String(item.message);
}

function decisions() {
  const rt = window.rtPreview;
  if (!rt.decisions) {
    rt.decisions = new Map();
  }
  if (!rt.excluded) {
    rt.excluded = new Set();
  }
  if (!rt.drops) {
    rt.drops = [];
  }
  return rt;
}

function openBlocking(billed) {
  const rt = decisions();
  return billed.review_items.filter((i) => i.blocking && !rt.decisions.has(i.id));
}

function confirmItem(item) {
  decisions().decisions.set(item.id, "confirm");
  refreshMonth();
}

function dropLine(item, option) {
  const rt = decisions();
  option.treatment_ids.forEach((t) => rt.excluded.add(t));
  rt.drops.push({ code: option.code, mrn: item.mrn, service_date: item.service_date,
    treatment_ids: option.treatment_ids, because: reviewText(item) });
  rebill();
}

function undoDrop(index) {
  const rt = decisions();
  const [drop] = rt.drops.splice(index, 1);
  drop.treatment_ids.forEach((t) => rt.excluded.delete(t));
  rebill();
}

function undoConfirm(item) {
  decisions().decisions.delete(item.id);
  refreshMonth();
}

function reviewList(items) {
  const rt = decisions();
  const list = el("ul", { class: "review-list" });
  for (const item of items) {
    const decided = rt.decisions.get(item.id);
    const li = el("li", { "data-type": item.type, "data-id": item.id,
      "data-severity": item.blocking ? "error" : "warning", "data-state": decided || (item.blocking ? "open" : "info") });
    li.append(el("span", { class: "severity" }, item.blocking ? "Must review" : "Note"), " ",
      el("span", { class: "item-text" }, reviewText(item)));
    if (item.blocking) {
      const actions = el("span", { class: "review-actions" });
      if (decided === "confirm") {
        const undo = el("button", { type: "button", class: "undo" }, "Undo");
        undo.addEventListener("click", () => undoConfirm(item));
        actions.append(el("span", { class: "decided" }, item.type === "exception" ? "Noted, left out" : "Confirmed: billed as shown"), undo);
      } else {
        if (item.confirmable) {
          const label = item.type === "exception" ? "Noted: leave it out" : "Confirm: bill as shown";
          const ok = el("button", { type: "button", class: "confirm" }, label);
          ok.addEventListener("click", () => confirmItem(item));
          actions.append(ok);
        } else if (item.why_not_confirmable) {
          actions.append(el("span", { class: "why" }, item.why_not_confirmable));
        }
        for (const option of item.drop_options || []) {
          const drop = el("button", { type: "button", class: "drop", "data-code": option.code }, `Drop ${option.code}`);
          drop.addEventListener("click", () => dropLine(item, option));
          actions.append(drop);
        }
      }
      li.append(actions);
    }
    list.append(li);
  }
  return list;
}

function patientBlock(p, items = []) {
  const block = el("section", { class: "patient", "data-mrn": p.mrn });
  const title = p.name ? `${p.name} (MRN ${p.mrn})` : `MRN ${p.mrn}`;
  block.append(el("h3", {}, title));
  const units = p.lines.reduce((n, ln) => n + ln.units, 0);
  block.append(el("p", { class: "patient-totals" },
    `${plural(p.lines.length, "billed line")}, ${plural(units, "unit")}`));
  block.append(el("p", { class: "review-count", "data-count": String(p.review_count) },
    p.review_count === 0 ? "0 items to review" : `${plural(p.review_count, "item")} to review`));
  const mine = items.filter((i) => i.mrn === p.mrn);
  if (mine.length) {
    block.append(reviewList(mine));
  }
  const flagged = new Set(mine.filter((i) => i.blocking && i.code && i.service_date)
    .map((i) => `${i.code}|${i.service_date}`));
  // Round 4: each row shows what the biller checks before sending (name, MRN, ICD-10, code, modifier, units) and
  // the order text the code came from (the PDFs carry no CPT codes; the engine maps the order's words).
  if (p.lines.length) {
    block.append(linesTable(p.lines, flagged, "lines"));
  }
  if ((p.held || []).length) {
    block.append(el("p", { class: "held-heading" },
      `${plural(p.held.length, "line")} held out of the claim file: ${p.held[0].held_reason}`));
    block.append(linesTable(p.held, new Set(), "lines held"));
  }
  return block;
}

function linesTable(lines, flagged, cls) {
  const table = el("table", { class: cls });
  const head = el("tr");
  for (const h of ["Patient", "MRN", "ICD-10", "Code", "Modifier", "Units", "Date", "Given", "From the order"]) {
    head.append(el("th", h === "Units" ? { class: "units" } : {}, h));
  }
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const body = el("tbody");
  for (const ln of lines) {
    const mods = (ln.modifiers || []).map(modifierLabel).join(", ");
    const row = el("tr", { "data-code": ln.code, "data-date": ln.service_date, "data-units": String(ln.units),
      "data-modifiers": (ln.modifiers || []).join(" ") });
    if (flagged.has(`${ln.code}|${ln.service_date}`)) {
      row.classList.add("needs-review");
      row.title = "An item to review points at this line";
    }
    const codeCell = el("td", { class: "code" }, ln.code);
    codeCell.title = ln.code_name || ln.code;
    row.append(el("td", { class: "name" }, ln.name || "\u2014"), el("td", { class: "mrn" }, ln.mrn),
      el("td", { class: "icd10" }, (ln.icd10 || []).join(", ") || "missing"), codeCell,
      el("td", { class: "modifier" }, mods || "\u2014"), el("td", { class: "units" }, String(ln.units)),
      el("td", {}, dayLabel(ln.service_date)), el("td", { class: "times" }, timesLabel(ln.times, ln.minutes)),
      el("td", { class: "order-text" }, (ln.order_text || []).map((t) => t.replace(/\s+/g, " ")).join(" | ") || "\u2014"));
    body.append(row);
  }
  table.append(body);
  const wrap = el("div", { class: "table-wrap" });
  wrap.append(table);
  return wrap;
}

function droppedList() {
  const rt = decisions();
  const wrap = document.getElementById("month-dropped");
  wrap.replaceChildren();
  wrap.hidden = rt.drops.length === 0;
  if (!rt.drops.length) {
    return;
  }
  wrap.append(el("h3", {}, "Dropped lines (not in the claim file)"));
  const list = el("ul", { class: "dropped-list" });
  rt.drops.forEach((d, i) => {
    const li = el("li", { "data-code": d.code, "data-mrn": d.mrn || "" },
      `${d.code} for MRN ${d.mrn || "?"}${d.service_date ? ` on ${dayLabel(d.service_date)}` : ""}. Because: ${d.because} `);
    const undo = el("button", { type: "button", class: "undo" }, "Undo");
    undo.addEventListener("click", () => undoDrop(i));
    li.append(undo);
    list.append(li);
  });
  wrap.append(list);
}

function showMonth(billed) {
  const patients = billed.patients;
  const units = billed.lines.reduce((n, ln) => n + ln.units, 0);
  const open = openBlocking(billed).length;
  const notes = billed.review_items.filter((i) => !i.blocking).length;
  document.getElementById("month-period").textContent = periodLabel(billed.month);
  document.getElementById("month-totals").textContent =
    `${plural(patients.length, "patient")}, ${plural(billed.lines.length, "billed line")}, ` +
    `${plural(units, "unit")}, ${plural(billed.review_items.length, "item")} to review ` +
    `(${open} still open, ${plural(notes, "note")})`;
  const holdNote = document.getElementById("month-holds");
  const activeHolds = (billed.holds || []).filter((h) => h.lines > 0);
  holdNote.textContent = activeHolds.map((h) => `${h.name}: ${h.reason}. ${plural(h.lines, "line")} held out of the claim file `
    + "and listed under each patient. When the pause is lifted, the setting is switched off and they are billed again.").join(" ");
  holdNote.hidden = activeHolds.length === 0;
  const checks = billed.checks || {};
  const monthChecks = document.getElementById("month-checks");
  monthChecks.textContent = checks.plain || "";
  monthChecks.title = checks.mue ? `Unit limits: ${checks.mue}. Code pairs: ${checks.pairs}.` : "";
  const monthReview = document.getElementById("month-review");
  monthReview.textContent = billed.month_review_count
    ? `${plural(billed.month_review_count, "item")} to review for the month as a whole` : "";
  monthReview.hidden = !billed.month_review_count;
  const monthItems = billed.review_items.filter((i) => !i.mrn);
  if (monthItems.length) {
    monthReview.append(reviewList(monthItems));
  }
  document.getElementById("month-patients").replaceChildren(...patients.map((p) => patientBlock(p, billed.review_items)));
  droppedList();
  setDownload(billed);
  document.getElementById("month-view").hidden = false;
  document.body.dataset.month = "shown";
}

function refreshMonth() {
  const billed = window.rtPreview && window.rtPreview.billed;
  if (billed) {
    showMonth(billed);
  }
}

// --- Claim file download (story S1.7) --------------------------------------------------------
// The button saves bridge.bill's claim_text exactly as rendered (ASCII, CRLF records) under the
// engine's file name. It is enabled only when every item that must be reviewed has a decision; a
// refused or new file takes it away until the new month is billed. The file is made in this browser.

function setDownload(billed) {
  const button = document.getElementById("download-claim");
  const note = document.getElementById("download-note");
  const open = billed ? openBlocking(billed).length : 0;
  button.disabled = !billed || open > 0 || !billed.claim_text;
  if (!billed) {
    note.textContent = "";
  } else if (open > 0) {
    note.textContent = `Decide ${plural(open, "item")} marked "Must review" before the claim file can be downloaded: ` +
      "confirm it, or drop the line.";
  } else if (!billed.claim_text) {
    note.textContent = "No lines are left to bill.";
  } else {
    const decided = billed.review_items.some((i) => i.blocking);
    note.textContent = decided ? `Every item has a decision. Saves ${billed.claim_file_name}.`
      : `Nothing must be reviewed. Saves ${billed.claim_file_name}.`;
  }
}

function downloadClaim() {
  const billed = window.rtPreview && window.rtPreview.billed;
  if (!billed || openBlocking(billed).length > 0 || !billed.claim_text) {
    return;
  }
  // endings "transparent" keeps the CRLF record terminators byte for byte.
  const blob = new Blob([billed.claim_text], { type: "text/plain", endings: "transparent" });
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: billed.claim_file_name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.getElementById("download-claim").addEventListener("click", downloadClaim);

function billMonth(parsed) {
  let proxy = null;
  let excludedPy = null;
  let holdsPy = null;
  try {
    const rt = decisions();
    excludedPy = rt.pyodide.toPy([...rt.excluded]);
    const cfgHolds = (window.RT_PREVIEW_CONFIG || {}).holds;
    holdsPy = cfgHolds == null ? undefined : rt.pyodide.toPy(cfgHolds);
    proxy = rt.bridge.bill(parsed, excludedPy, holdsPy);
    const billed = proxy.toJs({ dict_converter: Object.fromEntries });
    rt.billed = billed;
    showMonth(billed);
  } catch (err) {
    window.rtPreview.billed = null;
    window.rtPreviewBillError = String(err && err.stack ? err.stack : err);
    hideMonth();
    showParseState("parsed", { error: "The month was read but could not be billed. Try the file again." });
    document.body.dataset.month = "error";
  } finally {
    for (const p of [proxy, excludedPy, holdsPy]) {
      if (p && typeof p.destroy === "function") {
        p.destroy();
      }
    }
  }
}

function rebill() {
  const parsed = window.rtPreview && window.rtPreview.parsed;
  if (parsed) {
    billMonth(parsed);
  }
}

function resetDecisions() {
  const rt = window.rtPreview;
  if (rt) {
    rt.decisions = new Map();
    rt.excluded = new Set();
    rt.drops = [];
  }
}

function showParsed(summary) {
  const treatments = summary.treatments;
  const orders = summary.orders.length;
  const exceptions = summary.exceptions.length;
  document.getElementById("parse-counts").textContent =
    `Parsed: ${plural(treatments, "treatment")}, ${plural(orders, "order")}, ${plural(exceptions, "exception")}`;
  document.getElementById("parse-period").textContent = periodLabel(summary.period);
  document.getElementById("parse-result").hidden = false;
  showParseState("parsed");
}

const ENCRYPTED_PDF_MESSAGE = "This file is protected with a password, so the preview cannot read it. " +
  "Export it again without a password, then drop the new file here. Nothing was billed.";

function clearParsed() {
  const rt = window.rtPreview;
  if (!rt) {
    return;
  }
  const previous = rt.parsed;
  rt.parsed = null;
  rt.summary = null;
  rt.billed = null;
  resetDecisions();
  hideMonth();
  if (previous && typeof previous.destroy === "function") {
    previous.destroy();
  }
}

// Round 3 (488 decision W1): the biller imports a whole month of PDFs at once, so several files can be dropped
// or picked together. They must all be PDFs of one month; the engine merges them by resident and order.
async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) {
    return;
  }
  delete document.body.dataset.parseError;
  const notPdf = files.find((f) => !(f.type === "application/pdf" || /\.pdf$/i.test(f.name)));
  if (notPdf) {
    clearParsed();
    document.body.dataset.parseError = "not-pdf";
    showParseState("error", { error: `${notPdf.name} is not a PDF. Drop the month's treatment-record PDFs.` });
    return;
  }
  const label = files.length === 1 ? files[0].name : `${files.length} files`;
  showParseState("parsing", { status: `Reading ${label}...` });
  let summaryProxy = null;
  let inputPy = null;
  try {
    const [buffers] = await Promise.all([Promise.all(files.map((f) => f.arrayBuffer())), engineReady]);
    // Let the "Reading" status paint before the parse holds the main thread.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { bridge, pyodide } = window.rtPreview;
    inputPy = pyodide.toPy(buffers.map((b) => new Uint8Array(b)));
    const parsed = bridge.parse_many(inputPy);
    summaryProxy = parsed.summary();
    const summary = summaryProxy.toJs({ dict_converter: Object.fromEntries });
    const previous = window.rtPreview.parsed;
    window.rtPreview.parsed = parsed;
    window.rtPreview.summary = summary;
    window.rtPreview.fileCount = files.length;
    if (previous && typeof previous.destroy === "function") {
      previous.destroy();
    }
    window.rtPreview.billed = null;
    resetDecisions();
    showParsed(summary);
    billMonth(parsed);
  } catch (err) {
    const text = String(err && err.stack ? err.stack : err);
    window.rtPreviewParseError = text;
    // Story S1.4: a failed file leaves nothing to bill. Drop any earlier month so the later
    // stories (month view, claim download) cannot bill a file the user did not just give.
    clearParsed();
    if (text.includes("EncryptedPdfUnsupported")) {
      document.body.dataset.parseError = "encrypted";
      showParseState("error", { error: ENCRYPTED_PDF_MESSAGE });
    } else if (files.length > 1 && /more than one month|different months/i.test(text)) {
      document.body.dataset.parseError = "mixed-months";
      showParseState("error", { error: "These files are from different months. Drop the PDFs of one month together. Nothing was billed." });
    } else {
      document.body.dataset.parseError = "unreadable";
      showParseState("error", { error: files.length > 1
        ? "These PDFs could not be read together. Check that they are one month's treatment-record PDFs and try again."
        : "This PDF could not be read. Check that it is the month's treatment-record PDF and try again." });
    }
  } finally {
    for (const p of [summaryProxy, inputPy]) {
      if (p && typeof p.destroy === "function") {
        p.destroy();
      }
    }
  }
}

function startDropZone() {
  const zone = document.getElementById("drop-zone");
  const input = document.getElementById("file-input");
  document.body.dataset.parse = "idle";
  document.body.dataset.month = "none";
  zone.addEventListener("dragover", (ev) => {
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
    zone.dataset.over = "true";
  });
  zone.addEventListener("dragleave", () => {
    zone.dataset.over = "false";
  });
  zone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    zone.dataset.over = "false";
    handleFiles(ev.dataTransfer ? ev.dataTransfer.files : null);
  });
  input.addEventListener("change", () => {
    handleFiles(input.files).finally(() => {
      input.value = "";  // picking the same file again fires change again
    });
  });
  // A file dropped outside the zone must not navigate the browser away (and out of the session).
  window.addEventListener("dragover", (ev) => ev.preventDefault());
  window.addEventListener("drop", (ev) => ev.preventDefault());
}

startDropZone();

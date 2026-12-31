// ================= KG Print — owner dashboard =================
const { sb, $, $$, esc, rupees, rupeesExact, STATUS, toast, fmtTime, fmtDay, todayIST } = KG;

const KIND_LABEL = { pdf: "PDF", image: "IMG", docx: "DOCX", doc: "DOC" };
const DAY = 864e5;
const CLEANUP_AFTER_DAYS = 2;
const READY_KEEP_DAYS = 7;   // printed but never collected: files kept 7 days, then removed (the order itself stays)
const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();

let user = null;
let settings = null;
let orders = [];
let tab = "payment_review";
let query = "";
let knownIds = new Set();
let moneyShown = false;   // Today's collection stays hidden until tapped
let todaysMoney = 0;
let firstLoadDone = false;
let alertsOn = false;
let wakeLock = null;
const urlCache = new Map(); // "bucket/path" -> { url, exp }

init();

async function init() {
  if (!KG.configured) {
    $("#setupNeeded").innerHTML = KG.setupNeededHTML();
    $("#setupNeeded").hidden = false;
    return;
  }
  $("#googleBtn").onclick = KG.signInWithGoogle;
  $("#logoutBtn").onclick = KG.signOut;
  $("#logoutBtn2").onclick = KG.signOut;

  const { data } = await sb.auth.getSession();
  document.getElementById("splash")?.classList.add("hide");
  user = data.session?.user || null;
  if (!user) { $("#signedOut").hidden = false; return; }

  const { data: isOwner, error } = await sb.rpc("is_owner");
  if (error || !isOwner) {
    $("#notOwner").hidden = false;
    $("#notOwnerEmail").textContent = user.email;
    $("#ownerSql").textContent = `insert into public.owners (email) values ('${user.email}');`;
    return;
  }

  $("#dash").hidden = false;
  $("#topActions").hidden = false;
  wireEvents();
  autoAlerts();
  await loadSettings();
  await loadOrders();
  subscribe();
  cleanup(false);

  // Save free download quota: when the live connection works, changes arrive by
  // themselves — only check the waiting orders every 5 min, everything every hour.
  setInterval(() => {
    if (document.hidden) return;
    const since = Date.now() - lastFullLoad;
    if (!liveOk || since > 60 * 60000) loadOrders();
    else if (Date.now() - lastLightLoad > 5 * 60000) loadOrders(true);
  }, 45000);
  setInterval(remindPending, 3 * 60000);
  setInterval(() => cleanup(false), 20 * 60000);
}

// ---------------- events ----------------
function wireEvents() {
  $$(".tabs button").forEach((b) => (b.onclick = () => { tab = b.dataset.tab; render(); }));
  $("#search").oninput = (e) => { query = e.target.value.trim().toLowerCase(); render(); };
  $("#alertsBtn").onclick = enableAlerts;
  $("#orderGrid").addEventListener("click", onGridClick);

  $("#openToggle").onchange = async (e) => {
    const open = e.target.checked;
    const { error } = await sb.from("settings").update({ shop_open: open }).eq("id", 1);
    if (error) { toast(error.message, "error"); e.target.checked = !open; return; }
    settings.shop_open = open;
    renderOpen();
    toast(open ? "Shop is OPEN for orders" : "Shop CLOSED — students can't order", open ? "ok" : "warn");
  };

  $("#settingsBtn").onclick = openSettings;
  $("#summaryBtn").onclick = () => openSummary("today");
  $("#sumClose").onclick = () => { $("#summaryModal").hidden = true; setBnav("orders"); };
  $("#sumExport").onclick = exportCsv;
  $("#sumPdf").onclick = exportPdf;
  $("#moneyStat").onclick = () => { moneyShown = !moneyShown; $("#stMoney").textContent = moneyShown ? rupeesExact(todaysMoney) : "••••"; };
  $$("#summaryModal [data-range]").forEach((b) => (b.onclick = () => openSummary(b.dataset.range)));
  $("#sumFrom").onchange = $("#sumTo").onchange = () => loadSummary();
  $("#settingsCancel").onclick = () => { $("#settingsModal").hidden = true; setBnav("orders"); };
  $("#settingsForm").onsubmit = saveSettings;

  // bottom navigation (phones)
  $$(".botnav button").forEach((b) => (b.onclick = () => {
    const t = b.dataset.bnav;
    if (t === "summary") { setBnav("summary"); openSummary("today"); }
    else if (t === "settings") { setBnav("settings"); openSettings(); }
    else { $("#summaryModal").hidden = true; $("#settingsModal").hidden = true; setBnav("orders"); window.scrollTo({ top: 0, behavior: "smooth" }); }
  }));

  $("#newView").onclick = () => {
    $("#newModal").hidden = true;
    tab = "payment_review";
    render();
    KG.stopFlash();
  };
  $("#verNo").onclick = () => ($("#verifyModal").hidden = true);
  $("#verYes").onclick = confirmVerify;
  $("#verOpenJob").onchange = (e) => { try { localStorage.setItem("kg_open_job", e.target.checked ? "1" : "0"); } catch (err) { /* ignore */ } };
  $("#adjCancel").onclick = () => ($("#adjustModal").hidden = true);
  $("#adjustForm").onsubmit = saveAdjust;
  $("#adjFiles").addEventListener("input", updateAdjust);
  $("#rejCancel").onclick = () => ($("#rejectModal").hidden = true);
  $("#rejectForm").onsubmit = submitReject;
  $("#rejectForm").addEventListener("change", (e) => {
    if (e.target.name === "reason") $("#rejFake").checked = e.target.dataset.fake === "1";
  });
  $("#rejOther").onfocus = () => { $("#rejectForm").querySelector("input[value=other]").checked = true; $("#rejFake").checked = false; };
  $("#blockedList").addEventListener("click", unblock);

  $("#shotClose").onclick = () => ($("#shotModal").hidden = true);
  $("#shotModal").onclick = (e) => { if (e.target.id === "shotModal") $("#shotModal").hidden = true; };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (alertsOn) keepAwake();
    loadOrders();
  });
}

// ---------------- alerts ----------------
async function enableAlerts(quiet) {
  KG.unlockAudio();
  if (quiet !== true) KG.chime(1);
  const notifOk = await KG.askNotify();
  await keepAwake();
  alertsOn = true;
  const bar = $("#alertBar");
  bar.classList.add("on");
  bar.innerHTML = `<span><b>🔔 Alerts are ON.</b> ${notifOk ? "Sound + notifications" : "Sound only (notifications blocked in browser settings)"} · keep this page open.</span>
    <button class="btn small" id="testBtn">Test sound</button>`;
  $("#testBtn").onclick = () => KG.chime(1);
}

// Alerts switch themselves on when the dashboard opens: notifications need no click once
// allowed; the chime needs one click anywhere (browser rule) unless the dashboard is installed as an app.
function autoAlerts() {
  const notifOk = "Notification" in window && Notification.permission === "granted";
  KG.unlockAudio();
  keepAwake();
  document.addEventListener("visibilitychange", () => { if (!document.hidden && alertsOn) keepAwake(); });
  setTimeout(() => {
    if (KG.audioReady() && notifOk) return enableAlerts(true);
    if (!notifOk) return; // first time: the owner must press 'Turn on alerts' once and allow notifications
    alertsOn = true;
    const bar = $("#alertBar");
    bar.classList.add("on");
    bar.innerHTML = `<span><b>🔔 Notifications are ON.</b> Click anywhere on this page once to switch on the sound too.</span>`;
    const once = () => { enableAlerts(true); ["pointerdown", "keydown"].forEach((e) => document.removeEventListener(e, once, true)); };
    ["pointerdown", "keydown"].forEach((e) => document.addEventListener(e, once, true));
  }, 400);
}

async function keepAwake() {
  try {
    if ("wakeLock" in navigator && !document.hidden) wakeLock = await navigator.wakeLock.request("screen");
  } catch (e) { /* not supported or denied */ }
}

function alertNew(o) {
  KG.chime(3);
  KG.notify(`New order ${o.token} · ${rupeesExact(o.total)}`, `${o.student_name} (${o.flat}) · ${o.files.length} file(s)`, true);
  KG.flashTitle(`🔔 New ${o.token}!`);
  $("#newToken").textContent = o.token;
  $("#newInfo").innerHTML = `<b>${esc(o.student_name)}</b> · ${esc(o.flat)}<br>${o.files.length} file(s) · <b>${rupeesExact(o.total)}</b>`;
  $("#newModal").hidden = false;
  if (!alertsOn) toast("New order! Tap 'Turn on alerts' to hear a sound next time.", "warn", 8000);
}

function remindPending() {
  const old = orders.filter((o) => o.status === "payment_review" && Date.now() - new Date(o.created_at) > 3 * 60000);
  if (old.length && alertsOn) {
    KG.chime(1);
    KG.notify(`${old.length} order(s) waiting`, "Payments waiting to be verified.");
  }
}

// ---------------- settings ----------------
async function loadSettings() {
  const { data, error } = await sb.from("settings").select("*").eq("id", 1).single();
  if (error) { toast(error.message, "error"); return; }
  settings = data;
  renderOpen();
}
function renderOpen() {
  $("#shopName").textContent = settings.shop_name;
  $("#openToggle").checked = settings.shop_open;
  $("#openLabel").textContent = settings.shop_open ? "Open" : "Closed";
  $("#upiWarn").hidden = !!settings.upi_id && settings.upi_id !== "owner@upi";
}
function openSettings() {
  const f = $("#settingsForm");
  ["shop_name", "upi_id", "payee_name", "bw_single", "bw_double", "color_single", "color_double", "bind_price", "spiral_price", "notice"].forEach((k) => (f.elements[k].value = settings[k] ?? ""));

  $("#settingsModal").hidden = false;
  loadBlocked();
}

// ---------------- blocked students ----------------
async function loadBlocked() {
  const box = $("#blockedList");
  const { data, error } = await sb.from("blocked_users").select("*").order("created_at", { ascending: false });
  if (error) { box.innerHTML = `<small class="muted">${esc(error.message)}</small>`; return; }
  box.innerHTML = data.length
    ? data.map((b) => `<div class="blocked-row"><div><b>${esc(b.email || b.user_id)}</b><br><small class="muted">${esc(b.reason || "")} · ${new Date(b.created_at).toLocaleDateString("en-IN")}</small></div>
        <button type="button" class="btn small" data-unblock="${b.user_id}">Unblock</button></div>`).join("")
    : `<small class="muted">No one is blocked.</small>`;
}
async function unblock(e) {
  const btn = e.target.closest("[data-unblock]");
  if (!btn) return;
  if (!confirm("Unblock this student? (One more fake payment will block them again.)")) return;
  const { error } = await sb.from("blocked_users").delete().eq("user_id", btn.dataset.unblock);
  if (error) { toast(error.message, "error"); return; }
  toast("Student unblocked", "ok");
  loadBlocked();
}

// ---------------- payment received → print job ----------------
let verifying = null;
function openVerify(o) {
  verifying = o;
  $("#verAmt").innerHTML = findAmountHTML(o.total);
  $("#verUtr").textContent = o.utr || "— (not on screenshot)";
  $("#verWho").textContent = `${o.token} · ${o.student_name}`;
  let pref = "1";
  try { pref = localStorage.getItem("kg_open_job") ?? "1"; } catch (e) { /* ignore */ }
  $("#verOpenJob").checked = pref === "1";
  const many = o.files.length > 1 && !o.files_deleted;
  $("#verOpenJob").closest("label").hidden = !many;
  $("#verOneFile").hidden = many;
  $("#verifyModal").hidden = false;
}
async function confirmVerify() {
  const o = verifying;
  if (!o) return;
  $("#verifyModal").hidden = true;
  // Open one window per document FIRST (inside the tap, so the browser allows it),
  // save "accepted", then load each document into its window.
  const wantDocs = o.files.length > 1 && $("#verOpenJob").checked && !o.files_deleted;
  const wins = wantDocs ? openDocWindows(o) : [];
  const saved = await setStatus(o, { status: "queued" }, o.files.length > 1 ? `${o.token} accepted — student notified` : `${o.token} accepted — tap ⬇ Download on the card`);
  if (!wantDocs) return;
  if (!saved) { wins.forEach((w) => w && w.close()); return; }
  loadDocWindows(o, wins);
}

function viewUrl(o, i) {
  return new URL(`view.html?id=${encodeURIComponent(o.id)}&i=${i}`, location.href).href;
}
// opens empty windows synchronously (must run inside the tap)
function openDocWindows(o) {
  return o.files.map((f, i) => {
    const w = window.open("", `kgdoc-${o.id}-${i}`);
    if (w) { try { w.document.write(`<p style="font:16px system-ui;padding:24px">Opening ${o.token} · file ${i + 1}…</p>`); } catch (e) { /* ignore */ } }
    return w;
  });
}
// Direct links to the files: PDFs and photos open in the browser's own viewer
// (instant), Word files download straight away.
async function directUrls(o) {
  const out = [];
  for (let i = 0; i < o.files.length; i++) out.push(await fileUrl(o, i));
  return out;
}
// PDF → Chrome's own PDF viewer (has download + print)
// Photo → tiny instant page with Download + Print buttons
// Word → downloads straight away
async function fileUrl(o, i) {
  const f = o.files[i];
  const name = `${o.token}_${i + 1}_${f.name}`.replace(/[\\/:*?"<>|]+/g, "_");
  if (f.kind === "doc" || f.kind === "docx") return signedUrl("prints", f.path, name);
  if (f.kind === "image") {
    const [view, dl] = await Promise.all([signedUrl("prints", f.path), signedUrl("prints", f.path, name)]);
    const info = `${f.name} · file ${i + 1} of ${o.files.length} · ${f.range ? `PAGES ${f.range} · ` : ""}${f.pages}p × ${f.copies} · ${f.color ? "COLOUR" : "B/W"} · ${f.double ? "both sides" : "single side"}`;
    const hash = new URLSearchParams({ u: view, d: dl, t: o.token, n: f.name, i: info }).toString();
    return new URL("img.html?v=20261130a", location.href).href + "#" + hash;
  }
  return signedUrl("prints", f.path);
}

async function loadDocWindows(o, wins) {
  let urls;
  try { urls = await directUrls(o); }
  catch (err) { wins.forEach((w) => w && w.close()); return toast("Couldn't open files: " + err.message, "error"); }
  let blocked = 0;
  wins.forEach((w, i) => { if (w) w.location = urls[i]; else blocked++; });
  if (blocked) showPopupHelp(blocked, o.files.length);
}
function showPopupHelp(blocked, total) {
  $("#popupHelpCount").textContent = `${blocked} of ${total}`;
  $("#popupHelp").hidden = false;
}
function openAllDocs(o) {
  if (o.files_deleted) return toast("Files of this order were already deleted.", "warn");
  loadDocWindows(o, openDocWindows(o));
}

// Download every file of an order as ONE zip, inside a folder named by the token
// (e.g. KG-8.zip → extracts to a KG-8 folder with all the files in it).
async function zipAllDocs(o, btn) {
  if (o.files_deleted) return toast("Files of this order were already deleted.", "warn");
  if (!window.JSZip) return toast("Still loading — try again in a second.", "warn");
  const label = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "Zipping…"; }
  try {
    const zip = new JSZip();
    const folder = (o.token || "order").replace(/[\\/:*?"<>|\s]+/g, "_");
    for (let i = 0; i < o.files.length; i++) {
      const f = o.files[i];
      if (btn) btn.textContent = `Zipping ${i + 1}/${o.files.length}…`;
      const url = await signedUrl("prints", f.path);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${f.name}: ${res.status}`);
      const inner = `${i + 1}_${f.name}`.replace(/[\\/:*?"<>|]+/g, "_");
      zip.file(`${folder}/${inner}`, await res.blob());
    }
    const blob = await zip.generateAsync({ type: "blob" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${folder}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`${folder}.zip downloaded — extract it for the ${folder} folder`, "ok", 5000);
  } catch (err) {
    toast("Couldn't make the ZIP: " + (err.message || err), "error", 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

// ---------------- daily summary + Excel export ----------------
let sumRows = [];
function istDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * DAY);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
}
function openSummary(range) {
  const today = istDate(0);
  let from = today, to = today;
  if (range === "yesterday") from = to = istDate(-1);
  if (range === "week") from = istDate(-6);
  if (range === "month") from = today.slice(0, 8) + "01";
  $("#sumFrom").value = from;
  $("#sumTo").value = to;
  $("#summaryModal").hidden = false;
  loadSummary();
}
const paidAmount = (o) => Number(o.adjusted_total ?? o.total);
async function loadSummary() {
  const from = $("#sumFrom").value, to = $("#sumTo").value;
  if (!from || !to) return;
  $("#sumBody").innerHTML = `<div class="empty"><span class="spinner"></span> Loading…</div>`;
  const { data, error } = await sb.from("orders").select("*").gte("token_day", from).lte("token_day", to)
    .order("token_day", { ascending: true }).order("token_no", { ascending: true }).limit(5000);
  if (error) { $("#sumBody").innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
  sumRows = data;
  const accepted = data.filter((o) => ["queued", "ready", "collected"].includes(o.status));
  const waiting = data.filter((o) => o.status === "payment_review").length;
  const rejected = data.filter((o) => o.status === "rejected");
  const money = accepted.reduce((t, o) => t + paidAmount(o), 0);
  const extra = accepted.reduce((t, o) => t + (o.adjusted_total != null ? Number(o.adjusted_total) - Number(o.total) : 0), 0);
  let bw = 0, colour = 0, sheets = 0, files = 0;
  for (const o of accepted) for (const f of o.files) {
    const printed = f.pages * f.copies;
    if (f.color) colour += printed; else bw += printed;
    sheets += (f.double ? Math.ceil(f.pages / 2) : f.pages) * f.copies;
    files++;
  }
  const label = from === to ? (from === istDate(0) ? "Today" : from) : `${from} → ${to}`;
  $("#sumBody").innerHTML = `
    <div class="sum-grid">
      <div class="sum-tile big"><small>Money collected · ${esc(label)}</small><b>${rupeesExact(money)}</b>
        ${extra ? `<small>includes ${extra > 0 ? "+" : "−"}${rupeesExact(Math.abs(extra))} from page corrections (collect/give back at counter)</small>` : ""}</div>
      <div class="sum-tile"><small>Orders accepted</small><b>${accepted.length}</b></div>
      <div class="sum-tile"><small>Waiting to verify</small><b>${waiting}</b></div>
      <div class="sum-tile"><small>Rejected</small><b>${rejected.length}</b>${rejected.some((o) => o.fake) ? `<small>${rejected.filter((o) => o.fake).length} fake</small>` : ""}</div>
      <div class="sum-tile"><small>B/W pages printed</small><b>${bw}</b></div>
      <div class="sum-tile"><small>Colour pages printed</small><b>${colour}</b></div>
      <div class="sum-tile"><small>Paper sheets used</small><b>${sheets}</b><small>${files} file(s)</small></div>
    </div>
    <p class="sum-note">Counts accepted orders only (accepted, ready or collected). The Excel file lists every order in this period with all details.</p>`;
}
function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function exportCsv() {
  if (!sumRows.length) return toast("No orders in this period", "warn");
  const head = ["Date", "Token", "Time", "Student", "Flat", "Phone", "Email", "Status", "Files", "B/W pages", "Colour pages", "Paid (Rs)", "Corrected total (Rs)", "Extra(+)/Refund(-) (Rs)", "Final amount (Rs)", "UTR", "Notes", "Reject reason"];
  const lines = [head.map(csvCell).join(",")];
  for (const o of sumRows) {
    let bw = 0, colour = 0;
    const fileText = o.files.map((f) => {
      if (f.color) colour += f.pages * f.copies; else bw += f.pages * f.copies;
      return `${f.name} (${f.range ? `pages ${f.range}, ` : ""}${f.pages}p x${f.copies}, ${f.color ? "colour" : "B/W"}, ${f.double ? "2-side" : "1-side"})`;
    }).join(" | ");
    const diff = o.adjusted_total != null ? Math.round((Number(o.adjusted_total) - Number(o.total)) * 100) / 100 : "";
    lines.push([
      o.token_day, o.token, fmtTime(o.created_at), o.student_name, o.flat, o.phone, o.email, STATUS[o.status] || o.status,
      fileText, bw, colour, Number(o.total).toFixed(2), o.adjusted_total != null ? Number(o.adjusted_total).toFixed(2) : "",
      diff === "" ? "" : diff.toFixed(2), paidAmount(o).toFixed(2), o.utr ? `'${o.utr}` : "", o.notes || "", o.reject_reason || "",
    ].map(csvCell).join(","));
  }
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  const from = $("#sumFrom").value, to = $("#sumTo").value;
  a.href = URL.createObjectURL(blob);
  a.download = `kg-print_${from === to ? from : from + "_to_" + to}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast("Excel file downloaded", "ok");
}

// Printable PDF report of the summary period (owner picks "Save as PDF" in the
// print dialog, or prints it on paper).
function exportPdf() {
  if (!sumRows.length) return toast("No orders in this period", "warn");
  const from = $("#sumFrom").value, to = $("#sumTo").value;
  const label = from === to ? from : `${from} to ${to}`;
  const accepted = sumRows.filter((o) => ["queued", "ready", "collected"].includes(o.status));
  const money = accepted.reduce((t, o) => t + paidAmount(o), 0);
  let bw = 0, colour = 0, sheets = 0;
  for (const o of accepted) for (const f of o.files) {
    const pr = f.pages * f.copies;
    if (f.color) colour += pr; else bw += pr;
    sheets += (f.double ? Math.ceil(f.pages / 2) : f.pages) * f.copies;
  }
  const rows = sumRows.map((o) => `<tr>
    <td>${esc(o.token)}</td><td>${esc(o.token_day)}</td><td>${esc(o.student_name || "")}</td>
    <td>${esc(o.reg_no || o.flat || "")}</td><td>${esc(STATUS[o.status] || o.status)}</td>
    <td class="r">${rupeesExact(paidAmount(o))}</td><td>${esc(o.utr || "")}</td></tr>`).join("");
  const shop = (settings && settings.shop_name) || "Print Shop";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(shop)} report ${esc(label)}</title>
  <style>
    body{font:13px system-ui,-apple-system,sans-serif;color:#17171a;padding:22px}
    h1{font-size:20px;margin:0} .sub{color:#666;margin:2px 0 16px}
    .cards{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:18px}
    .card{border:1px solid #ddd;border-radius:8px;padding:8px 14px;min-width:110px}
    .card small{display:block;color:#666;font-size:11px} .card b{font-size:18px}
    table{width:100%;border-collapse:collapse;font-size:12px}
    th,td{border:1px solid #ddd;padding:5px 7px;text-align:left} th{background:#f3f1ea}
    td.r{text-align:right} tfoot td{font-weight:700;background:#faf8f2}
    @media print{.noprint{display:none} body{padding:0}}
  </style></head><body>
  <h1>${esc(shop)} — Collection report</h1>
  <div class="sub">${esc(label)} · generated ${new Date().toLocaleString("en-IN")}</div>
  <div class="cards">
    <div class="card"><small>Money collected</small><b>${rupeesExact(money)}</b></div>
    <div class="card"><small>Orders accepted</small><b>${accepted.length}</b></div>
    <div class="card"><small>B/W pages</small><b>${bw}</b></div>
    <div class="card"><small>Colour pages</small><b>${colour}</b></div>
    <div class="card"><small>Sheets used</small><b>${sheets}</b></div>
  </div>
  <table><thead><tr><th>Token</th><th>Date</th><th>Student</th><th>Reg / Flat</th><th>Status</th><th>Amount</th><th>UTR</th></tr></thead>
  <tbody>${rows}</tbody>
  <tfoot><tr><td colspan="5">Total collected (${accepted.length} accepted)</td><td class="r">${rupeesExact(money)}</td><td></td></tr></tfoot>
  </table>
  <button class="noprint" onclick="window.print()" style="margin-top:16px;padding:9px 18px;font-size:14px;border:0;border-radius:8px;background:#4f7cff;color:#fff;cursor:pointer">🖨 Save as PDF / Print</button>
  <script>setTimeout(function(){window.print();},400);<\/script>
  </body></html>`;
  const w = window.open("", "_blank");
  if (!w) return toast("Allow pop-ups for this site to open the PDF report.", "warn", 6000);
  w.document.write(html); w.document.close();
}

// ---------------- adjust pages (e.g. wrong Word page count) ----------------
function adjustInfo(o) {
  if (o.adjusted_total == null) return "";
  const d = Math.round((Number(o.adjusted_total) - Number(o.total)) * 100) / 100;
  return `<div class="adj-box ${d < 0 ? "refund" : ""}">✏ Pages corrected${o.adjust_note ? `: ${esc(o.adjust_note)}` : ""}<br>
    New total <b>${rupeesExact(o.adjusted_total)}</b> — ${d > 0 ? `<b>COLLECT ${rupeesExact(d)} extra</b>` : d < 0 ? `<b>GIVE BACK ${rupeesExact(-d)}</b>` : "no change"}</div>`;
}
let adjusting = null;
function fileRate(f) {
  if (f.rate != null) return Number(f.rate);
  return Number(f.color ? (f.double ? settings.color_double : settings.color_single) : (f.double ? settings.bw_double : settings.bw_single));
}
function adjustTotal(o, pagesList) {
  const sum = o.files.reduce((t, f, i) => t + Math.round(pagesList[i] * f.copies * fileRate(f) * 100) / 100, 0);
  return Math.round((sum + (o.paise || 0) / 100) * 100) / 100;
}
function openAdjust(o) {
  adjusting = o;
  $("#adjToken").textContent = o.token;
  $("#adjFiles").innerHTML = o.files.map((f, i) => `
    <label class="adj-row"><span><b>${esc(f.name)}</b><br><small class="muted">${f.range ? `pages ${esc(f.range)} · ` : ""}× ${f.copies} · ${f.color ? "colour" : "B/W"} · ${f.double ? "2-side" : "1-side"} · ₹${fileRate(f)}/page</small></span>
      <input type="number" min="1" max="2000" value="${f.pages}" data-i="${i}"></label>`).join("");
  updateAdjust();
  $("#adjustModal").hidden = false;
}
function adjPages() { return $$("#adjFiles input").map((x) => Math.max(1, Math.min(2000, parseInt(x.value, 10) || 1))); }
function updateAdjust() {
  const o = adjusting;
  const newTotal = adjustTotal(o, adjPages());
  const d = Math.round((newTotal - Number(o.total)) * 100) / 100;
  $("#adjSummary").innerHTML = `Paid <b>${rupeesExact(o.total)}</b> → new total <b>${rupeesExact(newTotal)}</b><br>` +
    (d > 0 ? `<span class="warn-t">Collect ${rupeesExact(d)} extra at the counter</span>` : d < 0 ? `<span class="ok-t">Give back ${rupeesExact(-d)} at the counter</span>` : "No change in amount");
}
async function saveAdjust(e) {
  e.preventDefault();
  const o = adjusting;
  const pages = adjPages();
  const changes = o.files.map((f, i) => (pages[i] !== f.pages ? `${f.name}: ${f.pages}→${pages[i]} pages` : null)).filter(Boolean);
  if (!changes.length) { $("#adjustModal").hidden = true; return; }
  const files = o.files.map((f, i) => ({ ...f, pages: pages[i], price: Math.round(pages[i] * f.copies * fileRate(f) * 100) / 100, pages_source: pages[i] !== f.pages ? "owner" : f.pages_source }));
  const newTotal = adjustTotal(o, pages);
  $("#adjustModal").hidden = true;
  await setStatus(o, { files, adjusted_total: newTotal, adjust_note: changes.join("; ").slice(0, 300) }, `${o.token} updated — student notified`);
}

// ---------------- reject dialog ----------------
let rejecting = null;
function openReject(o) {
  rejecting = o;
  const f = $("#rejectForm");
  f.reset();
  $("#rejFake").checked = true;
  $("#rejToken").textContent = o.token;
  $("#rejectModal").hidden = false;
}
async function submitReject(e) {
  e.preventDefault();
  const o = rejecting;
  if (!o) return;
  const picked = $("#rejectForm").querySelector("input[name=reason]:checked");
  let reason = picked.value;
  if (reason === "other") reason = $("#rejOther").value.trim() || "Rejected by the shop";
  const fake = $("#rejFake").checked;
  $("#rejectModal").hidden = true;
  await setStatus(o, { status: "rejected", reject_reason: reason.slice(0, 200), fake },
    fake ? `${o.token} rejected as FAKE` : `${o.token} rejected`);
}
async function saveSettings(e) {
  e.preventDefault();
  const f = e.target.elements;
  const upi = f.upi_id.value.trim();
  if (!/^[\w.\-]{2,}@[a-zA-Z][a-zA-Z0-9]{1,}$/.test(upi)) { toast("UPI ID looks wrong (example: name@okaxis)", "error"); return; }
  const patch = {
    shop_name: f.shop_name.value.trim(),
    upi_id: upi,
    payee_name: f.payee_name.value.trim(),
    bw_single: +f.bw_single.value, bw_double: +f.bw_double.value,
    color_single: +f.color_single.value, color_double: +f.color_single.value, // colour is 1-side only
    bind_price: Math.max(0, +f.bind_price.value || 0),
    spiral_price: Math.max(0, +f.spiral_price.value || 0),
    notice: f.notice.value.trim(),
  };

  const { data, error } = await sb.from("settings").update(patch).eq("id", 1).select().single();
  if (error) { toast(error.message, "error"); return; }
  settings = data;
  renderOpen();
  $("#settingsModal").hidden = true;
  setBnav("orders");
  toast("Settings saved", "ok");
}

// highlight the active item in the bottom navigation (phones)
function setBnav(name) {
  $$(".botnav button").forEach((b) => b.classList.toggle("active", b.dataset.bnav === name));
}

// ---------------- orders ----------------
let liveOk = false, lastFullLoad = 0, lastLightLoad = 0;
const ACTIVE = ["payment_review", "queued", "ready"];
async function loadOrders(light) {
  const since = new Date(Date.now() - CLEANUP_AFTER_DAYS * DAY).toISOString();
  let q = sb.from("orders").select("*");
  q = light ? q.in("status", ACTIVE) : q.or(`status.in.(payment_review,queued,ready),created_at.gte."${since}"`);
  let { data, error } = await q.order("created_at", { ascending: true }).limit(500);
  if (error) { toast("Couldn't load orders: " + error.message, "error"); return; }
  if (light) {
    lastLightLoad = Date.now();
    // an order we had as waiting is gone from the list → it changed; reload everything
    const got = new Set(data.map((o) => o.id));
    if (orders.some((o) => ACTIVE.includes(o.status) && !got.has(o.id))) return loadOrders();
    data = [...orders.filter((o) => !ACTIVE.includes(o.status)), ...data];
  } else { lastFullLoad = lastLightLoad = Date.now(); }

  if (firstLoadDone) {
    data.filter((o) => !knownIds.has(o.id) && o.status === "payment_review").forEach(alertNew);
  }
  data.forEach((o) => knownIds.add(o.id));
  firstLoadDone = true;
  orders = data;
  render();
}

function subscribe() {
  sb.channel("owner-orders")
    .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, (p) => {
      if (p.eventType === "DELETE") { orders = orders.filter((o) => o.id !== p.old.id); render(); return; }
      const o = p.new;
      const prev = byId(o.id);
      const isNew = !knownIds.has(o.id);
      knownIds.add(o.id);
      upsert(o);
      if (isNew && p.eventType === "INSERT") { alertNew(o); flashCard(o.id); }
      const bankNow = o.bank_verified && o.status === "queued" && (isNew || (prev && !prev.bank_verified));
      if (bankNow) {
        KG.chime(2);
        toast(`🏦 ${o.token} AUTO-ACCEPTED — bank confirmed ${rupeesExact(o.total)}. Ready to print.`, "ok", 10000);
        KG.notify(`${o.token} paid ✅ (bank confirmed)`, `${o.student_name} · ${rupeesExact(o.total)} · ready to print`);
        flashCard(o.id);
      }
    })
    .subscribe((status) => {
      const dot = $("#liveDot");
      liveOk = status === "SUBSCRIBED";
      if (status === "SUBSCRIBED") { dot.textContent = "● live"; dot.style.color = "var(--ok)"; }
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") { dot.textContent = "● reconnecting… (auto-refresh every 45s)"; dot.style.color = "var(--warn)"; }
    });
}

function upsert(o) {
  const i = orders.findIndex((x) => x.id === o.id);
  if (i >= 0) orders[i] = o; else orders.push(o);
  render();
}
function byId(id) { return orders.find((o) => o.id === id); }
function flashCard(id) {
  setTimeout(() => { const el = document.querySelector(`.ocard[data-id="${id}"]`); el && el.classList.add("flash"); }, 50);
}

// ---------------- render ----------------
function render() {
  const today = todayIST();
  const count = (s) => orders.filter((o) => o.status === s).length;
  const review = count("payment_review"), queue = count("queued"), ready = count("ready");
  $("#cReview").textContent = review || "";
  $("#cQueue").textContent = queue || "";
  $("#cReady").textContent = ready || "";
  $("#stReview").textContent = review;
  $("#stQueue").textContent = queue;
  $("#stReady").textContent = ready;
  const todays = orders.filter((o) => o.token_day === today);
  $("#stToday").textContent = todays.length;
  todaysMoney = todays.filter((o) => ["queued", "ready", "collected"].includes(o.status)).reduce((s, o) => s + Number(o.adjusted_total ?? o.total), 0);
  $("#stMoney").textContent = moneyShown ? rupeesExact(todaysMoney) : "••••";
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));

  let list = tab === "done"
    ? orders.filter((o) => o.status === "collected" || o.status === "rejected").sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
    : orders.filter((o) => o.status === tab);
  if (query) {
    list = list.filter((o) => [o.token, o.student_name, o.flat, o.utr, o.phone, o.email].join(" ").toLowerCase().includes(query));
  }

  const grid = $("#orderGrid");
  if (!list.length) {
    const msg = { payment_review: "No payments to verify 👍", queued: "Print queue is empty", ready: "Nothing waiting for pickup", done: "No finished orders in the last 3 days" }[tab];
    grid.innerHTML = `<div class="empty card" style="grid-column:1/-1">${query ? "No match for your search" : msg}</div>`;
    return;
  }
  grid.innerHTML = list.map(cardHTML).join("");
  hydrateThumbs();
  list.filter((o) => o.status === "payment_review" && !isChecked(o)).forEach(queueAutoCheck);
}

function cardHTML(o) {
  const today = todayIST();
  const pages = o.files.reduce((s, f) => s + f.pages * f.copies, 0);
  const filesHTML = o.files.map((f, i) => {
    const flag = f.pages_source === "manual" ? `<small class="warn">⚠ pages typed by student — check</small>`
      : f.pages_source === "estimate" ? `<small class="warn">⚠ Word page count estimated — check</small>`
      : f.pages_source === "word" ? `<small class="muted">Word's own page count</small>` : "";
    return `<div class="ofile">
      <span class="ficon ${esc(f.kind)}">${KIND_LABEL[f.kind] || "FILE"}</span>
      <div class="meta"><div title="${esc(f.name)}">${esc(f.name)}</div>
        <small>${f.range ? `<b class="range-tag">PRINT ONLY pages ${esc(f.range)}</b><br>` : ""}<b>${f.pages}p × ${f.copies}</b> · ${f.color ? "<b>COLOUR</b>" : "B/W"} · ${f.double ? "2-side" : "1-side"} · ${rupees(f.price)}${f.bind_amt > 0 ? ` · <b>${f.bind_type === "spiral" ? "🌀 Spiral" : "📘 Soft bind"} ${rupees(f.bind_amt)}</b>` : ""}</small>${flag ? "<br>" + flag : ""}</div>
      ${o.files_deleted ? `<small class="muted">deleted</small>` : `<span class="fbtns"><button class="btn small primary" data-act="dl" data-i="${i}">⬇ Download</button><button class="btn small" data-act="open" data-i="${i}" title="View / print">👁</button></span>`}
    </div>`;
  }).join("");

  const actions = {
    payment_review: `${o.files.length > 1 && !o.files_deleted ? `<button class="btn" data-act="job">📂 Open all ${o.files.length} docs</button><button class="btn" data-act="zip">🗜 Folder (ZIP)</button>` : ""}<button class="btn ok" data-act="verify">✓ Payment received</button><button class="btn bad" data-act="reject">✕ Reject</button>`,
    queued: `${o.files.length > 1 && !o.files_deleted ? `<button class="btn" data-act="job">📂 Open all ${o.files.length} docs</button><button class="btn" data-act="zip">🗜 Folder (ZIP)</button>` : ""}<button class="btn primary" data-act="ready">🖨 Printed — mark ready</button><button class="btn small ghost" data-act="back">↺</button>`,
    ready: `<button class="btn dark" data-act="collected">✓ Collected</button>${o.files.length > 1 && !o.files_deleted ? `<button class="btn small" data-act="job" title="Open all documents">📂</button><button class="btn small" data-act="zip" title="Download all as a folder (ZIP)">🗜</button>` : ""}<a class="btn small" href="${waLink(o)}" target="_blank" rel="noopener">WhatsApp</a><button class="btn small ghost" data-act="back">↺</button>`,
    collected: `<button class="btn small ghost" data-act="back">↺ Move back</button>`,
    rejected: `<button class="btn small ghost" data-act="back">↺ Move back to verify</button>`,
  }[o.status];

  return `<article class="ocard" data-id="${o.id}">
    <div class="ocard-top">
      <div class="otoken"><b>${esc(o.token)}</b><small>${o.token_day === today ? fmtTime(o.created_at) : fmtDay(o.token_day)}</small></div>
      <div class="who">
        <b>${esc(o.student_name)}</b><br>
        <small>Flat <b>${esc(o.flat)}</b> · <a href="tel:${esc(o.phone)}">${esc(o.phone)}</a></small><br>
        <span class="badge st-${o.status}">${STATUS[o.status]}</span>${o.fake ? `<span class="badge fake">FAKE</span>` : ""}${o.bank_verified ? `<span class="badge bank" title="${esc(o.bank_note || "")}">🏦 Bank confirmed</span>` : ""}
      </div>
      <div class="amt">${rupeesExact(o.total)}<br><small class="muted" style="font:400 12px Inter">${pages} pages</small></div>
    </div>
    ${o.status === "payment_review" || o.status === "rejected" ? payHTML(o) : `<div class="ocard-sec"><small class="muted">UTR</small> <span class="utr" style="font-size:14px">${esc(o.utr || "—")}</span></div>`}
    <div class="ocard-sec">${filesHTML}${o.notes ? `<div class="note">📝 ${esc(o.notes)}</div>` : ""}
      ${adjustInfo(o)}
</div>
    ${o.status === "rejected" && o.reject_reason ? `<div class="ocard-sec"><small class="muted">Rejected:</small> ${esc(o.reject_reason)}</div>` : ""}
    <div class="actions">${actions}</div>
  </article>`;
}

function payHTML(o) {
  const chips = checkChips(o);
  const red = (chips.match(/chip bad/g) || []).length;
  const risk = red ? `<div class="risk">⚠ ${red} red flag${red > 1 ? "s" : ""} — be extra careful. Only accept if ${rupeesExact(o.total)} really arrived.</div>` : "";
  return `${risk}<div class="ocard-sec paybox">
    ${o.shot_deleted ? `<div class="thumb" style="display:grid;place-items:center;font-size:11px">deleted</div>` : `<img class="thumb" data-shot="${esc(o.screenshot_path)}" data-act="shot" alt="screenshot">`}
    <div style="flex:1;min-width:0">
      <small class="muted">Find EXACTLY this amount in your UPI app / bank SMS:</small>
      <div class="find-amt">${findAmountHTML(o.total)}</div>
      ${o.utr ? `<div class="utr"><small class="muted" style="font:400 12px Inter">UTR</small> ${esc(o.utr)} <button class="btn small ghost" data-act="copy" title="Copy UTR">⧉</button></div>` : `<div class="utr"><small class="muted" style="font:400 12px Inter">No UTR on screenshot — match the amount</small></div>`}
      <div class="chips">${chips}</div>
    </div>
  </div>`;
}

function findAmountHTML(total) {
  const [r, p] = rupeesExact(total).split(".");
  return `${r}.<span class="p">${p}</span>`;
}

function checkChips(o) {
  const chips = [`<span class="chip good">✓ UTR not used before</span>`, `<span class="chip good">✓ Screenshot not reused</span>`];

  // another recent order with the very same amount? (rare, but then the paise can't tell them apart)
  const twin = orders.find((x) => x.id !== o.id && Number(x.total) === Number(o.total) &&
    ["payment_review", "queued"].includes(x.status) && Math.abs(new Date(x.created_at) - new Date(o.created_at)) < DAY);
  if (twin) chips.push(`<span class="chip meh">⚠ Same amount as ${esc(twin.token)} — match by UTR too</span>`);

  // what the student's phone found when reading the screenshot
  if (o.bank_note && !o.bank_verified) chips.unshift(`<span class="chip bad">🏦 ${esc(o.bank_note)}</span>`);
  const s = o.student_check;
  if (s && s.override) {
    const LABEL = { utr: "UTR doesn't match", amount: "amount", payee: "shop name", time: "payment time", date: "date", failed: "failed/pending", small: "small/forwarded image", status: "phone clock", patch: "edited patch", glyph: "edited digit", layout: "not a real receipt" };
    chips.push(`<span class="chip bad">✕ Student sent for MANUAL CHECK — problem: ${esc((s.missing || ["utr"]).map((m) => LABEL[m] || m).join(", "))}</span>`);
    if (s.utrSeen) chips.push(`<span class="chip bad">✕ Screenshot shows UTR ${esc(s.utrSeen)}, student typed ${esc(o.utr)}</span>`);
  }
  else if (s && s.unavailable) chips.push(`<span class="chip meh">Student's phone couldn't read screenshot</span>`);

  const c = o.auto_check;
  const chip = (cls, txt, tip) => `<span class="chip ${cls}"${tip ? ` title="${esc(tip)}"` : ""}>${txt}</span>`;
  if (!c || (!isChecked(o) && o.status === "payment_review")) chips.push(`<span class="chip"><span class="spinner" style="width:10px;height:10px"></span> checking screenshot…</span>`);
  else if (c.error) chips.push(`<span class="chip meh">Couldn't read screenshot</span> <button class="btn small ghost" data-act="recheck">retry</button>`);
  else {
    if (c.reusedBy) chips.push(chip("bad", `✕ Payment already used for ${esc(c.reusedBy)}`));
    if (c.utr) chips.push(chip("good", "✓ Exact UTR seen in screenshot"));
    else if (c.utrSeen) chips.push(chip("bad", `✕ Screenshot shows UTR ${esc(c.utrSeen)} — not ${esc(o.utr)}`));
    else if (o.utr) chips.push(chip("meh", "UTR not seen in screenshot"));
    if (c.amount && c.paiseUnsure) chips.push(chip("meh", `⚠ ₹${Math.floor(o.total)} seen — check the paise (${rupeesExact(o.total)}) in your UPI app`));
    else if (c.amount) chips.push(chip("good", `✓ ${rupeesExact(o.total)} seen`));
    else if (c.wrongAmounts && c.wrongAmounts.length) chips.push(chip("bad", `✕ Shows ${rupeesExact(c.wrongAmounts[0])}, not ${rupeesExact(o.total)}`));
    else chips.push(chip("meh", `${rupeesExact(o.total)} not seen`));
    if (c.demo) chips.push(chip("bad", `✕ Says "${esc(c.demo.toUpperCase())}"`));
    if (c.failed && !c.success) chips.push(chip("bad", "✕ says failed / pending"));
    else if (c.success) chips.push(chip("good", "✓ says successful"));

    // was it paid to THIS shop?
    if (c.payee === true) chips.push(chip("good", "✓ Paid to this shop"));
    else if (c.payee === false) chips.push(chip("bad", "✕ Shop name / UPI ID not in screenshot", "Could be a screenshot of money sent to someone else. Tip: set 'Name on UPI account' in Settings exactly as your bank shows it."));

    // payment time / date
    if (c.dateOld) chips.push(chip("bad", `✕ Old date in screenshot: ${esc(c.dateSeen)}`));
    if (c.timeOk === true) chips.push(chip("good", "✓ Payment time matches order"));
    else if (c.timeOk === false) chips.push(chip("meh", `⚠ Clock in screenshot (${esc((c.timeSeen || []).join(", "))}) looks off — the amount is what matters, check it in Paytm`));

    // the file itself
    if (c.ai) chips.push(chip("bad", `✕ AI image label found (${esc(c.ai)})`, "Hidden content-credential / AI tool label inside the file."));
    if (c.software) chips.push(chip("bad", `✕ Saved by editing app: ${esc(c.software)}`));
    if (c.type === "png") chips.push(chip("good", "✓ PNG screenshot"));
    else if (c.type === "jpeg") chips.push(chip("", "JPEG file", "Some phones (e.g. Xiaomi) save screenshots as JPEG. Editing apps and WhatsApp also turn images into JPEG."));
    else if (c.type) chips.push(chip("meh", `${esc(c.type.toUpperCase())} file`));
    if (c.tooSmall) chips.push(chip("bad", `✕ Too small ${c.w}×${c.h} — resized/forwarded`));
    else if (c.phoneShape === false) chips.push(chip("meh", `Unusual size ${c.w}×${c.h}`, "Real phone screenshots are tall (like 1080×2400). Cropped or made-up images often aren't."));

    // pixel checks: pasted patches / odd digits
    if (c.patches && c.patches.length) chips.push(chip("meh", `⚠ Check: possible edit near the ${esc(c.patches[0].what)}`, `A faint straight edge was found in the background next to the ${c.patches[0].what} (at x=${c.patches[0].x}, y=${c.patches[0].y}). Real screenshots don't have one. Zoom into the screenshot and look closely.`));
    if (c.glyphIssues && c.glyphIssues.length) chips.push(chip("meh", `⚠ Check ${esc(c.glyphIssues[0].what)}: ${esc(c.glyphIssues[0].why)}`, "In a real screenshot every digit of a number has the same size, line and colour."));
    if (c.v >= 6 && !(c.patches || []).length && !(c.glyphIssues || []).length) chips.push(chip("good", "✓ No edit marks found"));

    // the phone clock in the status bar
    if (c.statusOk === true) chips.push(chip("good", `✓ Phone clock ${esc(c.statusSeen)} fits`));
    else if (c.statusOk === false) chips.push(chip("meh", `⚠ Phone clock shows ${esc(c.statusSeen)} — old screenshot?`, "The status-bar clock in the screenshot is not close to the time the order was placed."));

    // looks like the UPI app's success screen?
    if (c.app && c.appMarks) chips.push(chip("good", `✓ Looks like ${esc(c.app)} success screen`));
    else if (c.app && c.appMarks === 0) chips.push(chip("meh", `⚠ Check: unusual ${esc(c.app)} receipt layout`, "Fake-payment / prank apps often miss details the real app always shows."));
    else if (c.layoutOk === false) chips.push(chip("meh", "⚠ Check: doesn't look like a success screen"));
  }
  const dev = o.student_check && o.student_check.dev;
  if (dev && dev.mobile && c && c.w && dev.w && Math.abs(dev.w - c.w) > 4 && Math.abs(dev.h - c.w) > 4) {
    chips.push(chip("meh", `Screenshot ${c.w} px wide, student's phone ${dev.w} px`, "The screenshot wasn't taken on the phone that placed the order (friend paid / forwarded / made elsewhere). Check the payment in your UPI app."));
  }
  if (o.shot_taken_at) {
    const mins = Math.round((new Date(o.created_at) - new Date(o.shot_taken_at)) / 60000);
    if (mins > 120) chips.push(`<span class="chip meh">Screenshot file is ${mins > 2880 ? Math.round(mins / 1440) + " days" : Math.round(mins / 60) + " h"} old</span>`);
  }
  return chips.join("");
}

function waLink(o) {
  const msg = `Hi ${o.student_name}, your print order ${o.token} is ready at ${settings ? settings.shop_name : "the shop"}. Please collect it.`;
  return `https://wa.me/91${o.phone}?text=${encodeURIComponent(msg)}`;
}

// ---------------- signed URLs & thumbnails ----------------
async function signedUrl(bucket, path, downloadName) {
  const key = bucket + "/" + path + (downloadName ? "#dl" : "");
  const hit = urlCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.url;
  const { data, error } = await sb.storage.from(bucket).createSignedUrl(path, 3600, downloadName ? { download: downloadName } : undefined);
  if (error) throw error;
  urlCache.set(key, { url: data.signedUrl, exp: Date.now() + 50 * 60000 });
  return data.signedUrl;
}

async function hydrateThumbs() {
  const imgs = $$("img[data-shot]").filter((i) => !i.src);
  if (!imgs.length) return;
  const need = imgs.map((i) => i.dataset.shot).filter((p) => !urlCache.has("payments/" + p) || urlCache.get("payments/" + p).exp < Date.now());
  if (need.length) {
    const { data } = await sb.storage.from("payments").createSignedUrls([...new Set(need)], 3600);
    (data || []).forEach((r) => { if (r.signedUrl) urlCache.set("payments/" + r.path, { url: r.signedUrl, exp: Date.now() + 50 * 60000 }); });
  }
  imgs.forEach((i) => { const c = urlCache.get("payments/" + i.dataset.shot); if (c) i.src = c.url; });
}

// ---------------- actions ----------------
async function onGridClick(e) {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const card = btn.closest(".ocard");
  const o = card && byId(card.dataset.id);
  if (!o) return;
  const act = btn.dataset.act;

  if (act === "adjust") return openAdjust(o);
  if (act === "dl") {
    const i = +btn.dataset.i, f = o.files[i];
    const name = `${o.token}_${i + 1}_${f.name}`.replace(/[\\/:*?"<>|]+/g, "_");
    try {
      const url = await signedUrl("prints", f.path, name); // server sends it as a download
      const a = document.createElement("a");
      a.href = url; a.download = name; a.rel = "noopener";
      document.body.appendChild(a); a.click(); a.remove();
      btn.textContent = "✓ Downloaded";
    } catch (err) { toast("Couldn't download: " + err.message, "error"); }
    return;
  }
  if (act === "open") {
    const i = +btn.dataset.i;
    const w = window.open("", `kgdoc-${o.id}-${i}`); // open first, inside the tap
    try {
      const url = await fileUrl(o, i);
      if (w) w.location = url; else location.href = url;
    } catch (err) { if (w) w.close(); toast("Couldn't open file: " + err.message, "error"); }
    return;
  }
  if (act === "shot") {
    $("#shotBig").src = btn.src;
    $("#shotModal").hidden = false;
    return;
  }
  if (act === "copy") {
    try { await navigator.clipboard.writeText(o.utr); toast("UTR copied", "ok", 1500); } catch (err) { toast(o.utr); }
    return;
  }
  if (act === "recheck") { ocrQueued.delete(o.id); upsertLocal({ ...o, auto_check: null }); return; }

  if (act === "verify") return openVerify(o);
  if (act === "job") return openAllDocs(o);
  if (act === "zip") return zipAllDocs(o, btn);

  if (act === "reject") return openReject(o);
  if (act === "ready") return setStatus(o, { status: "ready" }, `${o.token} is ready — student notified`);
  if (act === "collected") {
    const ok = await setStatus(o, { status: "collected" }, `${o.token} collected`);
    if (ok) deleteOrderFiles(ok);   // order done → remove its files right away
    return;
  }
  if (act === "back") {
    const prev = { queued: "payment_review", ready: "queued", collected: "ready", rejected: "payment_review" }[o.status];
    if (o.status === "collected" && o.files_deleted && !confirm("Files of this order are already deleted. Move back anyway?")) return;
    return setStatus(o, { status: prev, reject_reason: null, fake: false }, `${o.token} moved back`);
  }
}

async function setStatus(o, patch, msg) {
  const { data, error } = await sb.from("orders").update(patch).eq("id", o.id).select().single();
  if (error) { toast(error.message, "error"); return null; }
  upsert(data);
  toast(msg, "ok", 2500);
  return data;
}

function upsertLocal(o) { upsert(o); }

// ---------------- screenshot auto-check (free OCR in the browser) ----------------
const ocrQueue = [];
const ocrQueued = new Set();
let ocrBusy = false;

function queueAutoCheck(o) {
  if (ocrQueued.has(o.id) || o.shot_deleted) return;
  ocrQueued.add(o.id);
  ocrQueue.push(o.id);
  runOcr();
}

async function runOcr() {
  if (ocrBusy) return;
  ocrBusy = true;
  while (ocrQueue.length) {
    const o = byId(ocrQueue.shift());
    if (!o || isChecked(o) || o.status !== "payment_review") continue;
    try {
      const url = await signedUrl("payments", o.screenshot_path);
      const buf = await (await fetch(url)).arrayBuffer();
      const blob = new Blob([buf]);
      const [read, meta] = await Promise.all([KG.ocrImage(blob), KG.inspectImage(buf, blob)]);
      const j = KG.judgeScreenshot(read.text, meta, { utr: o.utr, total: o.total, settings, when: o.created_at, lines: read.lines, mainDigits: read.mainDigits, bigReads: read.bigReads, forensic: read.forensic, statusTime: read.statusTime });
      const result = { ...j, v: CHECK_VERSION, at: new Date().toISOString() };

      // Was any UTR in this screenshot already used by ANOTHER order? (reused payment)
      if (j.utrCandidates && j.utrCandidates.length) {
        const { data: others } = await sb.from("orders").select("token,utr").in("utr", j.utrCandidates.slice(0, 6)).neq("id", o.id).limit(1);
        if (others && others.length) {
          result.reusedBy = others[0].token;
          j.hard.unshift({ code: "reused", proof: true, fake: true, msg: `This payment (UTR ${others[0].utr}) was already used for order ${others[0].token}.` });
          result.hard = j.hard;
        }
      }

      // Safety net: CERTAIN cheating is rejected automatically as FAKE.
      // Anything less certain stays for the owner to check (shown as red flags),
      // so an honest student is never rejected just because the reader misread.
      const latest = byId(o.id);
      const proof = j.hard.filter((h) => h.proof);
      if (proof.length && latest && latest.status === "payment_review") {
        const { data: rej } = await sb.from("orders").update({
          auto_check: result, status: "rejected", fake: true,
          reject_reason: ("Auto-rejected: " + proof[0].msg).slice(0, 200),
        }).eq("id", o.id).eq("status", "payment_review").select().maybeSingle();
        if (rej) {
          upsert(rej);
          toast(`${o.token} auto-rejected as FAKE: ${proof[0].msg}`, "error", 9000);
          continue;
        }
      }
      const { data: saved } = await sb.from("orders").update({ auto_check: result }).eq("id", o.id).select().single();
      upsert(saved || { ...o, auto_check: result });
    } catch (err) {
      console.warn("auto-check failed", err);
      upsertLocal({ ...o, auto_check: { error: true } });
    }
  }
  ocrBusy = false;
}

const CHECK_VERSION = 6;
function isChecked(o) { return !!o.auto_check && (o.auto_check.error || o.auto_check.v === CHECK_VERSION); }

// ---------------- storage cleanup (keeps free 1 GB from filling up) ----------------
// Order finished → delete its print files AND its payment screenshot straight away.
// The payment's fingerprint (UTR, hash, amount+time) stays in the database, so
// reuse protection still works without keeping the image.
async function deleteOrderFiles(o) {
  const patch = {};
  if (!o.files_deleted && (o.files || []).length) {
    const paths = o.files.map((f) => f.path).filter(Boolean);
    const { error } = await sb.storage.from("prints").remove(paths);
    if (!error) patch.files_deleted = true;
  }
  if (!o.shot_deleted && o.screenshot_path) {
    const { error } = await sb.storage.from("payments").remove([o.screenshot_path]);
    if (!error) patch.shot_deleted = true;
  }
  if (Object.keys(patch).length) {
    const { data } = await sb.from("orders").update(patch).eq("id", o.id).select().single();
    if (data) upsert(data);
  }
}

async function cleanup(manual) {
  if (manual) toast("Cleaning up old files…", "info", 3000);
  let total = 0, err = null;
  // loop in batches so a big backlog is cleared in one go, not 200 at a time
  for (let pass = 0; pass < 40; pass++) {
    const cutoff = new Date(Date.now() - CLEANUP_AFTER_DAYS * DAY).toISOString();
    const nowIso = new Date().toISOString();
    const [a, b] = await Promise.all([
      // print files: NEVER while an order is waiting or accepted-not-printed.
      // Deleted only when Collected, 6 h after a rejection, or if printed (Ready)
      // but not collected for 7 days. The order record itself is never deleted.
      sb.from("orders").select("id,files").eq("files_deleted", false)
        .or(`status.eq.collected,and(status.eq.rejected,updated_at.lt."${hoursAgo(6)}"),and(status.eq.ready,updated_at.lt."${hoursAgo(READY_KEEP_DAYS * 24)}")`).limit(500),
      // payment screenshots: kept while the order is active; removed 2 days after it is Collected / Rejected
      // collected: screenshot removed now (payment done); rejected: after 2 days (dispute window)
      sb.from("orders").select("id,screenshot_path,status").eq("shot_deleted", false)
        .or(`status.eq.collected,and(status.eq.rejected,updated_at.lt."${cutoff}")`).limit(500),
    ]);
    if (a.error || b.error) { err = a.error || b.error; break; }
    let did = 0;
    if (a.data.length) {
      const paths = a.data.flatMap((o) => (o.files || []).map((f) => f.path)).filter(Boolean);
      if (paths.length) {
        const { error } = await sb.storage.from("prints").remove(paths);
        if (error) { err = error; break; }
      }
      await sb.from("orders").update({ files_deleted: true }).in("id", a.data.map((o) => o.id));
      total += paths.length; did += a.data.length;
    }
    if (b.data.length) {
      const paths = b.data.map((o) => o.screenshot_path).filter(Boolean);
      if (paths.length) {
        const { error } = await sb.storage.from("payments").remove(paths);
        if (error) { err = error; break; }
      }
      await sb.from("orders").update({ shot_deleted: true }).in("id", b.data.map((o) => o.id));
      total += paths.length; did += b.data.length;
    }
    if (!did) break;   // nothing left to clean
  }
  if (manual) {
    if (err) toast("Cleanup error: " + err.message, "error", 7000);
    else toast(total ? `Cleaned up ${total} old file(s) ✓` : "Nothing to clean up", "ok");
  }
  if (total) loadOrders();
}

// ================= KG Print — student page =================
const { sb, $, $$, esc, rupees, rupeesExact, linePrice, STATUS, toast, fmtTime, fmtDay } = KG;

const KINDS = {
  pdf: ["pdf"],
  image: ["jpg", "jpeg", "png", "webp"],
  docx: ["docx"],
  doc: ["doc"],
};
const KIND_LABEL = { pdf: "PDF", image: "IMG", docx: "DOCX", doc: "DOC" };
const MAX_FILE = 25 * 1024 * 1024;
const MAX_SHOT = 8 * 1024 * 1024;
const MAX_FILES = 20;
const MAX_ORDER = 60 * 1024 * 1024; // all files of one order together

let user = null;
let settings = null;
let items = [];          // files the student added
let myOrders = [];
let ordersChannel = null;
let lastQrText = "";
let blocked = false;
let shotFile = null;     // in-memory copy of the payment screenshot
let shotOcr = null;      // { file, promise, text, error }
let ocrFails = 0;        // how many times the UTR wasn't found in the screenshot

// ---- unique paise: a random 1–99 paise added to every order so the owner can
// find this exact payment in his UPI app. Kept on this device until the order
// is placed, so it doesn't change if the student reloads after paying.
let memPaise = null; // fallback when the browser blocks storage
function newPaise() {
  const used = new Set((myOrders || []).filter((o) => Date.now() - new Date(o.created_at) < 2 * 864e5).map((o) => o.paise));
  let p;
  do { p = 1 + Math.floor(Math.random() * 99); } while (used.has(p) && used.size < 90);
  memPaise = { p, t: Date.now() };
  localStorageSet("kg_paise", JSON.stringify(memPaise));
  return p;
}
function getPaise() {
  let rec = null;
  try { rec = JSON.parse(localStorageGet("kg_paise") || "null"); } catch (e) { rec = null; }
  rec = rec || memPaise;
  const fresh = rec && rec.p >= 1 && rec.p <= 99 && Date.now() - rec.t < 30 * 60000;
  // paying right now? keep the amount they're paying, even if it's a bit older
  if (rec && rec.p >= 1 && rec.p <= 99 && (fresh || payingSince)) return rec.p;
  return newPaise();
}
// new amount if the stored paise were already used by one of my orders
function checkPaiseNotReused() {
  let rec = null;
  try { rec = JSON.parse(localStorageGet("kg_paise") || "null"); } catch (e) { rec = null; }
  if (rec && (myOrders || []).some((o) => o.paise === rec.p && new Date(o.created_at).getTime() >= rec.t - 60000)) {
    newPaise();
    updateTotals();
  }
}
function resetPaise() { memPaise = null; try { localStorage.removeItem("kg_paise"); } catch (e) { /* ignore */ } }

// ================= unfinished order: saved on this phone =================
// Kept in the browser's own storage (IndexedDB), so a refresh — or the phone
// closing the browser while the student pays in Paytm — doesn't lose anything.
const DRAFT_KEY = "current";
function draftDb() {
  return new Promise((res, rej) => {
    try {
      const r = indexedDB.open("kgprint", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("draft");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  });
}
async function draftOp(mode, fn) {
  const db = await draftDb();
  return new Promise((res, rej) => {
    const tx = db.transaction("draft", mode);
    const req = fn(tx.objectStore("draft"));
    tx.oncomplete = () => { res(req && req.result); db.close(); };
    tx.onerror = () => { rej(tx.error); db.close(); };
  });
}
let draftTimer = null, restoring = false;
// iPhones (Safari/WebKit) can lose File objects kept in browser storage ("The object
// can not be found here"), so drafts keep the file's BYTES. Read once per file.
const bytesCache = new WeakMap();
async function bytesOf(file) {
  if (!file) return null;
  if (bytesCache.has(file)) return bytesCache.get(file);
  try { const b = await file.arrayBuffer(); bytesCache.set(file, b); return b; } catch (e) { return null; }
}
async function readable(file) {
  try { await file.slice(0, 16).arrayBuffer(); return true; } catch (e) { return false; }
}
function fileFromDraft(x) {
  if (x && x.data) return new File([x.data], x.name || "file", { type: x.type || "", lastModified: x.lastModified || Date.now() });
  return x && x.file ? x.file : null;   // drafts saved by an older version
}
function saveDraft() {
  if (restoring || !user) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(async () => {
    try {
      if (!items.length && !shotFile && !$("#fUtr").value && !$("#fNotes").value) return clearDraft();
      const d = {
        user: user.id, savedAt: Date.now(),
        items: (await Promise.all(items.filter((i) => !i.loading).map(async (i) => ({
          id: i.id, data: await bytesOf(i.file), type: i.file.type, name: i.name, kind: i.kind, pages: i.pages, total: i.total,
          range: i.range, rangeMode: i.rangeMode, pagesSource: i.pagesSource, minPages: i.minPages || 0,
          copies: i.copies, color: i.color, double: i.double && !i.color,
        })))).filter((x) => x.data),
        shot: shotFile ? { data: await bytesOf(shotFile), type: shotFile.type, name: shotFile.name, lastModified: shotFile.lastModified } : null,
        utr: $("#fUtr").value, utrAuto: $("#fUtr").dataset.auto || "0",
        notes: $("#fNotes").value,
        payingSince, qrSaved,
      };
      await draftOp("readwrite", (st) => st.put(d, DRAFT_KEY));
    } catch (e) { /* storage blocked/full — the page still works */ }
  }, 400);
}
async function clearDraft() {
  clearTimeout(draftTimer);
  try { await draftOp("readwrite", (st) => st.delete(DRAFT_KEY)); } catch (e) { /* ignore */ }
}
async function restoreDraft() {
  let d = null;
  try { d = await draftOp("readonly", (st) => st.get(DRAFT_KEY)); } catch (e) { return; }
  if (!d || d.user !== user.id || Date.now() - d.savedAt > 2 * 864e5) { if (d) clearDraft(); return; }
  if (items.length || shotFile) return; // already working on something
  restoring = true;
  try {
    const restored = [];
    let lost = 0;
    for (const x of d.items || []) {
      if (x.kind === "docx" || x.kind === "doc") continue;
      const f = fileFromDraft(x);
      if (f && await readable(f)) { const { data, ...rest } = x; restored.push({ ...rest, file: f, loading: false, rangeErr: "" }); }
      else lost++;
    }
    items = restored;
    if (lost) toast(`${lost} file${lost > 1 ? "s" : ""} from your unfinished order couldn't be restored — please add ${lost > 1 ? "them" : "it"} again.`, "warn", 8000);
    items.forEach(applyRange);
    renderItems();
    $("#fNotes").value = d.notes || "";
    $("#fUtr").value = d.utr || "";
    $("#fUtr").dataset.auto = d.utrAuto || "0";
    payingSince = d.payingSince || 0;
    qrSaved = !!d.qrSaved;
    if (qrSaved) { $("#qrSavedNote").innerHTML = "✓ QR saved to your phone. Now open your UPI app (step 2)."; $("#qrSavedNote").classList.add("qr-saved"); }
    const shot = d.shot ? (d.shot.data ? fileFromDraft(d.shot) : d.shot) : null;
    if (shot && await readable(shot)) {
      shotFile = shot;
      const img = $("#shotPreview");
      img.src = URL.createObjectURL(shot);
      img.hidden = false;
      $("#utrHint").textContent = "Screenshot restored — checking it again…";
      startShotOcr(shot);
    } else if (d.shot) {
      toast("Your payment screenshot couldn't be restored — please upload it again.", "warn", 8000);
    }
    if (items.length || shotFile) {
      toast("Restored your unfinished order ✓", "ok", 4000);
      // they had gone to pay → take them to the last step
      if (payingSince && Date.now() - payingSince < 30 * 60000) { leftForPayment = true; setTimeout(welcomeBack, 400); }
    }
  } finally {
    restoring = false;
  }
}

init();

async function init() {
  if (!KG.configured) {
    $("#setupNeeded").innerHTML = KG.setupNeededHTML();
    $("#setupNeeded").hidden = false;
    return;
  }
  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }
  wireStaticEvents();
  await loadSettings();

  const { data } = await sb.auth.getSession();
  user = data.session?.user || null;
  render();
  sb.auth.onAuthStateChange((_evt, session) => {
    const u = session?.user || null;
    if ((u && u.id) !== (user && user.id)) { user = u; render(); }
  });
}

// ---------------- settings ----------------
async function loadSettings() {
  const { data, error } = await sb.from("settings").select("*").eq("id", 1).single();
  if (error) { toast("Couldn't load shop settings: " + error.message, "error"); return; }
  applySettings(data);
  sb.channel("settings-public")
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "settings" }, (p) => applySettings(p.new))
    .subscribe();
}
function applySettings(s) {
  settings = s;
  $("#shopName").textContent = s.shop_name;
  document.title = s.shop_name + " — Skip the xerox queue";
  $("#notice").hidden = !s.notice;
  $("#notice").textContent = s.notice || "";
  showOpenState();
  renderItems();
}
// open / closed banner
function showOpenState() {
  if (!settings) return;
  const st = KG.shopState(settings);
  const b = $("#closedBanner");
  b.hidden = st.open;
  if (!st.open) {
    b.innerHTML = `<b>Shop is closed right now.</b> You can't place new orders until the owner opens it.`;
  }
  $("#submitBtn").disabled = !st.open || blocked;
}

// ---------------- auth / layout ----------------
function render() {
  document.getElementById("splash")?.classList.add("hide");
  $("#signedOut").hidden = !!user;
  $("#signedIn").hidden = !user;
  $("#botnav").hidden = !user;
  const box = $("#userBox");
  if (!user) { box.innerHTML = ""; return; }
  const meta = user.user_metadata || {};
  box.innerHTML = `<div class="userchip">
      ${meta.avatar_url ? `<img src="${esc(meta.avatar_url)}" alt="" referrerpolicy="no-referrer">` : ""}
      <span class="name">${esc(meta.full_name || user.email)}</span>
      <button class="btn small" id="logoutBtn">Logout</button></div>`;
  $("#logoutBtn").onclick = async () => { await clearDraft(); KG.signOut(); };

  // prefill details (remembered on this device)
  const saved = JSON.parse(localStorageGet("kg_details") || "{}");
  $("#fName").value = saved.name || meta.full_name || "";
  $("#fPhone").value = saved.phone || "";
  $("#fFlat").value = saved.flat || "";

  checkBlocked();
  loadMyOrders();
  restoreDraft();
}

async function checkBlocked() {
  const { data } = await sb.from("blocked_users").select("user_id").eq("user_id", user.id).maybeSingle();
  blocked = !!data;
  $("#blockedBanner").hidden = !blocked;
  $("#submitBtn").disabled = blocked || !KG.shopState(settings).open;
}

function localStorageGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

function wireStaticEvents() {
  $("#googleBtn").onclick = KG.signInWithGoogle;

  $$(".tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

  // bottom navigation (phones)
  $$(".botnav button").forEach((b) => (b.onclick = () => {
    const t = b.dataset.bnav;
    if (t === "help") { $("#helpModal").hidden = false; return; }
    showTab(t);
  }));
  const hc = $("#helpClose"); if (hc) hc.onclick = () => { $("#helpModal").hidden = true; };

  const dz = $("#dropzone");
  $("#fileInput").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); }));
  dz.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));

  const list = $("#fileList");
  list.addEventListener("input", onItemInput);
  // after typing pages, show the value actually used (never below the counted pages)
  list.addEventListener("change", (e) => { if (e.target.dataset && e.target.dataset.f === "pages") renderItems(); });
  list.addEventListener("click", onItemClick);

  $("#fPhone").addEventListener("input", (e) => {
    let d = e.target.value.replace(/\D/g, "");
    if (d.length > 10 && (d.startsWith("91") || d.startsWith("0"))) d = d.slice(-10); // +91 / 0 prefix
    e.target.value = d.slice(0, 10);
  });
  $("#fUtr").addEventListener("input", (e) => {
    e.target.dataset.auto = "0"; // the student typed it themselves
    e.target.value = e.target.value.replace(/\D/g, "").slice(0, 12);
    showShotStatus();
    saveDraft();
  });
  $("#fShot").onchange = async (e) => {
    const picked = e.target.files[0];
    const img = $("#shotPreview");
    ocrFails = 0;
    $("#overrideBox").hidden = true;
    $("#fOverride").checked = false;
    shotFile = null;
    if (!picked) { img.hidden = true; shotOcr = null; showShotStatus(); return; }
    let f;
    try { f = await keepInMemory(picked); }
    catch (err) { e.target.value = ""; img.hidden = true; shotOcr = null; showShotStatus(); return toast("Couldn't read that screenshot. Please select it again.", "error", 6000); }
    shotFile = f;
    saveDraft();
    img.src = URL.createObjectURL(f);
    img.hidden = false;
    startShotOcr(f);
  };
  $("#copyUpi").onclick = async () => {
    try { await navigator.clipboard.writeText(settings.upi_id); toast("UPI ID copied", "ok", 2000); }
    catch (e) { toast(settings.upi_id); }
    startPaying();
  };
  const onSave = () => {
    saveQr();
    qrSaved = true;
    $("#qrSavedNote").innerHTML = "✓ QR saved to your phone. Now open your UPI app (step 2).";
    $("#qrSavedNote").classList.add("qr-saved");
  };
  $("#saveQr").onclick = onSave;
  $("#saveQrBig").onclick = onSave;
  $$(".app-btn").forEach((btn) => (btn.onclick = () => openUpiApp(btn.dataset.app)));
  $("#copyAmt").onclick = async () => {
    const v = orderTotal().toFixed(2);
    try { await navigator.clipboard.writeText(v); toast(`Amount ${v} copied`, "ok", 2000); } catch (e) { toast(v); }
    startPaying();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (payingSince) leftForPayment = true; return; }
    if (leftForPayment) welcomeBack();
  });
  window.addEventListener("focus", () => { if (leftForPayment) welcomeBack(); });
  $("#orderForm").onsubmit = submitOrder;
  $("#fNotes").addEventListener("input", saveDraft);

  $("#successClose").onclick = () => { $("#successModal").hidden = true; showTab("orders"); };
  $("#notifyBtn").onclick = async () => {
    KG.unlockAudio();
    const ok = await KG.askNotify();
    toast(ok ? "We'll notify you when it's ready (keep this page open)." : "Notifications are blocked — just check My orders.", ok ? "ok" : "warn");
    $("#successModal").hidden = true;
    showTab("orders");
  };
}

function showTab(name) {
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".botnav button").forEach((b) => b.classList.toggle("active", b.dataset.bnav === name));
  $("#tab-new").hidden = name !== "new";
  $("#tab-orders").hidden = name !== "orders";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------------- files ----------------
function kindOf(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  return Object.keys(KINDS).find((k) => KINDS[k].includes(ext)) || null;
}

function addFiles(fileList) {
  KG.warmOcr(); // start loading the screenshot reader now
  $("#wordHint").hidden = true;   // shown again below if this batch has a Word file
  for (const file of Array.from(fileList || [])) {
    if (items.length >= MAX_FILES) { toast(`Max ${MAX_FILES} files per order`, "warn"); break; }
    const kind = kindOf(file.name);
    if (/\.(docx?|odt|rtf|pptx?|xlsx?)$/i.test(file.name)) {
      wordRefused(file.name);
      continue;
    }
    if (!kind || kind === "docx" || kind === "doc") { toast(`${file.name}: only PDF files or photos can be printed`, "error", 6000); continue; }
    if (file.size > MAX_FILE) { toast(`${file.name} is bigger than 25 MB`, "error"); continue; }
    if (file.size === 0) { toast(`${file.name} is empty`, "error"); continue; }
    if (items.reduce((a, x) => a + x.file.size, 0) + file.size > MAX_ORDER) { toast(`${file.name}: one order can be at most 60 MB in total. Send the rest as a second order.`, "error", 7000); continue; }
    const it = {
      id: crypto.randomUUID(), file, name: file.name, kind,
      pages: 1, total: 1, range: "", rangeMode: "all", rangeErr: "", pagesSource: kind === "image" ? "auto" : "manual",
      copies: 1, color: kind === "image", double: false, bindType: "none",
      loading: true,
    };
    items.push(it);
    // Copy the file into memory NOW. On phones, the browser loses access to picked
    // files after you switch apps (e.g. to Paytm to pay), so we never read it again later.
    keepInMemory(file)
      .then((copy) => { it.file = copy; return it.kind === "image" ? shrinkPhoto(copy).then((f) => { it.file = f; it.name = f.name; }) : it.kind === "pdf" || it.kind === "docx" || it.kind === "doc" ? countPages(it) : null; })
      .catch(() => {
        items = items.filter((x) => x !== it);
        toast(`Couldn't read ${file.name}. Please select it again.`, "error", 6000);
      })
      .finally(() => { it.loading = false; renderItems(); });
  }
  renderItems();
}

// Big phone photos (4–8 MB) are made smaller before upload: max 3000 px on the long
// side (≈ 250 dpi on A4 — still sharp in print) as a high-quality JPEG. Faster upload
// for the student, and much less of the free storage / download quota used.
async function shrinkPhoto(file) {
  if (file.size < 1.5 * 1024 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 3000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); // transparent PNG → white paper
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close && bmp.close();
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
    if (!blob || blob.size > file.size * 0.85) return file; // not worth it
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
  } catch (e) { return file; } // a format the browser can't open (e.g. HEIC) — send as it is
}

async function keepInMemory(file) {
  const buf = await file.arrayBuffer();
  return new File([buf], file.name, { type: file.type, lastModified: file.lastModified });
}

// Word / other documents are not accepted: page counts and layout are only exact in PDF.
function wordRefused(name) {
  const box = $("#wordHint");
  box.innerHTML = `✕ <b>${esc(name)}</b> is a Word/Office file. <b>Only PDF files are accepted</b> (so the pages and price are exact). Convert it to PDF and upload the PDF:<br>
    • <b>Word (laptop):</b> File → Save As → choose <b>PDF</b><br>
    • <b>Word / WPS (phone):</b> ⋮ / File → Export or Save as → <b>PDF</b><br>
    • <b>Google Docs:</b> File → Download → <b>PDF</b>`;
  box.hidden = false;
  box.scrollIntoView({ behavior: "smooth", block: "center" });
  toast(`${name}: please convert it to PDF and upload the PDF.`, "error", 8000);
}

async function countPages(it) {
  try {
    const buf = await it.file.arrayBuffer();
    if (it.kind === "pdf") {
      const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
      it.total = pdf.numPages;
      it.pagesSource = "auto";
      pdf.destroy();
    } else if (it.kind === "docx") {
      // Word saves its own page count in the file (docProps/app.xml) every time it is
      // saved — the same number Word shows at the bottom ("Page 1 of 21"). That is the
      // count the shop sees when it opens the file, so we use exactly that.
      const zip = await JSZip.loadAsync(buf);
      const app = zip.file("docProps/app.xml") ? await zip.file("docProps/app.xml").async("string") : "";
      const saved = +((app.match(/<Pages>(\d+)<\/Pages>/) || [])[1] || 0);
      if (saved > 0 && saved <= 2000) { it.total = saved; it.pagesSource = "word"; }
      else it.pagesSource = "manual";        // no count saved → must be uploaded as PDF
    } else if (it.kind === "doc") {
      const n = (() => { try { return docPageCount(buf); } catch (e) { return 0; } })();
      if (n > 0 && n <= 2000) { it.total = n; it.pagesSource = "word"; }
      else it.pagesSource = "manual";
    }
    applyRange(it);
  } catch (e) {
    it.pagesSource = "manual";
    toast(`Couldn't count pages in ${it.name}. Please save it as PDF and upload the PDF.`, "warn", 7000);
  }
}

// Page count saved inside an old Word .doc file (OLE "SummaryInformation", property 14).
// Page count stored inside an old Word .doc (OLE "SummaryInformation", property 14).
function docPageCount(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf);
  if (v.getUint32(0, true) !== 0xE011CFD0 || v.getUint32(4, true) !== 0xE11AB1A1) return 0;
  const secSize = 1 << v.getUint16(30, true), miniSize = 1 << v.getUint16(32, true);
  const nFat = v.getUint32(44, true), dirStart = v.getUint32(48, true), miniCut = v.getUint32(56, true);
  const miniFatStart = v.getUint32(60, true), difStart = v.getUint32(68, true), nDif = v.getUint32(72, true);
  const off = (s) => 512 + s * secSize;
  const difat = [];
  for (let i = 0; i < 109 && difat.length < nFat; i++) difat.push(v.getUint32(76 + i * 4, true));
  let d = difStart;
  for (let k = 0; k < nDif && d < 0xFFFFFFFA && difat.length < nFat; k++) {
    for (let i = 0; i < secSize / 4 - 1 && difat.length < nFat; i++) difat.push(v.getUint32(off(d) + i * 4, true));
    d = v.getUint32(off(d) + secSize - 4, true);
  }
  const fat = [];
  for (const s of difat) for (let i = 0; i < secSize / 4; i++) fat.push(v.getUint32(off(s) + i * 4, true));
  const chain = (s, max = 100000) => { const out = []; while (s < 0xFFFFFFFA && out.length < max) { out.push(s); s = fat[s]; } return out; };
  const read = (s, size) => { const out = new Uint8Array(size); let p = 0; for (const c of chain(s)) { const n = Math.min(secSize, size - p); if (n <= 0) break; out.set(u8.subarray(off(c), off(c) + n), p); p += n; } return out; };
  // directory
  let root = null, sum = null;
  for (const ds of chain(dirStart)) for (let e = 0; e < secSize / 128; e++) {
    const o = off(ds) + e * 128, nl = v.getUint16(o + 64, true);
    if (nl < 2) continue;
    let name = ""; for (let i = 0; i < nl / 2 - 1; i++) name += String.fromCharCode(v.getUint16(o + i * 2, true));
    const ent = { start: v.getUint32(o + 116, true), size: v.getUint32(o + 120, true), type: u8[o + 66] };
    if (ent.type === 5) root = ent;
    if (name === "\u0005SummaryInformation") sum = ent;
  }
  if (!sum) return 0;
  let data;
  if (sum.size < miniCut) {
    const mini = read(root.start, root.size);
    const mfat = []; for (const c of chain(miniFatStart)) for (let i = 0; i < secSize / 4; i++) mfat.push(v.getUint32(off(c) + i * 4, true));
    data = new Uint8Array(sum.size); let p = 0, s = sum.start;
    while (s < 0xFFFFFFFA && p < sum.size) { const n = Math.min(miniSize, sum.size - p); data.set(mini.subarray(s * miniSize, s * miniSize + n), p); p += n; s = mfat[s]; }
  } else data = read(sum.start, sum.size);
  const pv = new DataView(data.buffer);
  const secOff = pv.getUint32(44, true);
  const nProps = pv.getUint32(secOff + 4, true);
  for (let i = 0; i < nProps; i++) {
    const id = pv.getUint32(secOff + 8 + i * 8, true), po = pv.getUint32(secOff + 12 + i * 8, true);
    if (id === 14 && pv.getUint16(secOff + po, true) === 3) return pv.getInt32(secOff + po + 4, true);
  }
  return 0;
}

// "1-5, 8, 10-12" → number of pages, checked against the document's page count
function parseRange(text, total) {
  const parts = String(text || "").replace(/\s+/g, "").split(",").filter(Boolean);
  if (!parts.length) return { error: "Type the pages, e.g. 1-5, 8" };
  const seen = new Set();
  for (const p of parts) {
    const m = p.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return { error: `"${p}" isn't a page or range (use like 1-5, 8)` };
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b < a) return { error: `"${p}" isn't valid` };
    if (b > total) return { error: `This file has only ${total} page${total > 1 ? "s" : ""}` };
    for (let i = a; i <= b; i++) seen.add(i);
  }
  return { pages: seen.size };
}
function applyRange(it) {
  it.rangeErr = "";
  if (it.kind === "image" || it.rangeMode !== "custom") { it.pages = it.total; return; }
  const r = parseRange(it.range, it.total);
  if (r.error) { it.rangeErr = r.error; it.pages = it.total; } else it.pages = r.pages;
}

function pagesNote(it) {
  if (it.loading) return `<span class="spinner"></span> counting pages…`;
  if (it.kind === "image") return "Photo · 1 page per copy";
  if (it.pagesSource === "auto") return `${it.total} page${it.total > 1 ? "s" : ""} (counted)`;
  if (it.pagesSource === "word") return `${it.total} page${it.total > 1 ? "s" : ""} (Word's own page count)`;
  return `<span class="warn">✕ This file has no page count saved in it. Open it in Word or WPS, press Save (Ctrl+S) and upload it again — or upload it as PDF.</span>`;
}

function renderItems() {
  const list = $("#fileList");
  if (!list) return;
  list.innerHTML = items.map((it) => {
    const locked = true; // page counts are never typed by students — PDF/photo counted exactly, Word counted by layout
    return `<div class="file" data-id="${it.id}">
      <div class="file-head">
        <span class="ficon ${it.kind}">${KIND_LABEL[it.kind]}</span>
        <div class="fname"><div title="${esc(it.name)}">${esc(it.name)}</div><small>${pagesNote(it)}</small></div>
        <button type="button" class="icon-btn" data-act="remove" aria-label="Remove">✕</button>
      </div>
      <div class="file-opts">
        <label>${it.kind === "image" ? "Pages" : "Total pages"}<input type="number" min="${it.minPages || 1}" max="2000" data-f="pages" value="${it.total}" ${locked || it.loading ? "readonly" : ""}></label>
        <label>Copies<input type="number" min="1" max="100" data-f="copies" value="${it.copies}"></label>
        <div><div class="seg" data-f="color">
          <button type="button" data-v="0" class="${!it.color ? "on" : ""}">B/W</button>
          <button type="button" data-v="1" class="${it.color ? "on" : ""}">Colour</button></div></div>
        <div><div class="seg" data-f="double">
          <button type="button" data-v="0" class="${!it.double ? "on" : ""}">1-side</button>
          ${it.color ? "" : `<button type="button" data-v="1" class="${it.double ? "on" : ""}">2-side</button>`}</div>
          ${it.color ? `<small class="muted" style="display:block;font-size:11px;margin-top:2px">Colour is 1-side only</small>` : ""}</div>
        <div class="fprice" data-price></div>
      </div>
      ${settings && (settings.bind_price > 0 || settings.spiral_price > 0) && !it.loading ? `<div class="bind-row">
        <span class="range-label">Binding</span>
        <div class="seg" data-f="bindType">
          <button type="button" data-v="none" class="${!it.bindType || it.bindType === "none" ? "on" : ""}">None</button>
          ${settings.bind_price > 0 ? `<button type="button" data-v="soft" class="${it.bindType === "soft" ? "on" : ""}">Soft +${rupees(settings.bind_price)}</button>` : ""}
          ${settings.spiral_price > 0 ? `<button type="button" data-v="spiral" class="${it.bindType === "spiral" ? "on" : ""}">Spiral +${rupees(settings.spiral_price)}</button>` : ""}
        </div>
        <small class="muted" style="font-size:11px;width:100%">per copy</small>
      </div>` : ""}
      ${it.kind === "image" || it.loading ? "" : `<div class="range-row">
        <span class="range-label">Print</span>
        <div class="seg" data-f="rangeMode">
          <button type="button" data-v="all" class="${it.rangeMode !== "custom" ? "on" : ""}">All pages</button>
          <button type="button" data-v="custom" class="${it.rangeMode === "custom" ? "on" : ""}">Only some pages</button></div>
        ${it.rangeMode === "custom" ? `<input type="text" class="range-in" data-f="range" value="${esc(it.range)}" placeholder="e.g. 1-5, 8" inputmode="text">
          <small class="range-msg ${it.rangeErr ? "err" : ""}" data-rangemsg>${it.rangeErr ? esc(it.rangeErr) : it.range ? `${it.pages} of ${it.total} pages` : ""}</small>` : ""}
      </div>`}
    </div>`;
  }).join("");
  // (Word files are no longer accepted — #wordHint now only shows the "convert to PDF" message)
  updateTotals();
}

function onItemInput(e) {
  const el = e.target;
  const row = el.closest(".file");
  if (!row || !el.dataset.f) return;
  const it = items.find((i) => i.id === row.dataset.id);
  const n = parseInt(el.value, 10);
  if (el.dataset.f === "pages") { it.total = Math.min(2000, Math.max(it.minPages || 1, n || 1)); applyRange(it); }
  if (el.dataset.f === "copies") it.copies = Math.min(100, Math.max(1, n || 1));
  if (el.dataset.f === "range") {
    it.range = el.value;
    applyRange(it);
    const msg = row.querySelector("[data-rangemsg]");
    if (msg) { msg.textContent = it.rangeErr || (it.range ? `${it.pages} of ${it.total} pages` : ""); msg.classList.toggle("err", !!it.rangeErr); }
  }
  updateTotals();
}

function onItemClick(e) {
  const row = e.target.closest(".file");
  if (!row) return;
  const it = items.find((i) => i.id === row.dataset.id);
  if (e.target.closest("[data-act=remove]")) {
    items = items.filter((i) => i !== it);
    renderItems();
    return;
  }
  const btn = e.target.closest(".seg button");
  if (btn) {
    const f = btn.parentElement.dataset.f;
    if (f === "rangeMode") { it.rangeMode = btn.dataset.v; applyRange(it); }
    else if (f === "bindType") it.bindType = btn.dataset.v;
    else it[f] = btn.dataset.v === "1";
    if (it.color) it.double = false; // colour prints are single-side only
    renderItems();
    if (f === "rangeMode" && it.rangeMode === "custom") { const inp = $(`.file[data-id="${it.id}"] .range-in`); inp && inp.focus(); }
  }
}

function bindRate(it) {
  if (!settings) return 0;
  return Number(it.bindType === "soft" ? settings.bind_price : it.bindType === "spiral" ? settings.spiral_price : 0) || 0;
}
function bindAmt(it) {
  return Math.round(bindRate(it) * it.copies * 100) / 100;
}
function bindTotal() {
  return Math.round(items.reduce((s, it) => s + bindAmt(it), 0) * 100) / 100;
}
function bindBreakdown() {
  let soft = 0, spiral = 0;
  items.forEach((it) => {
    if (it.bindType === "soft") soft += bindAmt(it);
    else if (it.bindType === "spiral") spiral += bindAmt(it);
  });
  return { soft: Math.round(soft * 100) / 100, spiral: Math.round(spiral * 100) / 100 };
}
function baseTotal() {
  if (!settings) return 0;
  const files = items.reduce((sum, it) => sum + linePrice(settings, it), 0);
  return Math.round((files + bindTotal()) * 100) / 100;
}
// paise part of the order (0–99), e.g. ₹64.50 → 50
function printCents() {
  const b = baseTotal();
  return Math.round((b - Math.floor(b)) * 100);
}
// The amount to pay = whole rupees of the order + a unique paise tail, kept
// INSIDE the same rupee (never adds a whole rupee) and never below the order.
function effectivePaise() {
  const seed = getPaise();
  const lo = Math.max(1, printCents());
  const span = 100 - lo;
  return span <= 0 ? lo : lo + ((seed - 1) % span);
}
function orderTotal() {
  return Math.round((Math.floor(baseTotal()) + effectivePaise() / 100) * 100) / 100;
}

function updateTotals() {
  saveDraft();
  if (!settings) return;
  $$("#fileList .file").forEach((row) => {
    const it = items.find((i) => i.id === row.dataset.id);
    if (it) row.querySelector("[data-price]").textContent = rupees(linePrice(settings, it));
  });
  const busy = items.some((i) => i.loading);
  // a file whose pages we couldn't count → no payment until it's replaced by a PDF
  const uncounted = items.filter((i) => !i.loading && i.pagesSource === "manual");
  const show = items.length > 0 && !busy && !uncounted.length;
  $("#payCard").hidden = !show;
  $("#confirmCard").hidden = !show;
  let block = $("#uncountedNote");
  if (!block) {
    block = document.createElement("div");
    block.id = "uncountedNote";
    block.className = "banner";
    block.style.cssText = "margin:12px 0;background:#fde8e8;border-color:#f2a9a9;color:#9b1c1c";
    $("#payCard").before(block);
  }
  block.hidden = !uncounted.length;
  if (uncounted.length) block.innerHTML = `✕ <b>${esc(uncounted[0].name)}</b> has no page count saved in it (it was made by an app or website, not saved in Word), so the price can't be worked out. <b>Don't pay yet.</b><br>Fix: open it in <b>Word or WPS</b> (phone or laptop) → press <b>Save</b> → remove it here (✕) and upload it again. Or upload it as <b>PDF</b>.`;
  if (!show) return;

  const total = orderTotal();
  $("#totalAmt").textContent = rupeesExact(total);
  $("#manualAmt").textContent = rupeesExact(total);
  $("#manualAmt2").textContent = rupeesExact(total);
  $("#upiIdText").textContent = settings.upi_id;
  const bt = bindTotal();
  const bd = bindBreakdown();
  const printsOnly = Math.round((baseTotal() - bt) * 100) / 100;
  let bindStr = "";
  if (bd.soft > 0) bindStr += ` + <b>Soft binding ${rupees(bd.soft)}</b>`;
  if (bd.spiral > 0) bindStr += ` + <b>Spiral binding ${rupees(bd.spiral)}</b>`;
  $("#paiseNote").innerHTML = `Order ${rupees(printsOnly)}${bindStr}. Pay <b>exactly ${rupeesExact(total)}</b> — the few extra paise make your payment unique so the shop finds it instantly.`;
  showShotStatus();

  const upi = upiLink(total);
  if (upi !== lastQrText && window.QRCode) {
    lastQrText = upi;
    const box = $("#qr");
    box.innerHTML = "";
    new QRCode(box, { text: upi, width: 168, height: 168, correctLevel: QRCode.CorrectLevel.M });
  }
}

function upiLink(total) {
  const params = new URLSearchParams({
    pn: settings.payee_name,
    am: total.toFixed(2),
    cu: "INR",
    tn: "KG Print order",
  });
  // keep the @ in the UPI ID unencoded — some UPI apps are picky
  return `upi://pay?pa=${settings.upi_id}&${params.toString().replace(/\+/g, "%20")}`;
}

// A big, clean QR image (with the white border scanners need) for "scan from gallery".
function qrImageDataUrl() {
  const total = orderTotal();
  const holder = document.createElement("div");
  new QRCode(holder, { text: upiLink(total), width: 640, height: 640, correctLevel: QRCode.CorrectLevel.M });
  const src = holder.querySelector("canvas");
  const W = 800, H = 1000, c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#17171a"; g.textAlign = "center";
  g.font = "bold 44px sans-serif"; g.fillText(`Pay ${rupeesExact(total)}`, W / 2, 80);
  g.font = "30px sans-serif"; g.fillText(`to ${settings.payee_name}`, W / 2, 125);
  g.imageSmoothingEnabled = false;
  g.drawImage(src, 80, 170, 640, 640);
  g.font = "26px sans-serif"; g.fillStyle = "#555";
  g.fillText("UPI app → Scan → gallery → pick this image", W / 2, 880);
  g.fillText(settings.shop_name, W / 2, 930);
  return c.toDataURL("image/png");
}

function saveQr() {
  const url = qrImageDataUrl();
  const name = `kg-print-pay-${orderTotal().toFixed(2)}.png`;
  startPaying();
  // iPhone: a download goes to the Files app, but UPI apps pick QR codes from Photos.
  // So show the QR image to press-and-hold → "Save to Photos" (or share → Save Image).
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    return iosSaveQr(url, name);
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

function iosSaveQr(url, name) {
  const old = document.getElementById("iosQr");
  if (old) old.remove();
  const box = document.createElement("div");
  box.id = "iosQr";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Save the payment QR to Photos");
  box.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:16px";
  box.innerHTML = `<div style="background:#fff;border-radius:16px;padding:16px;max-width:360px;width:100%;text-align:center;font:15px/1.4 system-ui,sans-serif;color:#17171a">
      <b style="font-size:17px">Save the QR to Photos</b>
      <p style="margin:6px 0 10px">Press and hold the QR below → tap <b>Save to Photos</b>.</p>
      <img src="${url}" alt="Payment QR" style="width:100%;max-width:300px;border:1px solid #ddd;border-radius:8px;-webkit-touch-callout:default">
      <div style="display:flex;gap:8px;margin-top:12px">
        <button type="button" class="btn block" id="iosQrShare">Share → Save Image</button>
        <button type="button" class="btn primary block" id="iosQrDone">Done</button>
      </div></div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector("#iosQrDone").onclick = close;
  box.addEventListener("click", (e) => { if (e.target === box) close(); });
  const shareBtn = box.querySelector("#iosQrShare");
  let file = null;
  try {
    const bin = atob(url.split(",")[1]), arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    file = new File([arr], name, { type: "image/png" });
  } catch (e) { /* ignore */ }
  if (!file || !navigator.canShare || !navigator.canShare({ files: [file] })) shareBtn.hidden = true;
  shareBtn.onclick = () => navigator.share({ files: [file] }).then(close).catch(() => {});
}

// Open just the UPI app (its normal home screen) — nothing else.
// The payment itself happens by scanning the saved QR, which UPI allows.
// "any" = the phone's own list of every UPI app installed (Navi, BHIM, CRED, …).
// `scheme` = the app's own link name. Chrome only lets a website open an app through
// a link the app accepts from browsers — opening its "home icon" sends people to the
// Play Store instead. These scheme links open the app itself (no payment details in them).
const UPI_APPS = {
  gpay: { name: "GPay", direct: true, pkg: "com.google.android.apps.nbu.paisa.user", scheme: "tez", path: "upi/", ios: "gpay://" }, // tested: opens
  phonepe: { name: "PhonePe", direct: true, pkg: "com.phonepe.app", scheme: "phonepe", path: "pay", ios: "phonepe://" }, // tested: opens
  paytm: { name: "Paytm", direct: true, pkg: "net.one97.paytm", scheme: "paytmmp", path: "cash_wallet?featuretype=scanner", ios: "paytmmp://cash_wallet?featuretype=scanner" }, // tested: opens Paytm home, no error
  navi: { name: "Navi", pkg: "com.naviapp" },
  bhim: { name: "BHIM", pkg: "in.org.npci.upiapp" },
  cred: { name: "CRED", pkg: "com.dreamplug.androidapp", scheme: "credpay", ios: "credpay://" },
  amazon: { name: "Amazon Pay", pkg: "in.amazon.mShop.android.shopping", scheme: "amazonpay", ios: "amazonpay://" },
  mobikwik: { name: "MobiKwik", pkg: "com.mobikwik_new", scheme: "mobikwik", ios: "mobikwik://" },
  any: { name: "your UPI app" },
};
let qrSaved = false;
// NOTE: we never start the payment with a upi://pay link — UPI apps (Paytm etc.)
// decline those "as per UPI risk policy". The buttons only OPEN the app;
// the student pays by Scan → gallery → the saved QR, which is always allowed.
function openUpiApp(key) {
  if (key === "any") { // show the extra app buttons
    const more = $("#moreApps"); more.hidden = !more.hidden;
    if (!more.hidden) toast("Pick your app below. Not in the list? Open it yourself → Scan → gallery → pick the saved QR.", "info", 7000);
    return;
  }
  const app = UPI_APPS[key];
  startPaying();
  // Only GPay, PhonePe and Paytm open reliably from a website (tested on a real phone).
  // For the rest, show clear steps instead of a link that may fail.
  if (!app.direct) {
    toast(`Open ${app.name} yourself → tap Scan → gallery / photo icon → pick the saved QR → pay.${qrSaved ? "" : " (Save the payment QR first — step 1.)"}`, "info", 10000);
    return;
  }
  if (!qrSaved) toast("Tip: save the payment QR first (step 1), so you can pick it from the gallery.", "warn", 6000);
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (!isIOS && !isAndroid) { toast("On a laptop, scan the QR on screen with your phone.", "warn", 6000); return; }
  if (isIOS) {
    if (!app.ios) { toast(`Open ${app.name} yourself → Scan → gallery → pick the saved QR.`, "warn", 8000); return; }
    location.href = app.ios;
  } else {
    // If the app isn't installed, come back to this page (the #noapp hash) instead of the Play Store.
    const back = location.href.split("#")[0] + "#noapp-" + key;
    const fb = `S.browser_fallback_url=${encodeURIComponent(back)}`;
    location.href = app.scheme
      ? `intent://${app.path || ""}#Intent;scheme=${app.scheme};package=${app.pkg};${fb};end`
      : `intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${app.pkg};${fb};end`;
  }
  // If the app didn't open, say what to do. Some apps take a few seconds to open,
  // so only complain if the page never went to the background.
  const tappedAt = Date.now();
  setTimeout(() => {
    if (!document.hidden && lastHiddenAt < tappedAt) noApp(key);
  }, 5000);
}
let noAppShown = 0;
let lastHiddenAt = 0;
document.addEventListener("visibilitychange", () => { if (document.hidden) lastHiddenAt = Date.now(); });
function noApp(key) {
  if (Date.now() - noAppShown < 4000) return;
  noAppShown = Date.now();
  const app = UPI_APPS[key] || UPI_APPS.any;
  toast(`${app.name} isn't on this phone (or the browser blocked it). Try another app button, or open your UPI app yourself → Scan → gallery → pick the saved QR.`, "warn", 9000);
}
window.addEventListener("hashchange", () => {
  const m = location.hash.match(/^#noapp-(\w+)/);
  if (!m) return;
  history.replaceState(null, "", location.href.split("#")[0]);
  noApp(m[1]);
});

// ---------------- leaving to pay → coming back ----------------
var payingSince = 0;        // when the student started paying (tapped pay / copied)
var leftForPayment = false; // the page went to the background after that
function startPaying() { payingSince = Date.now(); leftForPayment = false; saveDraft(); }
function welcomeBack() {
  leftForPayment = false;
  if (!payingSince || Date.now() - payingSince > 30 * 60000) return; // only within 30 min
  if ($("#confirmCard").hidden) return;
  $("#backBanner").hidden = false;
  const card = $("#confirmCard");
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  card.classList.remove("glow"); void card.offsetWidth; card.classList.add("glow");

}

// ---------------- screenshot check ----------------
function startShotOcr(file) {
  const job = { file, text: null, lines: [], meta: null, error: null };
  job.promise = Promise.all([
    file.arrayBuffer().then((buf) => KG.inspectImage(buf, file)).then((m) => { job.meta = m; }).catch(() => { job.meta = {}; }),
    KG.ocrImage(file).then((res) => { job.text = res.text; job.lines = res.lines; job.mainDigits = res.mainDigits; job.bigReads = res.bigReads; job.forensic = res.forensic; job.statusTime = res.statusTime; if (shotOcr === job) autoFillUtr(); }).catch((e) => { job.error = e; console.warn("OCR failed", e); }),
  ]).then(() => checkReuse(job)).finally(() => { if (shotOcr === job) showShotStatus(); });
  shotOcr = job;
  showShotStatus();
}

// Was this screenshot, or the payment (UTR) in it, already used for an order?
async function checkReuse(job) {
  try {
    const sha = await sha256Hex(job.file);
    const cands = job.text ? KG.utrCandidates(job.text).slice(0, 4) : [];
    const { data: first } = await sb.rpc("check_payment", { p_utr: cands[0] || "000000000000", p_sha: sha });
    if (first === "shot") { job.reused = { shot: true }; return; }
    if (first === "utr") { job.reused = { utr: cands[0] }; return; }
    for (const c of cands.slice(1)) {
      const { data } = await sb.rpc("check_payment", { p_utr: c, p_sha: "0".repeat(64) });
      if (data === "utr") { job.reused = { utr: c }; return; }
    }
  } catch (e) { /* checked again on submit */ }
}

// Everything the screenshot tells us, judged against this order.
function shotResult() {
  if (!shotOcr) return null;
  if (shotOcr.meta === null || (shotOcr.text === null && !shotOcr.error)) return { state: "reading" };
  const utr = $("#fUtr").value.trim();
  const ctx = { utr, total: orderTotal(), settings, when: Date.now(), lines: shotOcr.lines, mainDigits: shotOcr.mainDigits, bigReads: shotOcr.bigReads, forensic: shotOcr.forensic, statusTime: shotOcr.statusTime };
  if (!shotOcr.error && (shotOcr.text || "").replace(/\s/g, "").length < 15) {
    shotOcr.error = new Error("almost no text could be read from the screenshot");
  }
  if (shotOcr.error) {
    // couldn't read the text, but the file's hidden labels still count
    const j = KG.judgeScreenshot("", shotOcr.meta, ctx);
    return { state: "unavailable", hard: j.hard.filter((h) => h.code === "ai" || h.code === "edited") };
  }
  const j = KG.judgeScreenshot(shotOcr.text, shotOcr.meta, ctx);
  if (shotOcr.reused) {
    j.hard.unshift({ code: "reused", proof: true, fake: true, msg: shotOcr.reused.shot
      ? "This screenshot was already used for another order. Each payment can be used only once — pay for this order and upload its screenshot."
      : `This payment (UTR ${shotOcr.reused.utr}) was already used for another order. Each payment can be used only once — pay for this order and upload its screenshot.` });
  }
  return { state: "read", ...j, utrTyped: /^\d{12}$/.test(utr) };
}

function showShotStatus() {
  const box = $("#shotStatus");
  if (!box) return;
  const r = shotResult();
  if (!r) { box.hidden = true; return; }
  box.hidden = false;
  box.className = "shot-status";
  if (r.state === "reading") { box.innerHTML = `<span class="spinner"></span> Checking your screenshot…`; return; }
  if (r.hard && r.hard.length) {
    box.classList.add("bad");
    const proof = r.hard.some((h) => h.proof);
    box.innerHTML = `✕ <b>This screenshot can't be accepted.</b><br>${r.hard.map((h) => esc(h.msg)).join("<br>")}`
      + (r.utrSeen ? `<br><button type="button" class="btn small" id="useSeenUtr" style="margin-top:6px">Use ${esc(r.utrSeen)}</button>` : "");
    if (proof) { $("#overrideBox").hidden = true; $("#fOverride").checked = false; }
    const useBtn = $("#useSeenUtr");
    if (useBtn) useBtn.onclick = () => { $("#fUtr").value = r.utrSeen; showShotStatus(); };
    return;
  }
  if (r.state === "unavailable") { box.classList.add("meh"); box.textContent = "⚠ Couldn't read this screenshot clearly. Type the 12-digit UTR from your UPI app (payment details → UPI Ref No.). The owner will check the payment."; return; }
  if (!r.utrTyped) {
    // no UTR (e.g. the first "Paid ✓" screen) — fine: amount + shop name are what count
    if (r.amount && r.payee !== false) { box.classList.add("good"); box.textContent = `✓ ${rupeesExact(orderTotal())} paid to ${settings.payee_name} found in your screenshot`; return; }
    box.classList.add("meh");
    box.textContent = !r.amount
      ? `⚠ Couldn't read ${rupeesExact(orderTotal())} in your screenshot. Make sure you paid EXACTLY this amount and the screenshot shows it.`
      : `⚠ The screenshot doesn't show payment to ${settings.payee_name}. Make sure you paid the shop.`;
    return;
  }
  if (r.utr && r.amount) { box.classList.add("good"); box.textContent = `✓ UTR and ${rupeesExact(orderTotal())} found in your screenshot`; return; }
  box.classList.add("meh");
  box.textContent = !r.utr
    ? (!(r.utrCandidates || []).length ? "⚠ " + "This screenshot doesn't show the UTR (it's the first \"Paid\" screen). In your UPI app, tap this payment to open its DETAILS — GPay: \"UPI transaction ID\", PhonePe: \"UTR\", Paytm: \"UPI Ref No.\" — and upload a screenshot of that page." : "⚠ Couldn't find this exact UTR in your screenshot. Check every digit, or upload the screenshot that shows it.")
    : `⚠ UTR found, but couldn't read ${rupeesExact(orderTotal())} clearly. Make sure you paid EXACTLY this amount.`;
}

// Fill the UTR from the screenshot when the student hasn't typed one yet.
function autoFillUtr() {
  if (!shotOcr) return;
  if (!shotOcr.text || shotOcr.text.replace(/\s/g, "").length < 15) {
    $("#utrHint").innerHTML = "⚠ Couldn't read the screenshot clearly. If your UPI app shows a UTR / UPI Ref No., you can type it here (optional).";
    return;
  }
  const c = KG.utrCandidates(shotOcr.text);
  const box = $("#fUtr"), hint = $("#utrHint");
  if (!c.length) {
    hint.innerHTML = "No UTR in this screenshot — that's fine, you can leave this empty.";
    hint.classList.remove("qr-saved");
    return;
  }
  if (!box.value.trim() || box.dataset.auto === "1") {
    box.value = c[0];
    box.dataset.auto = "1";
    hint.innerHTML = "✓ Filled from your screenshot — check it matches your UPI app.";
    saveDraft();
    hint.classList.add("qr-saved");
    showShotStatus();
  }
}

// the size of THIS phone's screen in real pixels (a screenshot taken on it is the same size)
function devScreen() {
  try { const d = window.devicePixelRatio || 1; return { w: Math.round(screen.width * d), h: Math.round(screen.height * d), mobile: /Android|iPhone/i.test(navigator.userAgent) }; }
  catch (e) { return null; }
}

// ---------------- submit ----------------
async function sha256Hex(file) {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeName(name) {
  const dot = name.lastIndexOf(".");
  const base = (dot > 0 ? name.slice(0, dot) : name).normalize("NFKD").replace(/[^\w\-]+/g, "_").replace(/_+/g, "_").slice(0, 60) || "file";
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "bin";
  return `${base}.${ext}`;
}
function mimeFor(it) {
  if (it.file.type) return it.file.type;
  return { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword" }[it.kind] || "application/octet-stream";
}
function setBusy(text) {
  const b = $("#submitBtn");
  b.disabled = !!text;
  b.innerHTML = text ? `<span class="spinner"></span> ${esc(text)}` : "Submit order &amp; get token";
}
function fail(msg, focusSel) {
  toast(msg, "error", 6000);
  if (focusSel) { const el = $(focusSel); el && el.focus(); el && el.scrollIntoView({ block: "center", behavior: "smooth" }); }
  return false;
}

async function submitOrder(e) {
  e.preventDefault();
  const st = KG.shopState(settings);
  if (!st.open) return fail("Shop is closed right now.");

  const name = $("#fName").value.trim();
  const phone = $("#fPhone").value.trim();
  const flat = $("#fFlat").value.trim();
  const utr = $("#fUtr").value.trim();
  const shot = shotFile;
  const notes = $("#fNotes").value.trim();

  if (name.length < 2) return fail("Enter your name", "#fName");
  if (!/^[6-9]\d{9}$/.test(phone)) return fail("Enter a valid 10-digit phone number", "#fPhone");
  if (!flat) return fail("Enter your flat / room number", "#fFlat");
  if (!items.length) return fail("Add at least one file to print");
  if (items.some((i) => i.loading)) return fail("Wait — still counting pages");
  const uncounted = items.find((i) => i.pagesSource === "manual");
  if (uncounted) return fail(`${uncounted.name} has no page count saved in it. Open it in Word or WPS, press Save and upload it again — or upload it as PDF.`);
  const badRange = items.find((i) => i.rangeMode === "custom" && i.rangeErr);
  if (badRange) return fail(`${badRange.name}: ${badRange.rangeErr}`);
  if (utr && !/^\d{12}$/.test(utr)) return fail("The UTR must be exactly 12 digits — or leave the box empty", "#fUtr");
  if (!shot) return fail("Upload your payment screenshot", "#fShot");
  if (!shot.type.startsWith("image/")) return fail("Screenshot must be an image", "#fShot");
  if (shot.size > MAX_SHOT) return fail("Screenshot is too big (max 8 MB)", "#fShot");

  localStorageSet("kg_details", JSON.stringify({ name, phone, flat }));
  KG.unlockAudio();

  if (blocked) return fail("Your account is blocked because of fake payments. Please talk to the shop owner.");

  // the phone may have dropped a file (iPhone after switching apps / restoring) — check first
  for (const it of items) {
    if (!(await readable(it.file))) {
      items = items.filter((x) => x !== it); renderItems();
      return fail(`Your phone lost access to "${it.name}". Please add it again (tap "Tap to choose files"), then submit. Your payment is not lost.`);
    }
  }
  if (!(await readable(shot))) {
    shotFile = null; $("#shotPreview").hidden = true; $("#fShot").value = "";
    return fail("Your phone lost access to the payment screenshot. Please upload it again from your gallery, then submit.", "#fShot");
  }

  const uploaded = [];
  try {
    // 1. the screenshot must actually show the UTR the student typed
    setBusy("Reading your screenshot…");
    if (!shotOcr || shotOcr.file !== shot) startShotOcr(shot);
    await shotOcr.promise;
    const r = shotResult();
    let studentCheck;
    // 1. certain cheating — never accepted
    const proof = (r.hard || []).filter((h) => h.proof);
    if (proof.length) return fail("This screenshot can't be accepted: " + proof[0].msg, "#fShot");

    // 2. a UTR in this screenshot was already used for another order → reused payment
    setBusy("Checking payment details…");
    for (const c of (r.utrCandidates || []).slice(0, 4)) {
      const { data: used } = await sb.rpc("check_payment", { p_utr: c, p_sha: "0".repeat(64) });
      if (used === "utr") return fail(`This payment (UTR ${c}) was already used for another order. Each payment can be used only once.`, "#fShot");
    }

    // 3. things that look wrong or couldn't be confirmed — retry first; after 2 tries
    //    the student may send it to the owner for a manual check (marked in red)
    const problems = [...(r.hard || []).map((h) => h.code), ...(r.soft || [])];
    if (r.state === "unavailable") {
      studentCheck = { dev: devScreen(), unavailable: true, why: String((shotOcr.error && (shotOcr.error.message || shotOcr.error)) || "").slice(0, 120) };
    } else {
      if (problems.length && !$("#fOverride").checked) {
        ocrFails++;
        if (ocrFails >= 1) $("#overrideBox").hidden = false;
        const first = (r.hard || [])[0];
        const what = first ? first.msg
          : problems.includes("utr") ? (!(r.utrCandidates || []).length ? "This screenshot doesn't show the UTR (it's the first \"Paid\" screen). In your UPI app, tap this payment to open its DETAILS — GPay: \"UPI transaction ID\", PhonePe: \"UTR\", Paytm: \"UPI Ref No.\" — and upload a screenshot of that page." : "This exact UTR is not in your screenshot. Check every digit, or upload the screenshot that shows the UTR.")
          : problems.includes("amount") ? `Couldn't read ${rupeesExact(orderTotal())} in your screenshot. Pay EXACTLY ${rupeesExact(orderTotal())} and upload the original screenshot (not from WhatsApp).`
          : `The screenshot doesn't show payment to ${settings.payee_name}. Make sure you paid the shop.`;
        return fail(what + " If your payment is correct, tick the box below to send it to the shop owner.", problems.includes("utr") ? "#fUtr" : "#fShot");
      }
      studentCheck = { utr: r.utr, amount: r.amount, payee: r.payee, override: problems.length > 0, missing: problems, warn: r.warn || [], utrSeen: r.utrSeen || null, dev: devScreen() };
    }

    // The UTR is saved only when it's confirmed by the screenshot, or when the
    // screenshot itself has no UTR to compare (then it's just a note for the owner).
    const utrToSave = utr && (r.utr || !(r.utrCandidates || []).length) ? utr : (r.utrCandidates || [])[0] || null;
    // fingerprint of this payment (amount + date + time on the screenshot)
    const payKey = r.state === "read" ? KG.payKey(shotOcr.text, orderTotal()) : null;

    setBusy("Checking payment details…");
    const sha = await sha256Hex(shot);
    let { data: dup, error: dupErr } = await sb.rpc("check_payment", { p_utr: utrToSave, p_sha: sha, p_key: payKey });
    if (dupErr && /function|p_key|schema cache/i.test(dupErr.message || "")) {
      ({ data: dup, error: dupErr } = await sb.rpc("check_payment", { p_utr: utrToSave || "000000000000", p_sha: sha })); // database not updated yet
    }
    if (dupErr) throw dupErr;
    if (dup === "utr") return fail("This UTR was already used for another order. Each payment can be used only once.", "#fUtr");
    if (dup === "shot") return fail("This screenshot was already uploaded before. Please upload the screenshot of THIS payment.", "#fShot");
    if (dup === "pay") return fail("This payment was already used for another order. Each payment can be used only once — pay for this order and upload its screenshot.", "#fShot");

    const batch = crypto.randomUUID();
    const files = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      setBusy(`Uploading file ${i + 1} of ${items.length}…`);
      const path = `${user.id}/${batch}/${i + 1}-${safeName(it.name)}`;
      const { error } = await sb.storage.from("prints").upload(path, it.file, { contentType: mimeFor(it), upsert: false });
      if (error) throw error;
      uploaded.push(["prints", path]);
      files.push({
        path, name: it.name, kind: it.kind, size: it.file.size,
        pages: it.pages, pages_source: it.pagesSource, pages_counted: it.minPages || null,
        total_pages: it.total, range: it.kind !== "image" && it.rangeMode === "custom" ? it.range.replace(/\s+/g, "").replace(/,/g, ", ") : null,
        copies: it.copies, color: it.color, double: it.double && !it.color,
        bind_type: it.bindType || "none",
      });
    }

    setBusy("Uploading screenshot…");
    const shotExt = (shot.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
    const shotPath = `${user.id}/${batch}/payment.${shotExt}`;
    const { error: shotErr } = await sb.storage.from("payments").upload(shotPath, shot, { contentType: shot.type, upsert: false });
    if (shotErr) throw shotErr;
    uploaded.push(["payments", shotPath]);

    setBusy("Getting your token…");
    const { data: order, error: insErr } = await sb.from("orders").insert({
      student_name: name, phone, flat, files, notes, utr: utrToSave,
      ...(payKey ? { pay_key: payKey } : {}),
      screenshot_path: shotPath, screenshot_sha256: sha,
      paise: effectivePaise(), student_check: studentCheck,
      shot_taken_at: shot.lastModified ? new Date(shot.lastModified).toISOString() : null,
    }).select().single();
    if (insErr) throw insErr;

    onOrderPlaced(order);
  } catch (err) {
    // clean up anything we uploaded for this failed order
    for (const [bucket, path] of uploaded) { sb.storage.from(bucket).remove([path]).catch(() => {}); }
    toast(friendlyError(err), "error", 7000);
  } finally {
    setBusy("");
  }
}

function friendlyError(err) {
  const msg = (err && (err.message || err.error_description)) || String(err);
  if (/could not be read|NotReadable|permission problems|object can not be found|NotFoundError|object could not be found/i.test(msg)) return "Your phone lost access to a file. Please remove the files, select them again, and submit.";
  if (/orders_utr_unique/.test(msg)) return "This UTR was already used for another order.";
  if (/orders_shot_unique/.test(msg)) return "This screenshot was already uploaded before.";
  if (/blocked/i.test(msg)) { blocked = true; $("#blockedBanner").hidden = false; return "Your account is blocked because of fake payments. Please talk to the shop owner."; }
  if (/Invalid payment amount/i.test(msg)) return "Something changed with the amount. Refresh the page and try again.";
  if (/closed/i.test(msg)) return msg.replace(/^.*?(Shop is closed)/, "$1");
  if (/JWT|not authenticated|sign in/i.test(msg)) return "Your login expired. Please log out and sign in again.";
  if (/exceeded|too large|maximum allowed size/i.test(msg)) return "A file is too large. Max 25 MB per file.";
  if (/Failed to fetch|NetworkError/i.test(msg)) return "No internet connection. Please try again.";
  if (/orders being handled|Too many orders/i.test(msg)) return msg.replace(/^.*?(You already have|Too many orders)/, "$1");
  return "Something went wrong: " + msg;
}

function onOrderPlaced(order) {
  resetPaise();
  clearDraft();
  payingSince = 0; leftForPayment = false;
  qrSaved = false;
  $("#qrSavedNote").innerHTML = 'If your browser asks "Download?", tap <b>Download</b>.';
  $("#qrSavedNote").classList.remove("qr-saved");
  $("#backBanner").hidden = true;
  shotOcr = null;
  ocrFails = 0;
  $("#overrideBox").hidden = true;
  $("#fOverride").checked = false;
  $("#shotStatus").hidden = true;
  items = [];
  renderItems();
  $("#fUtr").value = "";
  $("#fShot").value = "";
  shotFile = null;
  $("#fUtr").dataset.auto = "0";
  $("#utrHint").textContent = "Upload the screenshot above — we read the UTR from it. You can also type it.";
  $("#utrHint").classList.remove("qr-saved");
  $("#shotPreview").hidden = true;
  $("#fNotes").value = "";
  $("#successToken").textContent = order.token;
  $("#successInfo").textContent = `${order.files.length} file${order.files.length > 1 ? "s" : ""} · ${rupeesExact(order.total)} · ${KG.fmtTime(order.created_at)}`;
  $("#notifyBtn").hidden = !("Notification" in window) || Notification.permission === "granted";
  $("#successModal").hidden = false;
  upsertOrder(order);
}

// ---------------- my orders ----------------
async function loadMyOrders() {
  const { data, error } = await sb.from("orders").select("*")
    .eq("user_id", user.id).order("created_at", { ascending: false }).limit(30);
  if (error) { $("#ordersList").innerHTML = `<div class="empty">Couldn't load orders: ${esc(error.message)}</div>`; return; }
  myOrders = data;
  renderOrders();
  checkPaiseNotReused();
  refreshQueue();

  if (ordersChannel) sb.removeChannel(ordersChannel);
  ordersChannel = sb.channel("my-orders-" + user.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "orders", filter: `user_id=eq.${user.id}` }, (p) => {
      if (p.eventType === "DELETE") { myOrders = myOrders.filter((o) => o.id !== p.old.id); renderOrders(); return; }
      const old = myOrders.find((o) => o.id === p.new.id);
      if (old && old.status !== p.new.status) onStatusChange(p.new);
      if (old && p.new.adjusted_total != null && Number(old.adjusted_total) !== Number(p.new.adjusted_total)) {
        const d = Math.round((Number(p.new.adjusted_total) - Number(p.new.total)) * 100) / 100;
        KG.chime(1);
        const msg = d > 0 ? `please pay ${rupeesExact(d)} extra at the counter` : d < 0 ? `you get ${rupeesExact(-d)} back at the counter` : "no change in amount";
        toast(`✏ ${p.new.token}: the shop corrected your pages — ${msg}.`, "warn", 10000);
        KG.notify(`${p.new.token}: pages corrected`, `New total ${rupeesExact(p.new.adjusted_total)} — ${msg}.`);
      }
      if (old && old.status !== p.new.status) setTimeout(refreshQueue, 300);
      upsertOrder(p.new);
    })
    .subscribe((st) => { myLive = st === "SUBSCRIBED"; });

  // refresh when coming back to the tab (in case the live connection slept)
  if (!loadMyOrders.wired) {
    loadMyOrders.wired = true;
    document.addEventListener("visibilitychange", () => { if (!document.hidden && user) refreshOrders(); });
    // live connection works → changes arrive by themselves; only check every 5 min
    setInterval(() => { if (user && !document.hidden && (!myLive || Date.now() - lastRefresh > 5 * 60000)) refreshOrders(); }, 60000);
  }
}

var myLive = false, lastRefresh = 0;
async function refreshOrders() {
  lastRefresh = Date.now();
  const { data } = await sb.from("orders").select("*")
    .eq("user_id", user.id).order("created_at", { ascending: false }).limit(30);
  if (!data) return;
  data.forEach((o) => {
    const old = myOrders.find((x) => x.id === o.id);
    if (old && old.status !== o.status) onStatusChange(o);
  });
  myOrders = data;
  renderOrders();
  refreshQueue();
}

var queuePos = new Map();
let queueBusy = false;
async function refreshQueue() {
  if (queueBusy || !user) return;
  queueBusy = true;
  try {
    const waiting = myOrders.filter((o) => o.status === "payment_review" || o.status === "queued");
    queuePos.clear();
    for (const o of waiting) {
      const { data } = await sb.rpc("queue_position", { p_order: o.id });
      if (data) queuePos.set(o.id, data);
    }
    renderOrders();
  } catch (e) { /* not critical */ }
  queueBusy = false;
}

function upsertOrder(o) {
  const i = myOrders.findIndex((x) => x.id === o.id);
  if (i >= 0) myOrders[i] = o; else myOrders.unshift(o);
  renderOrders();
}

function onStatusChange(o) {
  if (o.status === "ready") {
    KG.chime(2);
    toast(`${o.token} is READY — collect your prints!`, "ok", 8000);
    KG.notify(`${o.token} is ready 🖨️`, "Your prints are ready. Collect them at the shop.");
    KG.flashTitle(`✅ ${o.token} ready!`);
  } else if (o.status === "queued") {
    KG.chime(1);
    toast(`✅ ${o.token} ACCEPTED — payment confirmed, your prints are being made`, "ok", 8000);
    KG.notify(`${o.token} accepted ✅`, "Payment confirmed. We'll tell you when it's ready to collect.");
  } else if (o.status === "rejected") {
    KG.chime(1);
    toast(`${o.token} was rejected${o.reject_reason ? ": " + o.reject_reason : ""}`, "error", 9000);
    KG.notify(`${o.token} was rejected`, o.reject_reason || "Please contact the shop.");
    checkBlocked();
  }
}

function renderOrders() {
  const box = $("#ordersList");
  const active = myOrders.filter((o) => ["payment_review", "queued", "ready"].includes(o.status)).length;
  $("#activeCount").textContent = active || "";
  $("#bnavCount").textContent = active || "";
  if (!myOrders.length) { box.innerHTML = `<div class="empty">No orders yet. Your orders will show here.</div>`; return; }
  box.innerHTML = myOrders.map((o) => {
    const files = o.files.map((f) => `${esc(f.name)} <span class="muted">(${f.range ? `pages ${esc(f.range)} = ` : ""}${f.pages}p × ${f.copies}, ${f.color ? "colour" : "B/W"}${f.double ? ", 2-side" : ""})</span>`).join("<br>");
    const pos = queuePos.get(o.id);
    const diff = o.adjusted_total != null ? Math.round((Number(o.adjusted_total) - Number(o.total)) * 100) / 100 : 0;
    const adjust = o.adjusted_total == null ? "" : `<div class="adjust ${diff < 0 ? "refund" : ""}">✏ The shop corrected the pages${o.adjust_note ? ` (${esc(o.adjust_note)})` : ""}. New total <b>${rupeesExact(o.adjusted_total)}</b> — ${diff > 0 ? `please pay <b>${rupeesExact(diff)} extra</b> at the counter.` : diff < 0 ? `you get <b>${rupeesExact(-diff)} back</b> at the counter.` : "no change in amount."}</div>`;
    return `<div class="order">
      <div class="otoken"><b>${esc(o.token)}</b><small>${fmtDay(o.token_day)}</small></div>
      <div class="obody">
        <div class="row" style="justify-content:space-between">
          <span><span class="badge st-${o.status}">${STATUS[o.status]}</span>${pos ? `<span class="qpos">#${pos} in queue</span>` : ""}</span>
          <b>${rupeesExact(o.total)}</b>
        </div>
        <div style="font-size:13px;margin-top:6px">${files}</div>
        ${adjust}
        ${o.status === "rejected" && o.reject_reason ? `<div class="banner bad" style="margin:8px 0 0;padding:8px 10px">Reason: ${esc(o.reject_reason)}${o.fake ? "<br><b>Marked as a fake payment.</b> 2 fake payments block your account." : ""}</div>` : ""}
        ${o.status === "ready" ? `<div class="banner" style="margin:8px 0 0;padding:8px 10px;background:var(--ok-soft);border-color:#bfe3c9">Show token <b>${esc(o.token)}</b> at the shop to collect.</div>` : ""}
        <small>Placed ${fmtTime(o.created_at)}${o.utr ? ` · UTR ${esc(o.utr)}` : ""}</small>
      </div>
    </div>`;
  }).join("");
}

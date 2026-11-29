// ============ DMI Print — owner's document library ============
// Lets the owner stock documents (Year > Subject > Doc). Students later
// pick them by name + page count; the file stays in a private bucket only
// the owner can read. Pricing is done server-side from the real page count.
(function () {
  const { sb, $, $$, esc, toast } = window.KG;

  let docs = null;          // cached catalog rows
  let loaded = false;
  let editing = null;       // row being edited, or null when adding
  let pickedFile = null;    // File chosen in the modal
  let pickedPages = 0;      // its page count
  let q = "";
  let wired = false;

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  async function load() {
    const { data, error } = await sb
      .from("catalog_docs")
      .select("*")
      .order("year").order("subject").order("sort").order("name");
    if (error) { toast("Couldn't load documents: " + error.message, "bad"); docs = []; return; }
    docs = data || [];
    loaded = true;
  }

  async function render() {
    if (!wired) wire();
    if (!loaded) { await load(); }
    paint();
  }

  function paint() {
    fillDatalists();
    const list = $("#docsList");
    let rows = docs.slice();
    if (q) {
      rows = rows.filter((d) =>
        [d.name, d.subject, d.year].join(" ").toLowerCase().includes(q));
    }
    if (!rows.length) {
      list.innerHTML = `<div class="empty card">${
        q ? "No document matches your search."
          : "No documents yet. Tap <b>+ Add document</b> to stock your first one."
      }</div>`;
      return;
    }
    // group Year > Subject
    const byYear = {};
    rows.forEach((d) => {
      (byYear[d.year] = byYear[d.year] || {});
      (byYear[d.year][d.subject] = byYear[d.year][d.subject] || []).push(d);
    });
    let html = "";
    Object.keys(byYear).sort().forEach((year) => {
      html += `<h3 class="doc-year">${esc(year)}</h3>`;
      const subs = byYear[year];
      Object.keys(subs).sort().forEach((sub) => {
        html += `<div class="doc-sub"><b>${esc(sub)}</b></div><div class="doc-rows">`;
        subs[sub].forEach((d) => { html += docRow(d); });
        html += `</div>`;
      });
    });
    list.innerHTML = html;
  }

  function docRow(d) {
    const price = d.fixed_price != null
      ? `₹${Number(d.fixed_price).toFixed(2)}/copy`
      : "per page";
    const colour = d.color_ok ? "" : `<span class="chip">B/W only</span>`;
    const off = d.active ? "" : `<span class="chip bad">hidden</span>`;
    return `<div class="doc-item${d.active ? "" : " off"}">
      <div class="doc-main">
        <b>${esc(d.name)}</b>
        <small class="muted">${d.pages} page${d.pages > 1 ? "s" : ""} · ${price}</small>
      </div>
      <div class="doc-tags">${colour}${off}</div>
      <div class="doc-acts">
        <button class="btn small" data-doc-edit="${d.id}">Edit</button>
        <button class="btn small ghost" data-doc-toggle="${d.id}">${d.active ? "Hide" : "Show"}</button>
        <button class="btn small bad ghost" data-doc-del="${d.id}">Delete</button>
      </div>
    </div>`;
  }

  function fillDatalists() {
    const years = [...new Set(docs.map((d) => d.year))].sort();
    const subs = [...new Set(docs.map((d) => d.subject))].sort();
    const yl = $("#docYearList"), sl = $("#docSubjectList");
    if (yl) yl.innerHTML = years.map((y) => `<option value="${esc(y)}">`).join("");
    if (sl) sl.innerHTML = subs.map((s) => `<option value="${esc(s)}">`).join("");
  }

  // ---------------- modal ----------------
  function openModal(row) {
    editing = row || null;
    pickedFile = null;
    pickedPages = row ? row.pages : 0;
    const f = $("#docForm");
    f.reset();
    $("#docModalTitle").textContent = row ? "Edit document" : "Add document";
    $("#docSave").textContent = row ? "Save changes" : "Save document";
    $("#docFileLabel").innerHTML = row
      ? "Replace PDF <small class='muted'>(optional — leave empty to keep the current file)</small>"
      : "PDF file";
    $("#docFile").required = !row;
    if (row) {
      f.year.value = row.year;
      f.subject.value = row.subject;
      f.name.value = row.name;
      f.color_ok.checked = !!row.color_ok;
      f.fixed_price.value = row.fixed_price != null ? row.fixed_price : "";
      $("#docPageInfo").textContent = `Current file: ${row.pages} page${row.pages > 1 ? "s" : ""}.`;
    } else {
      $("#docPageInfo").textContent = "";
    }
    $("#docModal").hidden = false;
  }
  function closeModal() { $("#docModal").hidden = true; }

  async function onFilePick(e) {
    const file = e.target.files[0];
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      toast("Please choose a PDF file.", "bad");
      e.target.value = ""; return;
    }
    $("#docPageInfo").textContent = "Reading pages…";
    try {
      const buf = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
      pickedPages = pdf.numPages;
      pickedFile = file;
      $("#docPageInfo").textContent = `${pickedPages} page${pickedPages > 1 ? "s" : ""} found.`;
      const nm = $("#docForm").name;
      if (!nm.value) nm.value = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
    } catch (err) {
      pickedFile = null; pickedPages = 0;
      $("#docPageInfo").textContent = "";
      toast("Couldn't read that PDF. Try re-saving it as PDF.", "bad");
      e.target.value = "";
    }
  }

  async function onSave(e) {
    e.preventDefault();
    const f = $("#docForm");
    const year = f.year.value.trim();
    const subject = f.subject.value.trim();
    const name = f.name.value.trim();
    const color_ok = f.color_ok.checked;
    const fixedRaw = f.fixed_price.value.trim();
    const fixed_price = fixedRaw === "" ? null : Math.max(0, Number(fixedRaw));
    if (!year || !subject || !name) { toast("Fill year, subject and name.", "bad"); return; }
    if (!editing && !pickedFile) { toast("Choose a PDF file.", "bad"); return; }
    if (fixedRaw !== "" && !(fixed_price >= 0)) { toast("Fixed price must be a number.", "bad"); return; }

    const btn = $("#docSave");
    btn.disabled = true; const label = btn.textContent; btn.textContent = "Saving…";
    try {
      let file_path = editing ? editing.file_path : null;
      let pages = editing ? editing.pages : 0;

      if (pickedFile) {
        const newPath = `${crypto.randomUUID()}.pdf`;
        const { error: upErr } = await sb.storage.from("catalog")
          .upload(newPath, pickedFile, { contentType: "application/pdf", upsert: false });
        if (upErr) throw upErr;
        // replacing: remove the old file after the new one is safely up
        if (editing && editing.file_path) {
          sb.storage.from("catalog").remove([editing.file_path]);
        }
        file_path = newPath;
        pages = pickedPages;
      }

      if (editing) {
        const { data, error } = await sb.from("catalog_docs")
          .update({ year, subject, name, color_ok, fixed_price, pages, file_path })
          .eq("id", editing.id).select().single();
        if (error) throw error;
        replaceRow(data);
      } else {
        const { data, error } = await sb.from("catalog_docs")
          .insert({ year, subject, name, color_ok, fixed_price, pages, file_path })
          .select().single();
        if (error) throw error;
        docs.push(data);
      }
      closeModal();
      paint();
      toast("Document saved.", "ok");
    } catch (err) {
      toast("Couldn't save: " + (err.message || err), "bad");
    } finally {
      btn.disabled = false; btn.textContent = label;
    }
  }

  function replaceRow(row) {
    const i = docs.findIndex((d) => d.id === row.id);
    if (i >= 0) docs[i] = row; else docs.push(row);
  }

  async function toggleActive(id) {
    const d = docs.find((x) => x.id === id);
    if (!d) return;
    const { data, error } = await sb.from("catalog_docs")
      .update({ active: !d.active }).eq("id", id).select().single();
    if (error) { toast("Couldn't update: " + error.message, "bad"); return; }
    replaceRow(data); paint();
  }

  async function del(id) {
    const d = docs.find((x) => x.id === id);
    if (!d) return;
    if (!confirm(`Delete "${d.name}" permanently?\n\nTip: "Hide" keeps it for past orders but stops students seeing it. Delete removes the file for good.`))
      return;
    if (d.file_path) await sb.storage.from("catalog").remove([d.file_path]);
    const { error } = await sb.from("catalog_docs").delete().eq("id", id);
    if (error) { toast("Couldn't delete: " + error.message, "bad"); return; }
    docs = docs.filter((x) => x.id !== id);
    paint();
    toast("Document deleted.", "ok");
  }

  function wire() {
    wired = true;
    $("#docAddBtn").onclick = () => openModal(null);
    $("#docCancel").onclick = closeModal;
    $("#docModal").onclick = (e) => { if (e.target.id === "docModal") closeModal(); };
    $("#docFile").onchange = onFilePick;
    $("#docForm").onsubmit = onSave;
    $("#docSearch").oninput = (e) => { q = e.target.value.trim().toLowerCase(); paint(); };
    $("#docsList").addEventListener("click", (e) => {
      const ed = e.target.closest("[data-doc-edit]");
      const tg = e.target.closest("[data-doc-toggle]");
      const dl = e.target.closest("[data-doc-del]");
      if (ed) openModal(docs.find((d) => d.id === ed.dataset.docEdit));
      else if (tg) toggleActive(tg.dataset.docToggle);
      else if (dl) del(dl.dataset.docDel);
    });
  }

  window.DocsAdmin = { render, reload: async () => { await load(); paint(); } };
})();

import { getSettings, saveSettings, idbGet, idbSet, idbDel } from './lib/storage.js';
import { api, getConnection, saveConnection, ping, listJobs, getStorefront, saveCard, getVideo, forgetVideo, getFilmerThumb, parseAsins } from './lib/inbox.js';
import { getProducts, asinFromUpc, oldParentGuesses, setLookup, seedProducts } from './lib/products.js';
import { templateTitles, aiTitles, aiReady, cleanTitle } from './lib/titles.js';
import { FrameGrabber, canvasToJpeg, imageToJpeg, renderCanvas, THUMB_TEMPLATES } from './lib/thumbs.js';
import { uploadToAmazon } from './lib/uploader.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STATUS = {
  new: { label: 'To review', cls: 's-new' },
  ready: { label: 'Approved', cls: 's-ready' },
  uploading: { label: 'Uploading', cls: 's-up' },
  draft: { label: 'On Amazon as draft', cls: 's-done' },
  uploaded: { label: 'Submitted to Amazon', cls: 's-done' },
  error: { label: 'Needs attention', cls: 's-err' },
  rejected: { label: 'Rejected', cls: 's-rej' }
};
const TABS = [
  { key: 'review', label: 'To review', statuses: ['new', 'error'] },
  { key: 'ready', label: 'Approved', statuses: ['ready', 'uploading'] },
  { key: 'done', label: 'Done', statuses: ['draft', 'uploaded'] },
  { key: 'rejected', label: 'Rejected', statuses: ['rejected'] },
  { key: 'pay', label: 'Pay filmers' },
  { key: 'settings', label: 'Settings' }
];

const state = {
  settings: null,
  conn: null,
  connOk: false,
  connError: '',
  jobs: [],
  tab: 'review',
  running: false,
  stopAsked: false,
  busy: '',
  drawer: null,
  filmer: 'all',
  selected: new Set(),
  prefetching: false
};

// ---------- thumbnail look defaults ----------
function lookByName(name) {
  return THUMB_TEMPLATES.find((t) => t.name === name) || THUMB_TEMPLATES[0];
}
// Pick something different from last time, so videos don't all look (or read) the same.
function pickVaried(list, key) {
  if (!list.length) return null;
  state.lastPick = state.lastPick || {};
  const choices = list.length > 1 ? list.filter((x) => JSON.stringify(x) !== state.lastPick[key]) : list;
  const pick = choices[Math.floor(Math.random() * choices.length)];
  state.lastPick[key] = JSON.stringify(pick);
  return pick;
}

function applyDefaultLook(job) {
  if (job.overlayText !== undefined) return;
  const t = state.settings.thumbTemplate === 'Mix it up'
    ? pickVaried(THUMB_TEMPLATES.filter((x) => x.overlayText), 'look')
    : lookByName(state.settings.thumbTemplate);
  job.overlayText = t.overlayText; job.overlayPos = t.overlayPos; job.overlayStyle = t.overlayStyle;
}

// ---------- helpers ----------
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), kind === 'err' ? 7000 : 3500);
}

function log(line) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${line}`;
  $('#runLines').appendChild(li);
  $('#runLog').scrollTop = $('#runLog').scrollHeight;
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

async function getVideoFile(job, onProgress) {
  if (job.source === 'manual') return (await idbGet('files', job.id)) || null;
  if (!state.conn) throw new Error('Not connected to Google Drive. Add your connection link in Settings.');
  return getVideo(state.conn, job, onProgress);
}

async function filmerThumb(job) {
  return job.source === 'inbox' && job._thumbId ? getFilmerThumb(state.conn, job) : null;
}

async function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  if (job.source === 'manual') {
    const { manualJobs = [] } = await chrome.storage.local.get('manualJobs');
    const clean = {};
    for (const [k, v] of Object.entries(job)) if (!k.startsWith('_')) clean[k] = v;
    const i = manualJobs.findIndex((j) => j.id === job.id);
    if (i >= 0) manualJobs[i] = clean; else manualJobs.push(clean);
    await chrome.storage.local.set({ manualJobs });
  } else {
    if (!state.conn) throw new Error('Not connected to Google Drive.');
    await saveCard(state.conn, job);
  }
}

async function matchUpcs(job) {
  if (job.asins?.length || !job.upcs?.length) return false;
  const found = [];
  for (const u of job.upcs) {
    const a = await asinFromUpc(u);
    if (a && !found.includes(a)) found.push(a);
  }
  if (!found.length) return false;
  job.asins = found;
  job.upcMatched = true;
  job.warnings = [...(job.warnings || []), `ASIN matched from the scanned barcode (${job.upcs.join(', ')}). Double-check it is the right product.`];
  await saveJob(job).catch(() => {});
  return true;
}

// Apply the "parent ASIN" setting once per video, the first time its products are looked up.
function applyParentMode(job, products) {
  const mode = state.settings.parentMode;
  if (Number(job.parentApplied) === 7 || mode === 'child') return false;
  let changed = false;
  for (const p of products) {
    if (!p.parentAsin || job.asins.includes(p.parentAsin)) continue;
    if (mode === 'parent') job.asins = job.asins.map((a) => (a === p.asin ? p.parentAsin : a));
    else job.asins.push(p.parentAsin);
    changed = true;
  }
  // Only mark it done once every product was read, so a failed lookup gets retried later.
  if (products.every((p) => p.title)) job.parentApplied = 7;
  return changed;
}

async function loadProducts(job, force = false, opts = {}) {
  await matchUpcs(job);
  if ([4, 5, 6].includes(Number(job.parentApplied))) {
    const bad = await oldParentGuesses(job.asins);
    if (bad.length) { job.asins = job.asins.filter((a) => !bad.includes(a)); job._asinsChanged = true; }
    job.parentApplied = 0;
  }
  if (job._products && !force && job._productsKey === job.asins.join(',')) return job._products;
  const products = await getProducts(job.asins, opts);
  if (opts.cacheOnly) return products; // don't remember a partial list
  job._products = products;
  job._productsKey = job.asins.join(',');
  return job._products;
}

// ---------- loading ----------
async function connect() {
  state.conn = await getConnection();
  state.connOk = false;
  state.connError = '';
  if (!state.conn) return;
  try {
    await ping(state.conn); state.connOk = true;
    const conn = state.conn;
    setLookup((asin) => api(conn, { action: 'product', asin }), (upc) => api(conn, { action: 'upc', upc }));
  }
  catch (e) { state.connError = e.message; }
}

// Which of these ASINs already have a video on the storefront (or were just uploaded here).
function onStorefront(asins) {
  const sf = state.storefront || {};
  return (asins || []).filter((a) => sf[a] !== undefined).map((a) => ({ asin: a, title: sf[a] }));
}

async function loadJobs() {
  const jobs = [];
  if (state.conn && state.connOk) {
    try {
      const list = await listJobs(state.conn);
      // Ask the web app to look up product details for any new videos (runs on Google's servers).
      if (list.some((j) => j.status === 'new' && !j.productsLookedUp)) api(state.conn, { action: 'enrich', max: 6 }).catch(() => {});
      await seedProducts(list.flatMap((j) => j.products || []));
      jobs.push(...list);
      state.storefront = { ...getStorefront(), ...(state.uploadedHere || {}) };
    } catch (e) {
      toast('Could not load team videos: ' + e.message, 'err');
    }
  }
  const { manualJobs = [] } = await chrome.storage.local.get('manualJobs');
  jobs.push(...manualJobs.map((j) => ({ ...j, source: 'manual' })));
  // A job stuck on "uploading" from a closed session goes back to the review list.
  for (const j of jobs) if (j.status === 'uploading' && !state.running) j.status = 'error', j.error = j.error || 'The last upload was interrupted.';
  jobs.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
  state.jobs = jobs;
}

async function refresh() {
  await loadJobs();
  const ids = new Set(state.jobs.map((j) => j.id));
  for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
  render();
  prefetchVideos();
}

// ---------- rendering ----------
function render() {
  renderMode();
  renderFolder();
  renderTabs();
  renderToolbar();
  renderMain();
}

function renderMode() {
  document.querySelectorAll('#modeToggle button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.settings.mode));
}

function renderFolder() {
  const bar = $('#folderBar');
  if (!state.conn) {
    bar.className = 'folderbar bad';
    bar.innerHTML = `<div><strong>Not connected to Google Drive yet.</strong> <span class="label">Paste your connection link on the Settings tab.</span></div>
      <button class="btn primary" data-tab="settings">Open Settings</button>`;
  } else if (!state.connOk) {
    bar.className = 'folderbar bad';
    bar.innerHTML = `<div><strong>Could not reach Google Drive.</strong> <span class="label">${esc(state.connError)}</span></div>
      <button class="btn primary" data-action="refresh">Try again</button>`;
  } else {
    const inbox = state.jobs.filter((j) => j.source === 'inbox').length;
    bar.className = 'folderbar';
    bar.innerHTML = `<div><span class="label">Connected to Google Drive:</span> <strong>Influencer Video Drop</strong> <span class="label">(${inbox} team videos)</span></div>
      <div class="row"><button class="btn small" data-action="refresh">Check for new videos</button></div>`;
  }
}

function countFor(tab) {
  return tab.statuses ? state.jobs.filter((j) => tab.statuses.includes(j.status)).length : '';
}

function renderTabs() {
  $('#tabs').innerHTML = TABS.map((t) => `<button class="${state.tab === t.key ? 'on' : ''}" data-tab="${t.key}">${t.label}${t.statuses ? `<span class="count">${countFor(t)}</span>` : ''}</button>`).join('');
}

function filmerName(job) { return job.filmer || (job.source === 'manual' ? 'You' : 'Unknown'); }

function visibleJobs() {
  const tab = TABS.find((t) => t.key === state.tab);
  if (!tab || !tab.statuses) return [];
  return state.jobs.filter((j) => tab.statuses.includes(j.status) && (state.filmer === 'all' || filmerName(j) === state.filmer));
}

function selectedJobs() {
  return visibleJobs().filter((j) => state.selected.has(j.id));
}

function renderToolbar() {
  const tb = $('#toolbar');
  if (state.tab === 'settings' || state.tab === 'pay') { tb.innerHTML = ''; return; }
  const readyCount = state.jobs.filter((j) => j.status === 'ready').length;
  const newCount = state.jobs.filter((j) => j.status === 'new').length;
  const dis = state.running || state.busy ? 'disabled' : '';
  const tab = TABS.find((t) => t.key === state.tab);
  const filmers = [...new Set(state.jobs.filter((j) => tab.statuses.includes(j.status)).map(filmerName))].sort();
  const sel = selectedJobs().length;
  const shown = visibleJobs().length;
  const bulk = state.tab === 'review'
    ? `<button class="btn primary" data-action="bulk-approve" ${dis || (sel ? '' : 'disabled')}>Approve selected (${sel})</button>
       <button class="btn go" data-action="bulk-approve-upload" ${dis || (sel ? '' : 'disabled')}>Approve and upload selected (${sel})</button>`
    : state.tab === 'ready'
      ? `<button class="btn go" data-action="bulk-upload" ${dis || (sel ? '' : 'disabled')}>Upload selected (${sel})</button>`
      : '';
  tb.innerHTML = `
    <div class="row wrap" style="width:100%">
      <label class="row" style="margin:0;font-weight:600">Filmer
        <select id="filmerFilter" style="width:auto;margin:0 0 0 6px">
          <option value="all">Everyone</option>
          ${filmers.map((f) => `<option ${state.filmer === f ? 'selected' : ''}>${esc(f)}</option>`).join('')}
        </select>
      </label>
      ${shown && (state.tab === 'review' || state.tab === 'ready') ? `<button class="btn small" data-action="select-all">${sel === shown ? 'Clear selection' : `Select all shown (${shown})`}</button>` : ''}
      ${bulk}
      <span class="grow"></span>
      <button class="btn" data-action="add-manual" ${dis}>Add my own video</button>
      <button class="btn" data-action="auto-prep" ${dis || (newCount ? '' : 'disabled')} title="Looks up each product, writes a title, and picks the thumbnail for every video waiting for review.">Auto-fill titles and thumbnails (${newCount})</button>
      <button class="btn go" data-action="upload-all" ${dis || (readyCount ? '' : 'disabled')}>Upload all approved (${readyCount})</button>
    </div>
    ${state.busy ? `<div class="sub" style="width:100%">${esc(state.busy)}</div>` : ''}`;
}

function jobRow(job) {
  const st = STATUS[job.status] || STATUS.new;
  const n = job.asins?.length || 0;
  const canUpload = !state.running && (n > 0 || job.upcs?.length) && ['new', 'ready', 'error'].includes(job.status);
  const pickable = state.tab === 'review' || state.tab === 'ready';
  return `<div class="job">
    <div class="row" style="align-items:flex-start">
      ${pickable ? `<input type="checkbox" class="pick" data-id="${esc(job.id)}" ${state.selected.has(job.id) ? 'checked' : ''} style="margin-top:3px">` : ''}
      <div>
      <div class="id">${esc(job.id)}</div>
      <div class="who">${esc(job.filmer || (job.source === 'manual' ? 'You' : 'Unknown'))}</div>
      <span class="badge ${st.cls}">${st.label}</span>
      ${job.source === 'inbox' && state.prefetched?.has(job.id) ? '<div class="sub">Ready to review</div>' : ''}
      </div>
    </div>
    <div>
      <div class="title ${job.title ? '' : 'missing'}">${esc(job.title || job.titleIdea || 'No title yet')}</div>
      <div class="meta">${n ? `${n} product${n > 1 ? 's' : ''}: ${esc(job.asins.join(', '))}` : job.upcs?.length ? `Barcode ${esc(job.upcs.join(', '))} (matched to Amazon when you review)` : '<span style="color:var(--err)">No ASINs yet</span>'} · ${esc(fmtDate(job.submittedAt))}${job.uploadedAt ? ` · uploaded ${esc(fmtDate(job.uploadedAt))}` : ''}</div>
      ${job.error ? `<div class="err">${esc(job.error)}</div>` : ''}
      ${job.warnings?.length ? `<div class="warn">${esc(job.warnings.join(' '))}</div>` : ''}
      ${!['draft', 'uploaded'].includes(job.status) && onStorefront(job.asins).length ? `<div class="warn">Already on your storefront: ${onStorefront(job.asins).map((x) => esc(x.asin) + (x.title ? ' ("' + esc(x.title) + '")' : '')).join(', ')}</div>` : ''}
      ${job.status === 'rejected' && job.reviewerNote ? `<div class="meta">Note: ${esc(job.reviewerNote)}</div>` : ''}
    </div>
    <div class="actions">
      <button class="btn small" data-action="open" data-id="${esc(job.id)}">Review</button>
      ${canUpload ? `<button class="btn small go" data-action="upload-one" data-id="${esc(job.id)}">Upload now</button>` : ''}
      ${job.status === 'rejected' || job.status === 'draft' || job.status === 'uploaded' ? `<button class="btn small ghost" data-action="reopen" data-id="${esc(job.id)}">Move back to review</button>` : ''}
      ${!state.running && ['new', 'ready', 'error'].includes(job.status) && job.uploadedAt ? `<button class="btn small ghost" data-action="mark-done" data-id="${esc(job.id)}" title="Already on Amazon? Move it to Done without uploading again.">Move to Done</button>` : ''}
    </div>
  </div>`;
}

// ---------- paying filmers ----------
const money2 = (n) => '$' + (Number(n) || 0).toFixed(2);

async function loadPayroll() {
  if (!state.conn || !state.connOk) { state.payroll = { rows: [], error: 'Connect to your web app on the Settings tab first.' }; return; }
  try { state.payroll = await api(state.conn, { action: 'payroll' }); }
  catch (e) { state.payroll = { rows: [], error: e.message }; }
}

function renderPay() {
  const main = $('#main');
  const pr = state.payroll;
  if (!pr) { main.innerHTML = '<div class="empty">Loading pay...</div>'; loadPayroll().then(() => { if (state.tab === 'pay') renderPay(); }); return; }
  if (pr.error) { main.innerHTML = `<div class="empty">${esc(pr.error)}</div>`; return; }
  state.paySel = state.paySel || new Set();
  const groups = {};
  for (const r of pr.rows) (groups[r.filmer] = groups[r.filmer] || []).push(r);
  const names = Object.keys(groups).sort();
  const totalOwed = pr.rows.filter((r) => !r.paidAt).reduce((a, r) => a + r.pay, 0);
  const selRows = pr.rows.filter((r) => state.paySel.has(r.id));
  const selTotal = selRows.reduce((a, r) => a + r.pay, 0);
  const showPaid = !!state.showPaid;
  main.innerHTML = `<div class="paybar">
      <div><strong>Owed to everyone: ${money2(totalOwed)}</strong> <span class="sub">(${pr.rows.filter((r) => !r.paidAt).length} approved videos not paid yet, ${money2(pr.rate)} each)</span></div>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <span><strong>Selected: ${selRows.length} video${selRows.length === 1 ? '' : 's'}, ${money2(selTotal)}</strong></span>
        <input id="payMethod" placeholder="How you paid (Venmo, PayPal, Zelle, cash...)" value="${esc(state.payMethod || '')}" style="min-width:260px">
        <button class="btn go" data-action="pay-mark" ${selRows.some((r) => !r.paidAt) ? '' : 'disabled'}>Mark selected paid</button>
        <button class="btn small ghost" data-action="pay-undo" ${selRows.some((r) => r.paidAt) ? '' : 'disabled'}>Undo paid on selected</button>
        <label class="check" style="margin-left:auto"><input type="checkbox" id="payShowPaid" ${showPaid ? 'checked' : ''}> Show paid videos</label>
        <button class="btn small" data-action="pay-refresh">Refresh</button>
      </div>
    </div>` + (names.length ? names.map((n) => {
      const rows = groups[n].filter((r) => showPaid || !r.paidAt);
      const owed = groups[n].filter((r) => !r.paidAt);
      const paid = groups[n].filter((r) => r.paidAt);
      const allSel = owed.length && owed.every((r) => state.paySel.has(r.id));
      return `<div class="paygroup">
        <div class="row" style="justify-content:space-between;align-items:center">
          <div><strong>${esc(n)}</strong> <span class="sub">owed ${money2(owed.reduce((a, r) => a + r.pay, 0))} for ${owed.length} video${owed.length === 1 ? '' : 's'} · paid ${money2(paid.reduce((a, r) => a + r.pay, 0))} so far</span></div>
          ${owed.length ? `<button class="btn small" data-action="pay-select-filmer" data-filmer="${esc(n)}">${allSel ? 'Clear' : 'Select all owed'} (${money2(owed.reduce((a, r) => a + r.pay, 0))})</button>` : ''}
        </div>
        ${rows.length ? `<table class="paytable">${rows.map((r) => `<tr class="${r.paidAt ? 'paid' : ''}">
          <td><input type="checkbox" class="paypick" data-id="${esc(r.id)}" ${state.paySel.has(r.id) ? 'checked' : ''}></td>
          <td>${esc(r.id)}</td>
          <td>${esc(r.title || r.asins)}</td>
          <td>approved ${esc(fmtDate(r.approvedAt || r.submittedAt))}</td>
          <td>${money2(r.pay)}</td>
          <td>${r.paidAt ? `Paid ${esc(fmtDate(r.paidAt))}${r.paidNote ? ' (' + esc(r.paidNote) + ')' : ''}` : '<span style="color:var(--err)">Not paid</span>'}</td>
        </tr>`).join('')}</table>` : '<div class="sub">All paid up.</div>'}
      </div>`;
    }).join('') : '<div class="empty">No approved videos yet. Pay shows up here once you approve team videos.</div>');
}

async function markPaid(undo) {
  const ids = [...state.paySel].filter((id) => {
    const r = state.payroll.rows.find((x) => x.id === id);
    return r && (undo ? r.paidAt : !r.paidAt);
  });
  if (!ids.length) return;
  const method = ($('#payMethod')?.value || '').trim();
  state.payMethod = method;
  try {
    const res = await api(state.conn, { action: undo ? 'unpay' : 'pay' }, { action: undo ? 'unpay' : 'pay', ids, method });
    toast((undo ? 'Undid payment on ' : 'Marked paid: ') + res.totals.map((t) => `${t.filmer} ${money2(t.amount)} (${t.videos})`).join(', ') + '. Logged on your Payments tab.', 'ok');
    state.paySel.clear();
    await loadPayroll();
    renderPay();
  } catch (e) { toast('Could not save: ' + e.message, 'err'); }
}

function renderMain() {
  const main = $('#main');
  if (state.tab === 'settings') { renderSettings(); return; }
  if (state.tab === 'pay') { renderPay(); return; }
  const list = visibleJobs();
  if (!list.length) {
    const msg = {
      review: state.connOk ? 'Nothing waiting. New team videos show up here.' : 'Connect to Google Drive (Settings tab) to see team videos.',
      ready: 'Approve videos on the "To review" tab and they will wait here for upload.',
      done: 'Uploaded videos will be listed here.',
      rejected: 'No rejected videos.'
    }[state.tab];
    main.innerHTML = `<div class="empty">${msg}</div>`;
    return;
  }
  main.innerHTML = list.map(jobRow).join('');
}

function renderSettings() {
  const s = state.settings;
  $('#main').innerHTML = `<form class="settings" id="settingsForm">
    <h2>Settings</h2>
    <h3>Google Drive connection</h3>
    <label>Connection link
      <input type="password" name="connLink" value="${esc(state.conn ? state.conn.url + '?api=1&key=' + state.conn.key : '')}" autocomplete="off">
      <span class="hint">${state.connOk ? 'Connected.' : 'Paste the private link from your Influencer Video Drop setup. It starts with https://script.google.com.'}</span>
    </label>
    <h3>Uploading</h3>
    <label>Seconds between uploads in a batch
      <input type="number" name="delaySec" min="0" max="600" value="${s.delaySec}">
      <span class="hint">0 = back to back (each upload still waits for Amazon to finish saving first). If you set a number, each wait is randomly a little shorter or longer. 0 is fine. If Amazon ever asks you to prove you're human, the upload waits for you to finish it and then keeps going.</span>
    </label>
    <label class="check"><input type="checkbox" name="closeTabAfter" ${s.closeTabAfter ? 'checked' : ''}> Close the Amazon tab after a successful upload</label>
    <label class="check"><input type="checkbox" name="removeAutoCaption" ${s.removeAutoCaption ? 'checked' : ''}> Remove Amazon's auto-generated caption before setting our title</label>
    <label class="check"><input type="checkbox" name="allowFirstResult" ${s.allowFirstResult ? 'checked' : ''}> If Amazon search does not show the exact ASIN, tag the first result and flag it for me</label>

    <h3>Titles</h3>
    <label>Max title length
      <input type="number" name="titleMaxLen" min="30" max="60" value="${s.titleMaxLen}">
      <span class="hint">Amazon allows up to 60 characters.</span>
    </label>
    <label>AI title helper
      <select name="aiProvider">
        <option value="none" ${s.aiProvider === 'none' ? 'selected' : ''}>Off (use built-in templates)</option>
        <option value="xai" ${s.aiProvider === 'xai' ? 'selected' : ''}>Grok (xAI)</option>
        <option value="anthropic" ${s.aiProvider === 'anthropic' ? 'selected' : ''}>Claude (Anthropic API)</option>
      </select>
    </label>
    <label>API key
      <input type="password" name="aiKey" value="${esc(s.aiKey)}" autocomplete="off">
      <span class="hint">Stored only in this Chrome profile. Get a Grok key at console.x.ai.</span>
    </label>
    <label>Model (leave blank for the default)
      <input type="text" name="aiModel" value="${esc(s.aiModel)}" placeholder="grok-4.3 or claude-haiku-5-5">
    </label>
    <label class="check"><input type="checkbox" name="aiAutoFill" ${s.aiAutoFill ? 'checked' : ''}> Use AI when I click "Auto-fill titles and thumbnails"</label>

    <h3>Parent ASINs</h3>
    <label>When a product has variations (a parent ASIN)
      <select name="parentMode">
        <option value="both" ${s.parentMode === 'both' ? 'selected' : ''}>Tag both the product and its parent (default)</option>
        <option value="child" ${s.parentMode === 'child' ? 'selected' : ''}>Tag only the exact product the filmer picked</option>
        <option value="parent" ${s.parentMode === 'parent' ? 'selected' : ''}>Tag only the parent</option>
      </select>
      <span class="hint">You can also switch this on any single video in the review panel.</span>
    </label>
    <h3>Thumbnails</h3>
    <label class="check"><input type="checkbox" name="autoThumb" ${s.autoThumb ? 'checked' : ''}> Make a thumbnail from the best video frame when the filmer did not send one</label>
    <label>Default thumbnail look (used by Auto-fill and bulk approve)
      <select name="thumbTemplate">
        <option value="Mix it up" ${s.thumbTemplate === 'Mix it up' ? 'selected' : ''}>Mix it up (a different look each video)</option>
        ${THUMB_TEMPLATES.map((t) => `<option ${s.thumbTemplate === t.name ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
      </select>
    </label>
    <div class="row end"><button class="btn primary" type="submit">Save settings</button></div>
  </form>`;
}

// ---------- drawer (review one video) ----------
function closeDrawer() {
  const d = state.drawer;
  if (d) {
    d.grabber?.dispose();
    if (d.url) URL.revokeObjectURL(d.url);
  }
  state.drawer = null;
  $('#drawer').classList.add('hidden');
  $('#scrim').classList.add('hidden');
  $('#drawer').innerHTML = '';
}

async function openDrawer(job) {
  closeDrawer();
  const s = state.settings;
  let file = null;
  if (job.source === 'manual' || job._videoId) {
    try {
      file = await getVideoFile(job, (p) => toast(`Downloading ${job.id} from Drive: ${Math.round(p * 100)}%`));
    } catch (e) {
      toast('Could not download the video: ' + e.message, 'err');
    }
  }
  const d = { job, file, url: file ? URL.createObjectURL(file) : null, grabber: null };
  state.drawer = d;
  if (!job.thumbMode) job.thumbMode = job._thumbId ? 'filmer' : (s.autoThumb ? 'frame' : 'none');
  applyDefaultLook(job);

  const el = $('#drawer');
  el.innerHTML = `
    <div class="drawer-head">
      <div>
        <h2 style="margin:0">${esc(job.id)}</h2>
        <div class="sub">${esc(job.filmer || (job.source === 'manual' ? 'Your video' : 'Unknown filmer'))} · ${esc(fmtDate(job.submittedAt))} · ${esc(job.video || file?.name || '')}</div>
      </div>
      <button class="btn small ghost" data-action="close-drawer">Close</button>
    </div>
    ${d.url ? `<video id="dVideo" src="${d.url}" controls preload="metadata"></video>` : `<div class="empty">The video could not be loaded.${job.video ? ` Looking for: ${esc(job.video)}.` : ''} Close this and try again in a minute.</div>`}
    ${job.titleIdea || job.notes ? `<h3>From the filmer</h3><div class="note">${job.titleIdea ? `<div><strong>Title idea:</strong> ${esc(job.titleIdea)}</div>` : ''}${job.notes ? `<div><strong>Notes:</strong> ${esc(job.notes)}</div>` : ''}</div>` : ''}
    ${job.source === 'inbox' ? (job.rights?.signedName
      ? `<p class="sub">Video rights signed by <strong>${esc(job.rights.signedName)}</strong> on ${esc(fmtDate(job.rights.agreedAt))} (agreement ${esc(job.rights.version || '')}).</p>`
      : `<p class="sub" style="color:var(--err)">No video rights sign-off on file for this video. It did not come through the portal.</p>`) : ''}

    <h3>Products to tag</h3>
    <label>ASINs or Amazon links (one per line)
      <textarea id="dAsins" rows="2">${esc((job.asins || []).join('\n'))}</textarea>
    </label>
    <div class="products" id="dProducts"><div class="sub">Looking up products...</div></div>

    <h3>Title</h3>
    <label>Video title <span class="counter" id="dCount"></span>
      <input type="text" id="dTitle" maxlength="${s.titleMaxLen + 20}" value="${esc(job.title || '')}">
    </label>
    <div class="row wrap">
      <span class="sub">Ideas (click one to use it):</span>
      ${aiReady(s) ? '<button class="btn small" data-action="ai-titles">Ask AI for more</button>' : '<span class="sub">Turn on Grok or Claude in Settings for AI ideas.</span>'}
    </div>
    <div class="chips" id="dIdeas"></div>

    <h3>Thumbnail</h3>
    <div class="thumbwrap">
      <div>
        <div class="radios">
          <label><input type="radio" name="dThumbMode" value="frame" ${job.thumbMode === 'frame' ? 'checked' : ''}> Frame from the video</label>
          ${job._thumbId ? `<label><input type="radio" name="dThumbMode" value="filmer" ${job.thumbMode === 'filmer' ? 'checked' : ''}> Filmer's thumbnail</label>` : ''}
          <label><input type="radio" name="dThumbMode" value="none" ${job.thumbMode === 'none' ? 'checked' : ''}> Let Amazon pick</label>
        </div>
        <div class="sub" style="margin-top:8px">1. Click a frame:</div>
        <div class="frames" id="dFrames"><span class="sub">${d.url ? 'Finding the best frames...' : ''}</span></div>
        <button class="btn small" data-action="use-current-frame" ${d.url ? '' : 'disabled'}>Or use the frame showing in the player</button>
        <div class="sub" style="margin-top:10px">2. Click a look:</div>
        <div class="looks" id="dLooks"></div>
        <label style="margin-top:10px">Text on thumbnail (you can edit it)
          <input type="text" id="dOverlay" value="${esc(job.overlayText || '')}" placeholder="WORTH IT?">
        </label>
        <label>Text position
          <select id="dOverlayPos">${['top', 'middle', 'bottom'].map((p) => `<option ${job.overlayPos === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
        </label>
      </div>
      <div>
        <canvas id="dThumb" width="640" height="360"></canvas>
        <div class="sub" id="dThumbNote"></div>
      </div>
    </div>

    <h3>Note to the filmer (shows in their portal)</h3>
    <textarea id="dNote" rows="2" placeholder="Optional. Required if you reject the video.">${esc(job.reviewerNote || '')}</textarea>
    ${job.error ? `<p class="err" style="color:var(--err)">Last problem: ${esc(job.error)}</p>` : ''}

    <div class="drawer-foot">
      ${job.source === 'manual' ? '<button class="btn danger ghost" data-action="delete-manual">Delete</button>' : ''}
      <button class="btn danger" data-action="reject">Reject</button>
      <button class="btn" data-action="save">Save</button>
      <button class="btn primary" data-action="approve">Approve</button>
      <button class="btn go" data-action="approve-upload" ${state.running ? 'disabled' : ''}>Approve and upload now</button>
    </div>`;
  el.classList.remove('hidden');
  $('#scrim').classList.remove('hidden');
  updateCounter();

  if (file) {
    d.grabber = new FrameGrabber(file);
    d.grabber.ready.then(async () => {
      if (job.frameTime == null) job.frameTime = 0; // default: the very first frame
      if (state.drawer !== d) return;
      await drawPreview();
      let frames = await d.grabber.topFrames(4);
      if (!frames.some((f) => f.t < 0.05)) frames = [{ t: 0, canvas: await d.grabber.canvasAt(0, {}) }, ...frames.slice(0, 3)];
      if (state.drawer !== d) return;
      d.frames = frames;
      renderFramePicker();
    }).catch((e) => { if (state.drawer === d) $('#dThumbNote').textContent = e.message; });
  }
  drawPreview();
  refreshProductsAndIdeas(d);
}

async function refreshProductsAndIdeas(d) {
  const job = d.job;
  const box = $('#dProducts');
  if (!job.asins.length && job.upcs?.length) {
    box.innerHTML = '<div class="sub">Matching the scanned barcode to an Amazon product...</div>';
    await matchUpcs(job);
    if (state.drawer !== d) return;
    if (job.asins.length) $('#dAsins').value = job.asins.join('\n');
  }
  if (!job.asins.length) { box.innerHTML = '<div class="sub" style="color:var(--err)">Add at least one ASIN.</div>'; renderIdeas([]); return; }
  box.innerHTML = '<div class="sub">Looking up products...</div>';
  let products = await loadProducts(job);
  if (state.drawer !== d) return;
  if (job._asinsChanged) { $('#dAsins').value = job.asins.join('\n'); job._asinsChanged = false; }
  if (job.status === 'new' && applyParentMode(job, products)) {
    $('#dAsins').value = job.asins.join('\n');
    products = await loadProducts(job, true);
    if (state.drawer !== d) return;
  }
  box.innerHTML = products.map((p) => `<div class="product">
      ${p.image ? `<img src="${esc(p.image)}" alt="">` : '<div></div>'}
      <div><a href="https://www.amazon.com/dp/${esc(p.asin)}" target="_blank"><strong>${esc(p.asin)}</strong></a>
      ${p.title ? `<div class="ptitle">${esc(p.title)}</div>` : `<div class="perr">${esc(p.error || 'Not found')}</div>`}
      ${job.status !== 'draft' && job.status !== 'uploaded' && (state.storefront || {})[p.asin] !== undefined ? `<div class="sub" style="color:var(--err)">Already on your storefront${state.storefront[p.asin] ? ': "' + esc(state.storefront[p.asin]) + '"' : ''}</div>` : ''}
      ${p.parentAsin ? `<div class="sub">Has variations. Parent ASIN: <a href="https://www.amazon.com/dp/${esc(p.parentAsin)}" target="_blank">${esc(p.parentAsin)}</a>
        ${job.asins.includes(p.parentAsin) ? ' (tagged)' : ` <button class="btn small" data-action="parent-swap" data-child="${esc(p.asin)}" data-parent="${esc(p.parentAsin)}">Use parent instead</button>
        <button class="btn small ghost" data-action="parent-add" data-parent="${esc(p.parentAsin)}">Tag both</button>`}</div>`
        : p.title ? `<div class="sub">${p.selfParent ? 'Amazon lists this product as its own parent, so there is no separate parent ASIN to tag.' : p.hasVariations ? `Has variations, but the parent ASIN wasn't found on the page. Paste it on its own line above if you know it. <button class="btn small ghost" data-action="copy-clues" data-asin="${esc(p.asin)}">Copy page clues</button>` : 'No variations (no parent ASIN).'}</div>` : ''}</div>
    </div>`).join('');
  d.ideas = templateTitles(products.filter((p) => p.title), job.titleIdea, state.settings.titleMaxLen);
  renderIdeas(d.ideas);
  if (!$('#dTitle').value && d.ideas[0]) { $('#dTitle').value = d.ideas[0]; updateCounter(); }
}

function renderIdeas(ideas) {
  $('#dIdeas').innerHTML = ideas.length ? ideas.map((t) => `<button class="chip" data-action="use-title" data-title="${esc(t)}">${esc(t)}</button>`).join('') : '<span class="sub">Ideas show up once the products are found.</span>';
}

function updateCounter() {
  const t = $('#dTitle');
  if (!t) return;
  const max = state.settings.titleMaxLen;
  const c = $('#dCount');
  c.textContent = `${t.value.length} / ${max}`;
  c.classList.toggle('over', t.value.length > max);
}

async function drawPreview() {
  const d = state.drawer;
  if (!d) return;
  const job = d.job;
  const cv = $('#dThumb');
  const note = $('#dThumbNote');
  const ctx = cv.getContext('2d');
  const paint = (src) => {
    cv.width = src.width; cv.height = src.height;
    ctx.drawImage(src, 0, 0);
  };
  const opts = { overlayText: job.overlayText, overlayPos: job.overlayPos, overlayStyle: job.overlayStyle };
  try {
    if (job.thumbMode === 'none') {
      cv.width = 640; cv.height = 360; ctx.fillStyle = '#222'; ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = '#aaa'; ctx.font = '20px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('Amazon will pick the thumbnail', 320, 185);
      note.textContent = '';
    } else if (job.thumbMode === 'filmer' && job._thumbId) {
      const blob = await filmerThumb(job);
      const bmp = await createImageBitmap(blob);
      paint(renderCanvas(bmp, opts));
      note.textContent = 'Using the image the filmer sent.';
    } else if (d.grabber) {
      await d.grabber.ready;
      const base = await d.grabber.canvasAt(job.frameTime ?? 0, {});
      if (state.drawer !== d) return;
      paint(renderCanvas(base, opts));
      note.textContent = `Frame at ${(job.frameTime ?? 0).toFixed(1)} seconds.`;
      renderLookPicker(base);
    }
  } catch (e) {
    note.textContent = e.message;
  }
}

function renderFramePicker() {
  const d = state.drawer;
  if (!d || !d.frames) return;
  const box = $('#dFrames');
  box.innerHTML = '';
  d.frames.forEach((f) => {
    const c = f.canvas;
    c.className = 'pickable' + (Math.abs((d.job.frameTime ?? -1) - f.t) < 0.05 ? ' on' : '');
    c.title = `${f.t.toFixed(1)} seconds`;
    c.onclick = () => {
      d.job.frameTime = f.t;
      d.job.thumbMode = 'frame';
      const r = document.querySelector('input[name="dThumbMode"][value="frame"]'); if (r) r.checked = true;
      renderFramePicker();
      drawPreview();
    };
    box.appendChild(c);
  });
}

function renderLookPicker(base) {
  const d = state.drawer;
  if (!d) return;
  const box = $('#dLooks');
  box.innerHTML = '';
  THUMB_TEMPLATES.forEach((t) => {
    const c = renderCanvas(base, t);
    const on = (d.job.overlayText || '') === t.overlayText && (d.job.overlayStyle || 'yellow') === t.overlayStyle;
    c.className = 'pickable' + (on ? ' on' : '');
    c.title = t.name;
    c.onclick = () => {
      d.job.overlayText = t.overlayText; d.job.overlayPos = t.overlayPos; d.job.overlayStyle = t.overlayStyle;
      $('#dOverlay').value = t.overlayText;
      $('#dOverlayPos').value = t.overlayPos;
      drawPreview();
    };
    box.appendChild(c);
  });
}

function collectDrawer() {
  const d = state.drawer;
  const job = d.job;
  job.asins = parseAsins($('#dAsins').value);
  job.title = cleanTitle($('#dTitle').value);
  job.overlayText = $('#dOverlay').value;
  job.overlayPos = $('#dOverlayPos').value;
  job.thumbMode = document.querySelector('input[name="dThumbMode"]:checked')?.value || 'none';
  job.reviewerNote = $('#dNote').value.trim();
  return job;
}

function validateForUpload(job) {
  if (!job.asins.length) return 'Add at least one ASIN.';
  if (!job.title && !job.autoTitle) return 'Add a title.';
  if (job.title.length > state.settings.titleMaxLen) return `The title is longer than ${state.settings.titleMaxLen} characters.`;
  return '';
}

// ---------- thumbnails for upload ----------
async function buildThumb(job, file) {
  const s = state.settings;
  const mode = job.thumbMode || (job._thumbId ? 'filmer' : (s.autoThumb ? 'frame' : 'none'));
  applyDefaultLook(job);
  const opts = { overlayText: job.overlayText, overlayPos: job.overlayPos || 'bottom', overlayStyle: job.overlayStyle || 'yellow' };
  if (mode === 'none') return null;
  if (mode === 'filmer' && job._thumbId) return imageToJpeg(await filmerThumb(job), opts);
  const g = new FrameGrabber(file);
  try {
    await g.ready;
    const t = job.frameTime ?? 0;
    return await canvasToJpeg(await g.canvasAt(t, opts));
  } finally {
    g.dispose();
  }
}

// ---------- actions ----------
async function setStatus(job, status, extra = {}) {
  Object.assign(job, { status }, extra);
  await saveJob(job);
}

async function uploadJob(job, { reuseTabId = null, last = true } = {}) {
  const s = state.settings;
  await matchUpcs(job);
  if (!job.asins?.length) throw new Error('No ASINs on this video yet.');
  const file = await getVideoFile(job, (p) => log(`${job.id}: downloading from Drive ${Math.round(p * 100)}%`));
  if (!file) throw new Error('The video file is missing.');
  if (!job.title) {
    const products = await loadProducts(job);
    const ideas = templateTitles(products.filter((p) => p.title), job.titleIdea, s.titleMaxLen);
    job.title = (job.titleIdea ? ideas[0] : pickVaried(ideas.slice(0, 8), 'title')) || '';
    if (!job.title) job.autoTitle = true;
  }
  if (!job._products) await loadProducts(job).catch(() => {}); // names help match Amazon's tag search
  let thumb = null;
  try { thumb = await buildThumb(job, file); }
  catch (e) { log(`${job.id}: thumbnail skipped (${e.message})`); }

  await setStatus(job, 'uploading', { error: '', warnings: [] });
  render();
  const res = await uploadToAmazon({
    videoFile: file, thumbBlob: thumb, asins: job.asins, title: cleanTitle(job.title), autoTitle: !job.title, maxLen: s.titleMaxLen, settings: s,
    reuseTabId, closeWhenDone: last,
    // Parent ASINs we added ourselves: if Amazon's tag search can't find one, skip it instead of failing.
    optionalAsins: (job._products || []).map((p) => p.parentAsin).filter((a) => a && job.asins.includes(a)),
    expectTitles: Object.fromEntries((job._products || []).filter((p) => p.title).map((p) => [p.asin, p.title])),
    onStep: (t) => log(`${job.id}: ${t}`)
  });
  if (res.ok) {
    await setStatus(job, s.mode === 'submit' ? 'uploaded' : 'draft', { uploadedAt: new Date().toISOString(), warnings: res.warnings, error: '' });
    state.uploadedHere = state.uploadedHere || {};
    for (const a of job.asins) state.uploadedHere[a] = (job.title || '') + ' (' + job.id + ')';
    if (res.title && !job.title) { job.title = res.title; saveJob(job).catch(() => {}); }
    if (job.source === 'inbox') forgetVideo(job);
    log(`${job.id}: done${res.warnings.length ? ' (with notes)' : ''}`);
  } else {
    await setStatus(job, 'error', { error: res.reason, warnings: res.warnings });
    log(`${job.id}: FAILED: ${res.reason}`);
  }
  render();
  return res;
}

async function runQueue(jobs) {
  if (state.running || !jobs.length) return;
  state.running = true;
  state.stopAsked = false;
  $('#runLines').innerHTML = '';
  $('#runLog').classList.remove('hidden');
  $('#runTitle').textContent = `Uploading ${jobs.length} video${jobs.length > 1 ? 's' : ''} (${state.settings.mode === 'submit' ? 'submit' : 'draft'} mode)`;
  render();
  let ok = 0, bad = 0, amazonTab = null;
  for (let i = 0; i < jobs.length; i++) {
    if (state.stopAsked) { log('Stopped.'); break; }
    try {
      // A fresh Amazon tab for every video, closed after it saves: exactly what Multiseller Pro does.
      const r = await uploadJob(jobs[i], { reuseTabId: null, last: true });
      if (r && r.tabId) amazonTab = r.tabId;
      r.ok ? ok++ : bad++;
    } catch (e) {
      bad++;
      await setStatus(jobs[i], 'error', { error: e.message }).catch(() => {});
      log(`${jobs[i].id}: FAILED: ${e.message}`);
    }
    if (i < jobs.length - 1 && !state.stopAsked) {
      // Single uploads always work; back-to-back ones trip Amazon's "are you human" check.
      // So space them out like separate single uploads: the set time, give or take a third, at random.
      const base = Number(state.settings.delaySec) || 0;
      const settle = base ? Math.round(base * (0.67 + Math.random() * 0.66)) : 2 + Math.round(Math.random() * 2);
      for (let left = settle; left > 0 && !state.stopAsked; left -= 15) {
        log(`Next upload in ${left} seconds`);
        await sleep(Math.min(15, left) * 1000);
      }
    }
  }
  state.running = false;
  $('#runTitle').textContent = `Finished: ${ok} uploaded, ${bad} need attention`;
  toast(`Finished: ${ok} uploaded, ${bad} need attention`, bad ? 'err' : 'ok');
  render();
}

// Product details come from your web app (Google's servers), never from this browser,
// so bulk prep is safe: nothing here reads Amazon pages as you.
async function prepJob(job, { bulk = false } = {}) {
  const s = state.settings;
  const opts = {};
  await matchUpcs(job);
  if (job.asins.length && applyParentMode(job, await loadProducts(job, false, opts))) await loadProducts(job, true);
  if (job.asins.length && !job.title) {
    const products = (await loadProducts(job, false, opts)).filter((p) => p.title);
    let ideas = templateTitles(products, job.titleIdea, s.titleMaxLen);
    if (s.aiAutoFill && aiReady(s) && products.length) {
      try { const ai = await aiTitles(products, job, s); if (ai.length) ideas = [...ai, ...ideas]; } catch (e) { console.warn(e); }
    }
    // The filmer's own idea wins. Otherwise pick a different title style than last time.
    if (job.titleIdea && ideas[0]) job.title = ideas[0];
    else if (ideas.length) job.title = pickVaried(ideas.slice(0, 8), 'title');
    else job.autoTitle = true; // filled in on Amazon's page from the tagged product's name
  }
  if (!job.thumbMode) job.thumbMode = job._thumbId ? 'filmer' : (s.autoThumb ? 'frame' : 'none');
  applyDefaultLook(job);
  if (job.thumbMode === 'frame' && job.frameTime == null) job.frameTime = 0; // default: the very first frame
}

async function autoPrep() {
  const list = state.jobs.filter((j) => j.status === 'new');
  let n = 0;
  for (const job of list) {
    n++;
    state.busy = `Auto-filling ${n} of ${list.length}...`;
    renderToolbar();
    try { await prepJob(job, { bulk: true }); await saveJob(job); }
    catch (e) { console.warn('Auto-fill failed for', job.id, e); }
  }
  state.busy = '';
  toast(`Auto-filled ${list.length} video${list.length === 1 ? '' : 's'}. Review and approve them when you are ready.`, 'ok');
  render();
}

async function bulkApprove(andUpload) {
  const list = selectedJobs();
  const approved = [], skipped = [];
  let n = 0;
  for (const job of list) {
    n++;
    state.busy = `Getting ${job.id} ready (${n} of ${list.length})...`;
    renderToolbar();
    try {
      if (job.status !== 'ready') {
        await prepJob(job, { bulk: true });
        const problem = validateForUpload(job);
        if (problem) { skipped.push(`${job.id}: ${problem}`); await saveJob(job).catch(() => {}); continue; }
        await setStatus(job, 'ready', { error: '' });
      }
      approved.push(job);
    } catch (e) {
      skipped.push(`${job.id}: ${e.message}`);
    }
  }
  state.busy = '';
  state.selected.clear();
  render();
  if (skipped.length) toast(`Skipped ${skipped.length}: ${skipped.join(' | ')}`, 'err');
  if (andUpload && approved.length) runQueue(approved);
  else if (approved.length) toast(`Approved ${approved.length}. They are on the Approved tab.`, 'ok');
}

// Quietly load new team videos in the background so Review opens instantly.
async function prefetchVideos() {
  if (state.prefetching || !state.connOk) return;
  state.prefetching = true;
  state.prefetched = state.prefetched || new Set();
  try {
    for (const job of state.jobs.filter((j) => j.source === 'inbox' && ['new', 'ready', 'error'].includes(j.status))) {
      if (state.running) break;
      if (state.prefetched.has(job.id)) continue;
      try { await getVideo(state.conn, job); state.prefetched.add(job.id); renderMain(); }
      catch (e) { console.warn('Prefetch failed for', job.id, e); }
    }
  } finally {
    state.prefetching = false;
  }
}

async function addManual() {
  const file = $('#manualVideo').files[0];
  if (!file) return;
  const id = 'ME-' + Date.now().toString(36).toUpperCase();
  await idbSet('files', id, file);
  const job = {
    id, source: 'manual', filmer: 'You', asins: parseAsins($('#manualAsins').value),
    titleIdea: $('#manualTitle').value.trim(), notes: '', video: file.name, thumb: '',
    submittedAt: new Date().toISOString(), status: 'new'
  };
  await saveJob(job);
  $('#manualForm').reset();
  await refresh();
  openDrawer(state.jobs.find((j) => j.id === id));
}

// ---------- events ----------
document.addEventListener('click', async (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    state.tab = tabBtn.dataset.tab; state.selected.clear();
    if (state.tab === 'pay') state.payroll = null; // fresh numbers each time you open it
    render(); return;
  }

  const payPick = e.target.closest('input.paypick');
  if (payPick) {
    state.payMethod = $('#payMethod')?.value || state.payMethod;
    payPick.checked ? state.paySel.add(payPick.dataset.id) : state.paySel.delete(payPick.dataset.id);
    renderPay();
    return;
  }
  if (e.target.id === 'payShowPaid') { state.payMethod = $('#payMethod')?.value || state.payMethod; state.showPaid = e.target.checked; renderPay(); return; }

  const pick = e.target.closest('input.pick');
  if (pick) {
    pick.checked ? state.selected.add(pick.dataset.id) : state.selected.delete(pick.dataset.id);
    renderToolbar();
    return;
  }

  const modeBtn = e.target.closest('#modeToggle button');
  if (modeBtn) {
    const mode = modeBtn.dataset.mode;
    state.settings.mode = mode;
    state.settings.modeChosen = true;
    await saveSettings(state.settings);
    renderMode();
    return;
  }

  const a = e.target.closest('[data-action]');
  if (!a) return;
  const action = a.dataset.action;
  const job = a.dataset.id ? state.jobs.find((j) => j.id === a.dataset.id) : state.drawer?.job;

  try {
    switch (action) {
      case 'refresh': await connect(); await refresh(); toast(state.connOk ? 'Checked Google Drive.' : 'Could not reach Google Drive.', state.connOk ? '' : 'err'); break;
      case 'add-manual': $('#manualDialog').showModal(); break;
      case 'auto-prep': await autoPrep(); break;
      case 'select-all': {
        const shown = visibleJobs();
        if (selectedJobs().length === shown.length) state.selected.clear();
        else shown.forEach((j) => state.selected.add(j.id));
        render();
        break;
      }
      case 'bulk-approve': await bulkApprove(false); break;
      case 'bulk-approve-upload': {
        const n = selectedJobs().length;
        if (confirm(`Fill in any missing titles and thumbnails, approve, and upload ${n} video${n > 1 ? 's' : ''} in ${state.settings.mode === 'submit' ? 'SUBMIT' : 'draft'} mode? Keep this tab open while it runs.`)) await bulkApprove(true);
        break;
      }
      case 'bulk-upload': {
        const list = selectedJobs().filter((j) => j.status === 'ready');
        state.selected.clear();
        if (list.length && confirm(`Upload ${list.length} video${list.length > 1 ? 's' : ''} in ${state.settings.mode === 'submit' ? 'SUBMIT' : 'draft'} mode?`)) runQueue(list);
        else render();
        break;
      }
      case 'upload-all': {
        const list = state.jobs.filter((j) => j.status === 'ready');
        if (confirm(`Upload ${list.length} approved video${list.length > 1 ? 's' : ''} in ${state.settings.mode === 'submit' ? 'SUBMIT' : 'draft'} mode? Keep this tab open while it runs.`)) runQueue(list);
        break;
      }
      case 'upload-one': runQueue([job]); break;
      case 'open': openDrawer(job); break;
      case 'reopen': await setStatus(job, 'new', { error: '' }); render(); break;
      case 'copy-log': {
        const lines = [...document.querySelectorAll('#runLines li')].map((li) => li.textContent).join('\n');
        await navigator.clipboard.writeText(lines);
        toast('Run log copied. Paste it to Claude.', 'ok');
        break;
      }
      case 'pay-mark': await markPaid(false); break;
      case 'pay-undo': await markPaid(true); break;
      case 'pay-refresh': state.payroll = null; renderPay(); break;
      case 'pay-select-filmer': {
        state.payMethod = $('#payMethod')?.value || state.payMethod;
        const owed = state.payroll.rows.filter((r) => r.filmer === a.dataset.filmer && !r.paidAt);
        const all = owed.every((r) => state.paySel.has(r.id));
        owed.forEach((r) => (all ? state.paySel.delete(r.id) : state.paySel.add(r.id)));
        renderPay();
        break;
      }
      case 'mark-done':
        await setStatus(job, state.settings.mode === 'submit' ? 'uploaded' : 'draft', { error: '', uploadedAt: job.uploadedAt || new Date().toISOString() });
        toast(`${job.id} moved to Done. It was not uploaded again.`, 'ok');
        render();
        break;
      case 'close-drawer': closeDrawer(); break;
      case 'use-title': $('#dTitle').value = a.dataset.title; updateCounter(); break;
      case 'copy-clues': {
        const p = (job._products || []).find((x) => x.asin === a.dataset.asin);
        await navigator.clipboard.writeText(JSON.stringify({ asin: a.dataset.asin, clues: (p && p.clues) || [] }, null, 1));
        toast('Copied. Paste it to Claude.');
        break;
      }
      case 'parent-swap':
      case 'parent-add': {
        const asins = parseAsins($('#dAsins').value);
        const next = action === 'parent-swap'
          ? asins.map((x) => (x === a.dataset.child ? a.dataset.parent : x))
          : [...asins, a.dataset.parent];
        job.asins = [...new Set(next)];
        $('#dAsins').value = job.asins.join('\n');
        refreshProductsAndIdeas(state.drawer);
        break;
      }
      case 'ai-titles': {
        a.disabled = true; a.textContent = 'Thinking...';
        try {
          const products = (await loadProducts(job)).filter((p) => p.title);
          const ai = await aiTitles(products, job, state.settings);
          state.drawer.ideas = [...ai, ...(state.drawer.ideas || [])];
          renderIdeas(state.drawer.ideas);
        } finally { a.disabled = false; a.textContent = 'Ask AI for more'; }
        break;
      }
      case 'use-current-frame': {
        const v = $('#dVideo');
        job.frameTime = v.currentTime;
        document.querySelector('input[name="dThumbMode"][value="frame"]').checked = true;
        job.thumbMode = 'frame';
        renderFramePicker();
        drawPreview();
        break;
      }
      case 'auto-frame': {
        if (!state.drawer.grabber) break;
        $('#dThumbNote').textContent = 'Looking for the best frame...';
        job.frameTime = await state.drawer.grabber.autoPick();
        document.querySelector('input[name="dThumbMode"][value="frame"]').checked = true;
        job.thumbMode = 'frame';
        drawPreview();
        break;
      }
      case 'save': collectDrawer(); await saveJob(job); toast('Saved.'); render(); break;
      case 'approve':
      case 'approve-upload': {
        collectDrawer();
        const problem = validateForUpload(job);
        if (problem) { toast(problem, 'err'); break; }
        await setStatus(job, 'ready', { error: '' });
        closeDrawer();
        render();
        if (action === 'approve-upload') runQueue([job]); else toast('Approved. It is waiting on the Approved tab.', 'ok');
        break;
      }
      case 'reject': {
        collectDrawer();
        if (!job.reviewerNote) { toast('Add a short note so the filmer knows what to fix.', 'err'); $('#dNote').focus(); break; }
        await setStatus(job, 'rejected');
        if (job.source === 'inbox') forgetVideo(job);
        closeDrawer();
        render();
        break;
      }
      case 'delete-manual': {
        if (!confirm('Delete this video from the queue? (Your original file is not touched.)')) break;
        const { manualJobs = [] } = await chrome.storage.local.get('manualJobs');
        await chrome.storage.local.set({ manualJobs: manualJobs.filter((j) => j.id !== job.id) });
        await idbDel('files', job.id);
        closeDrawer();
        await refresh();
        break;
      }
    }
  } catch (err) {
    toast(err.message || String(err), 'err');
  }
});

document.addEventListener('input', (e) => {
  if (!state.drawer) return;
  const job = state.drawer.job;
  if (e.target.id === 'dTitle') updateCounter();
  if (e.target.id === 'dOverlay') { job.overlayText = e.target.value; clearTimeout(drawPreview._t); drawPreview._t = setTimeout(drawPreview, 250); }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'filmerFilter') { state.filmer = e.target.value; state.selected.clear(); render(); return; }
  if (!state.drawer) return;
  const job = state.drawer.job;
  if (e.target.name === 'dThumbMode') { job.thumbMode = e.target.value; drawPreview(); }
  if (e.target.id === 'dOverlayPos') { job.overlayPos = e.target.value; drawPreview(); }
  if (e.target.id === 'dAsins') {
    job.asins = parseAsins(e.target.value);
    e.target.value = job.asins.join('\n');
    refreshProductsAndIdeas(state.drawer);
  }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'settingsForm') {
    e.preventDefault();
    const f = new FormData(e.target);
    const s = state.settings;
    s.delaySec = Math.max(0, Number(f.get('delaySec')) || 0);
    s.delayChosen = true;
    s.titleMaxLen = Math.min(60, Math.max(30, Number(f.get('titleMaxLen')) || 60));
    for (const k of ['closeTabAfter', 'removeAutoCaption', 'allowFirstResult', 'autoThumb', 'aiAutoFill']) s[k] = f.get(k) === 'on';
    s.firstResultChosen = true;
    s.aiProvider = f.get('aiProvider');
    s.aiKey = String(f.get('aiKey') || '').trim();
    s.aiModel = String(f.get('aiModel') || '').trim();
    s.thumbTemplate = f.get('thumbTemplate') || 'Mix it up';
    s.thumbChosen = true;
    s.parentMode = f.get('parentMode') || 'both';
    s.parentModeChosen = true;
    await saveSettings(s);
    const link = String(f.get('connLink') || '').trim();
    const current = state.conn ? state.conn.url + '?api=1&key=' + state.conn.key : '';
    if (link && link !== current) {
      try { await saveConnection(link); } catch (err) { toast(err.message, 'err'); return; }
      await connect();
      await loadJobs();
      render();
      toast(state.connOk ? 'Settings saved. Connected to Google Drive.' : 'Saved, but could not connect: ' + state.connError, state.connOk ? 'ok' : 'err');
      return;
    }
    toast('Settings saved.', 'ok');
  }
});

$('#manualForm').addEventListener('close', () => {});
$('#manualDialog').addEventListener('close', () => { if ($('#manualDialog').returnValue === 'add') addManual().catch((e) => toast(e.message, 'err')); });
$('#scrim').addEventListener('click', closeDrawer);
$('#stopBtn').addEventListener('click', () => { state.stopAsked = true; toast('Will stop after the current video.'); });
window.addEventListener('beforeunload', (e) => { if (state.running) { e.preventDefault(); e.returnValue = ''; } });

// ---------- start ----------
(async function init() {
  state.settings = await getSettings();
  await connect();
  await loadJobs();
  render();
  prefetchVideos();
  setInterval(() => { if (!state.running && !state.busy && !state.drawer) refresh(); }, 5 * 60 * 1000); // check for new videos every 5 minutes
})();

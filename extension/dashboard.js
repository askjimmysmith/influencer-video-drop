import { getSettings, saveSettings, idbGet, idbSet, idbDel } from './lib/storage.js';
import { getConnection, saveConnection, ping, listJobs, saveCard, getVideo, forgetVideo, getFilmerThumb, parseAsins } from './lib/inbox.js';
import { getProducts, asinFromUpc } from './lib/products.js';
import { templateTitles, aiTitles, aiReady } from './lib/titles.js';
import { FrameGrabber, canvasToJpeg, imageToJpeg, renderCanvas } from './lib/thumbs.js';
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
  drawer: null
};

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
  if (job.parentApplied || mode === 'child') return false;
  let changed = false;
  for (const p of products) {
    if (!p.parentAsin || job.asins.includes(p.parentAsin)) continue;
    if (mode === 'parent') job.asins = job.asins.map((a) => (a === p.asin ? p.parentAsin : a));
    else job.asins.push(p.parentAsin);
    changed = true;
  }
  job.parentApplied = true;
  return changed;
}

async function loadProducts(job, force = false) {
  await matchUpcs(job);
  if (job._products && !force && job._productsKey === job.asins.join(',')) return job._products;
  job._products = await getProducts(job.asins);
  job._productsKey = job.asins.join(',');
  return job._products;
}

// ---------- loading ----------
async function connect() {
  state.conn = await getConnection();
  state.connOk = false;
  state.connError = '';
  if (!state.conn) return;
  try { await ping(state.conn); state.connOk = true; }
  catch (e) { state.connError = e.message; }
}

async function loadJobs() {
  const jobs = [];
  if (state.conn && state.connOk) {
    try {
      jobs.push(...(await listJobs(state.conn)));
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
  render();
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

function renderToolbar() {
  const tb = $('#toolbar');
  if (state.tab === 'settings') { tb.innerHTML = ''; return; }
  const readyCount = state.jobs.filter((j) => j.status === 'ready').length;
  const newCount = state.jobs.filter((j) => j.status === 'new').length;
  const dis = state.running || state.busy ? 'disabled' : '';
  tb.innerHTML = `
    <button class="btn" data-action="add-manual" ${dis}>Add my own video</button>
    <button class="btn" data-action="auto-prep" ${dis || (newCount ? '' : 'disabled')} title="Looks up each product, writes a title, and picks the best thumbnail frame for every video waiting for review.">Auto-fill titles and thumbnails (${newCount})</button>
    <button class="btn go" data-action="upload-all" ${dis || (readyCount ? '' : 'disabled')}>Upload all approved (${readyCount})</button>
    ${state.busy ? `<span class="sub" style="align-self:center">${esc(state.busy)}</span>` : ''}`;
}

function jobRow(job) {
  const st = STATUS[job.status] || STATUS.new;
  const n = job.asins?.length || 0;
  const canUpload = !state.running && (n > 0 || job.upcs?.length) && ['new', 'ready', 'error'].includes(job.status);
  return `<div class="job">
    <div>
      <div class="id">${esc(job.id)}</div>
      <div class="who">${esc(job.filmer || (job.source === 'manual' ? 'You' : 'Unknown'))}</div>
      <span class="badge ${st.cls}">${st.label}</span>
    </div>
    <div>
      <div class="title ${job.title ? '' : 'missing'}">${esc(job.title || job.titleIdea || 'No title yet')}</div>
      <div class="meta">${n ? `${n} product${n > 1 ? 's' : ''}: ${esc(job.asins.join(', '))}` : job.upcs?.length ? `Barcode ${esc(job.upcs.join(', '))} (matched to Amazon when you review)` : '<span style="color:var(--err)">No ASINs yet</span>'} · ${esc(fmtDate(job.submittedAt))}${job.uploadedAt ? ` · uploaded ${esc(fmtDate(job.uploadedAt))}` : ''}</div>
      ${job.error ? `<div class="err">${esc(job.error)}</div>` : ''}
      ${job.warnings?.length ? `<div class="warn">${esc(job.warnings.join(' '))}</div>` : ''}
      ${job.status === 'rejected' && job.reviewerNote ? `<div class="meta">Note: ${esc(job.reviewerNote)}</div>` : ''}
    </div>
    <div class="actions">
      <button class="btn small" data-action="open" data-id="${esc(job.id)}">Review</button>
      ${canUpload ? `<button class="btn small go" data-action="upload-one" data-id="${esc(job.id)}">Upload now</button>` : ''}
      ${job.status === 'rejected' || job.status === 'draft' || job.status === 'uploaded' ? `<button class="btn small ghost" data-action="reopen" data-id="${esc(job.id)}">Move back to review</button>` : ''}
    </div>
  </div>`;
}

function renderMain() {
  const main = $('#main');
  if (state.tab === 'settings') { renderSettings(); return; }
  const tab = TABS.find((t) => t.key === state.tab);
  const list = state.jobs.filter((j) => tab.statuses.includes(j.status));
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
    <label>Seconds to wait between uploads in a batch
      <input type="number" name="delaySec" min="5" max="600" value="${s.delaySec}">
      <span class="hint">A human pace keeps things looking normal to Amazon. 20 to 60 seconds is a good range.</span>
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
    <label>Default text on thumbnails (optional)
      <input type="text" name="overlayDefault" value="${esc(s.overlayDefault)}" placeholder="Example: WORTH IT?">
    </label>
    <label>Default text position
      <select name="overlayPos">
        ${['top', 'middle', 'bottom'].map((p) => `<option value="${p}" ${s.overlayPos === p ? 'selected' : ''}>${p}</option>`).join('')}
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
  if (job.overlayText === undefined) job.overlayText = s.overlayDefault;
  if (!job.overlayPos) job.overlayPos = s.overlayPos;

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
        <div class="row wrap" style="margin:8px 0">
          <button class="btn small" data-action="use-current-frame" ${d.url ? '' : 'disabled'}>Use the frame showing in the player</button>
          <button class="btn small" data-action="auto-frame" ${d.url ? '' : 'disabled'}>Pick the best frame for me</button>
        </div>
        <label>Text on thumbnail (optional)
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
      if (job.frameTime == null) job.frameTime = await d.grabber.autoPick();
      if (state.drawer === d) drawPreview();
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
  if (job.status === 'new' && applyParentMode(job, products)) {
    $('#dAsins').value = job.asins.join('\n');
    products = await loadProducts(job, true);
    if (state.drawer !== d) return;
  }
  box.innerHTML = products.map((p) => `<div class="product">
      ${p.image ? `<img src="${esc(p.image)}" alt="">` : '<div></div>'}
      <div><a href="https://www.amazon.com/dp/${esc(p.asin)}" target="_blank"><strong>${esc(p.asin)}</strong></a>
      ${p.title ? `<div class="ptitle">${esc(p.title)}</div>` : `<div class="perr">${esc(p.error || 'Not found')}</div>`}
      ${p.parentAsin ? `<div class="sub">Has variations. Parent ASIN: <a href="https://www.amazon.com/dp/${esc(p.parentAsin)}" target="_blank">${esc(p.parentAsin)}</a>
        ${job.asins.includes(p.parentAsin) ? ' (tagged)' : ` <button class="btn small" data-action="parent-swap" data-child="${esc(p.asin)}" data-parent="${esc(p.parentAsin)}">Use parent instead</button>
        <button class="btn small ghost" data-action="parent-add" data-parent="${esc(p.parentAsin)}">Tag both</button>`}</div>` : ''}</div>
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
  const opts = { overlayText: job.overlayText, overlayPos: job.overlayPos };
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
      const c = await d.grabber.canvasAt(job.frameTime ?? 0, opts);
      if (state.drawer !== d) return;
      paint(c);
      note.textContent = `Frame at ${(job.frameTime ?? 0).toFixed(1)} seconds.`;
    }
  } catch (e) {
    note.textContent = e.message;
  }
}

function collectDrawer() {
  const d = state.drawer;
  const job = d.job;
  job.asins = parseAsins($('#dAsins').value);
  job.title = $('#dTitle').value.trim();
  job.overlayText = $('#dOverlay').value;
  job.overlayPos = $('#dOverlayPos').value;
  job.thumbMode = document.querySelector('input[name="dThumbMode"]:checked')?.value || 'none';
  job.reviewerNote = $('#dNote').value.trim();
  return job;
}

function validateForUpload(job) {
  if (!job.asins.length) return 'Add at least one ASIN.';
  if (!job.title) return 'Add a title.';
  if (job.title.length > state.settings.titleMaxLen) return `The title is longer than ${state.settings.titleMaxLen} characters.`;
  return '';
}

// ---------- thumbnails for upload ----------
async function buildThumb(job, file) {
  const s = state.settings;
  const mode = job.thumbMode || (job._thumbId ? 'filmer' : (s.autoThumb ? 'frame' : 'none'));
  const opts = { overlayText: job.overlayText ?? s.overlayDefault, overlayPos: job.overlayPos || s.overlayPos };
  if (mode === 'none') return null;
  if (mode === 'filmer' && job._thumbId) return imageToJpeg(await filmerThumb(job), opts);
  const g = new FrameGrabber(file);
  try {
    await g.ready;
    const t = job.frameTime ?? (await g.autoPick());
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

async function uploadJob(job) {
  const s = state.settings;
  await matchUpcs(job);
  if (!job.asins?.length) throw new Error('No ASINs on this video yet.');
  const file = await getVideoFile(job, (p) => log(`${job.id}: downloading from Drive ${Math.round(p * 100)}%`));
  if (!file) throw new Error('The video file is missing.');
  if (!job.title) {
    const products = await loadProducts(job);
    job.title = templateTitles(products.filter((p) => p.title), job.titleIdea, s.titleMaxLen)[0] || '';
  }
  let thumb = null;
  try { thumb = await buildThumb(job, file); }
  catch (e) { log(`${job.id}: thumbnail skipped (${e.message})`); }

  await setStatus(job, 'uploading', { error: '', warnings: [] });
  render();
  const res = await uploadToAmazon({
    videoFile: file, thumbBlob: thumb, asins: job.asins, title: job.title, settings: s,
    onStep: (t) => log(`${job.id}: ${t}`)
  });
  if (res.ok) {
    await setStatus(job, s.mode === 'submit' ? 'uploaded' : 'draft', { uploadedAt: new Date().toISOString(), warnings: res.warnings, error: '' });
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
  let ok = 0, bad = 0;
  for (let i = 0; i < jobs.length; i++) {
    if (state.stopAsked) { log('Stopped.'); break; }
    try {
      const r = await uploadJob(jobs[i]);
      r.ok ? ok++ : bad++;
    } catch (e) {
      bad++;
      await setStatus(jobs[i], 'error', { error: e.message }).catch(() => {});
      log(`${jobs[i].id}: FAILED: ${e.message}`);
    }
    if (i < jobs.length - 1 && !state.stopAsked) {
      log(`Waiting ${state.settings.delaySec} seconds before the next one`);
      await sleep(state.settings.delaySec * 1000);
    }
  }
  state.running = false;
  $('#runTitle').textContent = `Finished: ${ok} uploaded, ${bad} need attention`;
  toast(`Finished: ${ok} uploaded, ${bad} need attention`, bad ? 'err' : 'ok');
  render();
}

async function autoPrep() {
  const s = state.settings;
  const list = state.jobs.filter((j) => j.status === 'new');
  let n = 0;
  for (const job of list) {
    n++;
    state.busy = `Auto-filling ${n} of ${list.length}...`;
    renderToolbar();
    try {
      await matchUpcs(job);
      if (job.asins.length && applyParentMode(job, await loadProducts(job))) await loadProducts(job, true);
      if (job.asins.length && !job.title) {
        const products = (await loadProducts(job)).filter((p) => p.title);
        let ideas = templateTitles(products, job.titleIdea, s.titleMaxLen);
        if (s.aiAutoFill && aiReady(s) && products.length) {
          try { const ai = await aiTitles(products, job, s); if (ai.length) ideas = [...ai, ...ideas]; } catch (e) { console.warn(e); }
        }
        if (ideas[0]) job.title = ideas[0];
      }
      if (!job.thumbMode) job.thumbMode = job._thumbId ? 'filmer' : (s.autoThumb ? 'frame' : 'none');
      if (job.overlayText === undefined) job.overlayText = s.overlayDefault;
      if (job.thumbMode === 'frame' && job.frameTime == null) {
        const file = await getVideoFile(job);
        if (file) {
          const g = new FrameGrabber(file);
          try { await g.ready; job.frameTime = await g.autoPick(); } catch (e) { job.thumbMode = 'none'; } finally { g.dispose(); }
        }
      }
      await saveJob(job);
    } catch (e) {
      console.warn('Auto-fill failed for', job.id, e);
    }
  }
  state.busy = '';
  toast(`Auto-filled ${list.length} video${list.length === 1 ? '' : 's'}. Review and approve them when you are ready.`, 'ok');
  render();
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
  if (tabBtn) { state.tab = tabBtn.dataset.tab; render(); return; }

  const modeBtn = e.target.closest('#modeToggle button');
  if (modeBtn) {
    const mode = modeBtn.dataset.mode;
    if (mode === 'submit' && state.settings.mode !== 'submit' && !confirm('Submit mode sends videos straight to Amazon for review. Use Draft mode until you have watched a few uploads work. Switch to Submit?')) return;
    state.settings.mode = mode;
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
      case 'upload-all': {
        const list = state.jobs.filter((j) => j.status === 'ready');
        if (confirm(`Upload ${list.length} approved video${list.length > 1 ? 's' : ''} in ${state.settings.mode === 'submit' ? 'SUBMIT' : 'draft'} mode? Keep this tab open while it runs.`)) runQueue(list);
        break;
      }
      case 'upload-one': runQueue([job]); break;
      case 'open': openDrawer(job); break;
      case 'reopen': await setStatus(job, 'new', { error: '' }); render(); break;
      case 'close-drawer': closeDrawer(); break;
      case 'use-title': $('#dTitle').value = a.dataset.title; updateCounter(); break;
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
    s.delaySec = Math.max(5, Number(f.get('delaySec')) || 20);
    s.titleMaxLen = Math.min(60, Math.max(30, Number(f.get('titleMaxLen')) || 60));
    for (const k of ['closeTabAfter', 'removeAutoCaption', 'allowFirstResult', 'autoThumb', 'aiAutoFill']) s[k] = f.get(k) === 'on';
    s.aiProvider = f.get('aiProvider');
    s.aiKey = String(f.get('aiKey') || '').trim();
    s.aiModel = String(f.get('aiModel') || '').trim();
    s.overlayDefault = String(f.get('overlayDefault') || '');
    s.overlayPos = f.get('overlayPos');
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
})();

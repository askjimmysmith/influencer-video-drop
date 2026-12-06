// The team inbox lives in regular Google Drive. The extension reaches it through your
// Influencer Video Drop web app, using a private connection link (web app URL + secret key).
// Nothing needs to be installed on your computer.
import { idbGet, idbSet, idbDel } from './storage.js';
import { CONNECTION } from '../config.js';

const CHUNK = 8 * 1024 * 1024;   // must match CHUNK_SIZE in Code.gs
const PARALLEL = 3;

// Fields the extension is allowed to change on a job card. Anything starting with "_" stays in memory only.
const SAVE_FIELDS = [
  'id', 'asins', 'status', 'title', 'thumbMode', 'frameTime', 'overlayText', 'overlayPos',
  'reviewerNote', 'error', 'warnings', 'uploadedAt', 'updatedAt', 'upcMatched', 'parentApplied', 'overlayStyle'
];

export function parseAsins(text) {
  const found = [];
  const src = String(text || '').toUpperCase();
  const re = /(?:\/DP\/|\/GP\/PRODUCT\/|ASIN=)([A-Z0-9]{10})|\b(B0[A-Z0-9]{8})\b|\b(\d{9}[\dX])\b/g;
  let m;
  while ((m = re.exec(src))) {
    const a = m[1] || m[2] || m[3];
    if (a && !found.includes(a)) found.push(a);
  }
  return found;
}

export function parseConnection(link) {
  try {
    const u = new URL(String(link || '').trim());
    const key = u.searchParams.get('key');
    if (!key || !/script\.google\.com$/.test(u.hostname)) return null;
    return { url: u.origin + u.pathname, key };
  } catch (e) {
    return null;
  }
}

export async function getConnection() {
  const { connection } = await chrome.storage.local.get('connection');
  if (connection && connection.url && connection.key) return connection;
  if (CONNECTION && CONNECTION.url && CONNECTION.key) return CONNECTION;
  return null;
}

export async function saveConnection(link) {
  const c = parseConnection(link);
  if (!c) throw new Error('That does not look like your connection link. It starts with https://script.google.com and has key= in it.');
  await chrome.storage.local.set({ connection: c });
  return c;
}

export async function api(conn, params, body) {
  const u = new URL(conn.url);
  u.searchParams.set('api', '1');
  u.searchParams.set('key', conn.key);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
  // credentials: 'omit' matters. When Chrome is signed in to more than one Google account,
  // sending cookies makes Google redirect to a /u/1/ address that returns 404.
  // The web app doesn't need your login: the secret key is what lets the extension in.
  const res = await fetch(u.toString(), body
    ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, credentials: 'omit' }
    : { credentials: 'omit' });
  if (!res.ok) throw new Error('Google returned an error (' + res.status + ').');
  let j;
  try { j = await res.json(); }
  catch (e) { throw new Error('Google sent back something unexpected. Check the connection link in Settings.'); }
  if (j.error) throw new Error(j.error);
  return j;
}

export async function ping(conn) {
  return api(conn, { action: 'ping' });
}

// ASINs that already have a video on your storefront: { ASIN: 'video title' }. Filled by listJobs.
let storefront = {};
export function getStorefront() { return storefront; }

export async function listJobs(conn) {
  const res = await api(conn, { action: 'list' });
  const jobs = res.jobs;
  storefront = res.storefront || storefront;
  return (jobs || []).map((j) => ({
    ...j,
    asins: Array.isArray(j.asins) ? j.asins.map((a) => String(a).toUpperCase()) : parseAsins(j.asins),
    upcs: Array.isArray(j.upcs) ? j.upcs : [],
    status: j.status || 'new',
    source: 'inbox'
  }));
}

export async function saveCard(conn, job) {
  const card = {};
  for (const k of SAVE_FIELDS) if (job[k] !== undefined) card[k] = job[k];
  await api(conn, { action: 'save' }, { action: 'save', card });
}

async function b64ToBytes(b64) {
  const res = await fetch('data:application/octet-stream;base64,' + b64);
  return new Uint8Array(await res.arrayBuffer());
}

export async function downloadFile(conn, fileId, size, onProgress = () => {}) {
  const starts = [];
  for (let s = 0; s < Math.max(size, 1); s += CHUNK) starts.push(s);
  const parts = new Array(starts.length);
  let done = 0, next = 0;
  async function worker() {
    while (next < starts.length) {
      const i = next++;
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await api(conn, { action: 'chunk', id: fileId, start: starts[i], len: CHUNK });
          parts[i] = await b64ToBytes(r.data);
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
      done++;
      onProgress(done / starts.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, starts.length) }, worker));
  return new Blob(parts);
}

function videoType(name) {
  return /\.mov$/i.test(name || '') ? 'video/quicktime' : /\.webm$/i.test(name || '') ? 'video/webm' : 'video/mp4';
}

/** Downloads a team video once and keeps it on this computer until it is uploaded to Amazon. */
export async function getVideo(conn, job, onProgress) {
  if (!job._videoId) return null;
  const key = 'vid:' + job.id;
  const cached = await idbGet('files', key);
  if (cached && cached.size === job._videoSize) return cached;
  const blob = await downloadFile(conn, job._videoId, job._videoSize, onProgress);
  const file = new File([blob], job.video || job.id + '.mp4', { type: videoType(job.video) });
  await idbSet('files', key, file);
  return file;
}

export async function forgetVideo(job) {
  await idbDel('files', 'vid:' + job.id).catch(() => {});
}

export async function getFilmerThumb(conn, job) {
  if (!job._thumbId) return null;
  const key = 'thumb:' + job.id;
  const cached = await idbGet('files', key);
  if (cached) return cached;
  const blob = await downloadFile(conn, job._thumbId, job._thumbSize || 1);
  await idbSet('files', key, blob);
  return blob;
}

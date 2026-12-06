/**
 * Influencer Video Drop: the phone-friendly upload page for filmers, plus pay tracking.
 *
 * Filmers open their personal link (or add it to their home screen), tag the product by pasting
 * the Amazon share link or scanning the barcode, record the video, sign off on the rights, and hit Send.
 * The video uploads into your Google Drive "Influencer Video Drop Inbox" folder with a small job card
 * (.json) next to it. The Influencer Video Drop Uploader extension on your computer does the Amazon side.
 *
 * Filmers never see your Amazon account, your Drive, or this spreadsheet.
 *
 * FIRST TIME: pick "setup" in the function menu above and click Run. Approve the permissions.
 * Then Deploy > New deployment > Web app > Execute as: Me > Who has access: Anyone.
 */

const PROPS = PropertiesService.getScriptProperties();
const CHUNK_SIZE = 8 * 1024 * 1024;          // extension download pieces (multiple of 256 KB)
const UPLOAD_CHUNK = 16 * 1024 * 1024;       // phone upload pieces through the server (multiple of 256 KB)
const DIRECT_ORIGINS = ['https://askjimmysmith.github.io']; // pages allowed to upload straight to Drive
const TAB = {
  subs: 'Submissions', team: 'Team', assign: 'Assignments', store: 'On Storefront',
  dash: 'Creator Dashboard', pay: 'Payments', settings: 'Settings', agree: 'Agreements'
};
const SUB_HEADERS = [
  'ID', 'Submitted At', 'Filmer', 'ASINs', 'Title Idea', 'Notes', 'Video File', 'Thumbnail File',
  'Status', 'Final Title', 'Status Updated', 'Note From Reviewer', 'Video Link',
  'Original File Name', 'Rights Signed By', 'Rights Agreed At', 'Rights Version', 'Pay Amount', 'Approved At',
  'Filmer Code', 'Barcodes', 'Paid At', 'Paid Note'
];
const C = { // 1-based column numbers in Submissions
  id: 1, at: 2, filmer: 3, asins: 4, status: 9, finalTitle: 10, updated: 11, note: 12,
  pay: 18, approvedAt: 19, code: 20, upcs: 21, paidAt: 22, paidNote: 23
};
const ACCEPTED = ['ready', 'draft', 'uploaded']; // statuses that earn pay
const NO_SYNC = ['uploaded'];                   // nothing changes after this

const DEFAULT_SETTINGS = [
  ['Pay Per Approved Video', 2, 'Dollars paid for each video you approve. Changing it only affects videos approved after the change.'],
  ['Florida New Hire Threshold', 600, 'Florida requires reporting an independent contractor to the Florida New Hire Reporting Center when they are paid (or will be paid) this much in a calendar year. Report within 20 days. Confirm with your CPA.'],
  ['Federal 1099 Threshold', 2000, 'Federal 1099-NEC filing threshold for payments made in 2026 ($600 for 2025 and earlier; adjusted for inflation starting 2027). Confirm each year with your CPA.'],
  ['W-9 Reminder At ($)', 300, 'Email me when a filmer reaches this amount paid or owed this year without a W-9 on file. Best practice: get the W-9 before the first payment.'],
  ['Alert Email', '', 'Where alerts go. Blank = the Google account that owns this script.'],
  ['Company Name', 'Avodah Consultants LLC', 'Exact legal name of the company that owns the Amazon Influencer account. It appears in the rights agreement.'],
  ['Rights Agreement Version', '2026-12-v1', 'Change this if you change the agreement wording, so you know who signed which version.'],
  ['Join Code', '', 'Give this to new filmers so they can sign themselves up on the page. Setup fills in a random one. Change it anytime to stop new sign-ups.'],
  ['New Filmers Start Active', 'TRUE', 'TRUE = people who join can send videos right away. FALSE = you turn them on in the Team tab first.'],
  ['Public Page URL', 'https://askjimmysmith.github.io/influencer-video-drop/', 'The filmer page your team uses. Personal links are built from this.']
];
const NAMES = {
  sheet: 'Influencer Video Drop Queue',
  inbox: 'Influencer Video Drop Inbox',
  w9: 'Influencer Video Drop W-9s (private)'
};

// ---------------- setup ----------------

function setup() {
  let ss;
  const ssId = PROPS.getProperty('SHEET_ID');
  if (ssId) { ss = SpreadsheetApp.openById(ssId); ss.rename(NAMES.sheet); }
  else {
    ss = SpreadsheetApp.create(NAMES.sheet);
    PROPS.setProperty('SHEET_ID', ss.getId());
  }

  ensureTab_(ss, TAB.subs, SUB_HEADERS);
  const team = ensureTab_(ss, TAB.team, ['Name', 'Code', 'Active', 'Notes', 'Email', 'W-9 On File', 'FL New Hire Reported (date)', 'Phone', 'Joined',
    'Agreement Signed By', 'Agreement Signed At', 'Agreement Version']);
  ensureTab_(ss, TAB.agree, ['Signed At', 'Filmer', 'Code', 'Typed Name', 'Version', 'Company', 'Full Agreement Text']);
  ensureTab_(ss, TAB.assign, ['ASIN', 'Product', 'Assigned To', 'Notes for Filmer', 'Status', 'Filmed By', 'Added']);
  ensureTab_(ss, TAB.store, ['ASIN', 'Video Title', 'Updated']);
  ensureTab_(ss, TAB.pay, ['Date Paid', 'Filmer', 'Amount', 'Method', 'Note']);
  ensureTab_(ss, TAB.dash, ['Filmer', 'Code', 'Videos Sent (all time)', 'Approved This Year', 'Rejected This Year',
    'Earned This Year', 'Paid This Year', 'Owed Now', 'W-9 On File', 'FL New Hire Reported', 'Florida Status', 'Federal 1099 Status', 'Last Updated']);
  const settings = ensureTab_(ss, TAB.settings, ['Setting', 'Value', 'What it means']);
  if (settings.getLastRow() < 2) settings.getRange(2, 1, DEFAULT_SETTINGS.length, 3).setValues(DEFAULT_SETTINGS);
  // Add any settings rows that are new since the sheet was made, and fix old values.
  const have = settings.getRange(2, 1, settings.getLastRow() - 1, 2).getValues();
  const keys = have.map(function (r) { return String(r[0]).trim(); });
  DEFAULT_SETTINGS.forEach(function (row) { if (keys.indexOf(row[0]) < 0) settings.appendRow(row); });
  have.forEach(function (r, i) {
    const k = String(r[0]).trim();
    if (k === 'Pay Per Approved Video' && Number(r[1]) === 10) settings.getRange(i + 2, 2).setValue(2);
  });
  const all = settings.getRange(2, 1, settings.getLastRow() - 1, 2).getValues();
  all.forEach(function (r, i) {
    if (String(r[0]).trim() === 'Join Code' && !String(r[1]).trim()) settings.getRange(i + 2, 2).setValue('JOIN-' + newCode_().slice(4));
  });
  settings.setColumnWidth(3, 520);

  const blank = ss.getSheetByName('Sheet1');
  if (blank && ss.getSheets().length > 1) ss.deleteSheet(blank);

  if (team.getLastRow() < 2) {
    team.appendRow(['Example Filmer', newCode_(), true, 'Change to a real person or delete. Set Active to FALSE to turn off access.', '', false, '']);
  }

  let folderId = PROPS.getProperty('FOLDER_ID');
  if (!folderId) {
    folderId = DriveApp.createFolder(NAMES.inbox).getId();
    PROPS.setProperty('FOLDER_ID', folderId);
  } else {
    DriveApp.getFolderById(folderId).setName(NAMES.inbox);
  }
  if (!PROPS.getProperty('W9_FOLDER_ID')) {
    PROPS.setProperty('W9_FOLDER_ID', DriveApp.createFolder(NAMES.w9).getId());
  } else {
    DriveApp.getFolderById(PROPS.getProperty('W9_FOLDER_ID')).setName(NAMES.w9);
  }
  if (!PROPS.getProperty('NEXT_NUM')) PROPS.setProperty('NEXT_NUM', '1');
  if (!PROPS.getProperty('API_KEY')) PROPS.setProperty('API_KEY', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncStatuses') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncStatuses').timeBased().everyMinutes(15).create();

  Logger.log('Spreadsheet: ' + ss.getUrl());
  Logger.log('Video inbox folder: ' + DriveApp.getFolderById(folderId).getUrl());
  Logger.log('Next step: Deploy > New deployment > Web app (Execute as Me, Anyone can access).');
  Logger.log('Extension connection link (keep private): ' + ScriptApp.getService().getUrl() + '?api=1&key=' + PROPS.getProperty('API_KEY'));
}

/** Run this to make a fresh code for a new team member. It shows in the log. */
function makeTeamCode() {
  Logger.log('New team code: ' + newCode_());
}

function ensureTab_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {
    // Add any new columns to an older sheet without touching existing data.
    const have = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
    if (have.length < headers.length) {
      sh.getRange(1, have.length + 1, 1, headers.length - have.length).setValues([headers.slice(have.length)]).setFontWeight('bold');
    }
  }
  return sh;
}

function newCode_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return 'IVD-' + s;
}

function ss_() {
  const id = PROPS.getProperty('SHEET_ID');
  if (!id) throw new Error('Setup has not been run yet.');
  return SpreadsheetApp.openById(id);
}
function tab_(name) { return ss_().getSheetByName(name); }
function folder_() { return DriveApp.getFolderById(PROPS.getProperty('FOLDER_ID')); }

function settings_() {
  const out = {};
  DEFAULT_SETTINGS.forEach(function (r) { out[r[0]] = r[1]; });
  const sh = tab_(TAB.settings);
  if (sh && sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
      if (r[0]) out[String(r[0]).trim()] = r[1];
    });
  }
  return {
    rate: Number(out['Pay Per Approved Video']) || 0,
    flThreshold: Number(out['Florida New Hire Threshold']) || 600,
    threshold: Number(out['Federal 1099 Threshold']) || 2000,
    w9At: Number(out['W-9 Reminder At ($)']) || 300,
    alertEmail: String(out['Alert Email'] || '').trim(),
    company: String(out['Company Name'] || 'Avodah Consultants LLC').trim(),
    version: String(out['Rights Agreement Version'] || '2026-12-v1').trim(),
    joinCode: String(out['Join Code'] || '').trim().toUpperCase(),
    startActive: String(out['New Filmers Start Active']).toUpperCase() !== 'FALSE',
    pageUrl: String(out['Public Page URL'] || '').trim()
  };
}

/** Where alerts go: the Alert Email setting, or else the owner of the inbox folder (you). */
function alertTo_(s) {
  if (s.alertEmail) return s.alertEmail;
  try { return folder_().getOwner().getEmail(); } catch (e) { return ''; }
}

function money_(n) { return '$' + Number(n || 0).toFixed(2); }
function yearOf_(d) { return d ? new Date(d).getFullYear() : null; }

// ---------------- web page ----------------

function doGet(e) {
  if (e && e.parameter && e.parameter.api) return api_(e.parameter, {});
  const t = HtmlService.createTemplateFromFile('Portal');
  // A personal link like ...exec?code=IVD-ABC123 signs the filmer in automatically.
  t.startCode = String((e && e.parameter && e.parameter.code) || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20);
  return t.evaluate()
    .setTitle('Influencer Video Drop')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1');
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) {}
  if (body.fn) return publicCall_(body.fn, body.args);
  return api_(Object.assign({}, (e && e.parameter) || {}, body), body);
}

// ---------------- public calls from the filmer page ----------------
// The filmer page (hosted on GitHub Pages) calls these with no Google login at all,
// which avoids Google's "unable to open the file" error for people signed in to Google.
// Each function checks the filmer's code itself, exactly like before.
const PUBLIC_FNS = {
  signIn: signIn, joinTeam: joinTeam, signAgreement: signAgreement, checkAsins: checkAsins,
  resolveLink: resolveLink, beginSubmission: beginSubmission, startUpload: startUpload,
  uploadChunk: uploadChunk, uploadStatus: uploadStatus, finishSubmission: finishSubmission, finishW9: finishW9
};

function publicCall_(fn, args) {
  try {
    if (!Object.prototype.hasOwnProperty.call(PUBLIC_FNS, fn)) return json_({ error: 'Unknown request.' });
    return json_({ result: PUBLIC_FNS[fn].apply(null, Array.isArray(args) ? args : []) });
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  }
}

// ---------------- private API for the Chrome extension ----------------
// Only works with the secret key that setup made. Filmers never see it.

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function api_(p, body) {
  try {
    const key = PROPS.getProperty('API_KEY');
    if (!key || p.key !== key) return json_({ error: 'Not allowed. Check the connection link in the extension settings.' });
    const action = p.action || body.action;
    if (action === 'list') return json_(apiList_());
    if (action === 'chunk') return json_(apiChunk_(p));
    if (action === 'save') return json_(apiSave_(body.card || {}));
    if (action === 'ping') return json_({ ok: true });
    if (action === 'storefront') return json_(apiStorefront_(body));
    if (action === 'product') return json_(productInfo_(String(p.asin || body.asin || '')));
    if (action === 'payroll') return json_(apiPayroll_());
    if (action === 'pay') return json_(apiPay_(body, false));
    if (action === 'unpay') return json_(apiPay_(body, true));
    if (action === 'upc') return json_(upcToAsin_(String(p.upc || body.upc || '')));
    if (action === 'enrich') return json_(enrichCards_(Number(p.max || body.max) || 8));
    return json_({ error: 'Unknown action' });
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  }
}

function inboxFiles_() {
  const files = {};
  const it = folder_().getFiles();
  while (it.hasNext()) { const f = it.next(); files[f.getName()] = f; }
  return files;
}

/** Job cards that still need work, plus anything finished in the last 30 days. */
function apiList_() {
  const files = inboxFiles_();
  const sh = tab_(TAB.subs);
  const jobs = [];
  if (sh.getLastRow() < 2) return { jobs: jobs, storefront: storefrontMap_() };
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  sh.getRange(2, 1, sh.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (r) {
    const id = String(r[0]);
    const st = String(r[C.status - 1]);
    const upd = r[C.updated - 1] ? new Date(r[C.updated - 1]).getTime() : 0;
    if ((st === 'uploaded' || st === 'rejected') && upd < cutoff) return;
    const cf = files[id + '.json'];
    if (!cf) return;
    try {
      const card = JSON.parse(cf.getBlob().getDataAsString());
      const v = files[card.video];
      const t = card.thumb ? files[card.thumb] : null;
      card._videoId = v ? v.getId() : '';
      card._videoSize = v ? v.getSize() : 0;
      card._thumbId = t ? t.getId() : '';
      card._thumbSize = t ? t.getSize() : 0;
      jobs.push(card);
    } catch (e) {}
  });
  return { jobs: jobs, storefront: storefrontMap_() };
}

/** Every ASIN that already has a video: the On Storefront tab plus team videos already sent to Amazon. */
function storefrontMap_() {
  const map = {};
  const store = tab_(TAB.store);
  if (store.getLastRow() > 1) {
    store.getRange(2, 1, store.getLastRow() - 1, 2).getValues().forEach(function (r) {
      const a = String(r[0]).trim().toUpperCase();
      if (/^[A-Z0-9]{10}$/.test(a) && !map[a]) map[a] = String(r[1] || '').slice(0, 70);
    });
  }
  const sh = tab_(TAB.subs);
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, C.finalTitle).getValues().forEach(function (r) {
      const st = String(r[C.status - 1]);
      if (st !== 'uploaded' && st !== 'draft') return;
      String(r[C.asins - 1]).split(/[,\s]+/).forEach(function (a) {
        a = a.trim().toUpperCase();
        if (/^[A-Z0-9]{10}$/.test(a) && !map[a]) map[a] = String(r[C.finalTitle - 1] || r[0]).slice(0, 70) + ' (' + r[0] + ')';
      });
    });
  }
  return map;
}

// ---------------- product details (looked up from Google's servers, never from your browser) ----------------

/** Reads an Amazon product page from Google's servers: title, brand, picture and parent ASIN when Amazon shows one. */
function productInfo_(asin) {
  asin = String(asin || '').toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin)) return { asin: asin, error: 'Bad ASIN' };
  const cache = CacheService.getScriptCache();
  const hit = cache.get('p:' + asin);
  if (hit) return JSON.parse(hit);
  let res;
  try {
    res = UrlFetchApp.fetch('https://www.amazon.com/dp/' + asin, {
      muteHttpExceptions: true, followRedirects: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
  } catch (e) { return { asin: asin, error: String(e.message || e) }; }
  const code = res.getResponseCode();
  const html = res.getContentText();
  const tm = html.match(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/);
  if (!tm) return { asin: asin, error: 'Amazon did not show the page (' + code + (/captcha/i.test(html) ? ', robot check' : '') + ')' };
  const clean = function (t) { return String(t || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim(); };
  const title = clean(tm[1]);
  const bm = html.replace(/<style[\s\S]*?<\/style>/g, '').match(/id="bylineInfo"[^>]*>([\s\S]*?)<\/a>/);
  const brand = bm ? clean(bm[1]).replace(/^Visit the\s+/i, '').replace(/\s+Store$/i, '').replace(/^Brand:\s*/i, '') : '';
  const im = html.match(/data-old-hires="(https:[^"]+)"/) || html.match(/"hiRes":"(https:[^"]+)"/) || html.match(/id="landingImage"[^>]*?src="(https:[^"]+)"/);
  // Parent ASIN only when it sits in this product's own page data (not a related product's).
  const text = html.replace(/&quot;/g, '"').replace(/\\+"/g, '"');
  const near = [];
  let m; const re = /[pP]arent_?[aA][sS][iI][nN]"?\s*[:=]\s*"?([A-Z0-9]{10})\b/g;
  while ((m = re.exec(text))) {
    const around = text.slice(Math.max(0, m.index - 300), m.index + 300);
    if (around.indexOf(asin) >= 0) near.push(m[1]);
  }
  const parents = near.filter(function (a) { return a !== asin; });
  const out = { asin: asin, title: title, brand: brand, image: im ? im[1] : '', parentAsin: parents[0] || '', selfParent: !parents.length && near.length > 0 };
  try { cache.put('p:' + asin, JSON.stringify(out), 21600); } catch (e) {}
  return out;
}

// ---------------- paying filmers ----------------

/** Every approved video with its pay and whether it has been paid, for the extension's Pay tab. */
function apiPayroll_() {
  const s = settings_();
  const sh = tab_(TAB.subs);
  const rows = [];
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (r) {
      const st = String(r[C.status - 1]);
      if (ACCEPTED.indexOf(st) < 0) return;
      const iso = function (v) { return v instanceof Date ? v.toISOString() : String(v || ''); };
      rows.push({
        id: String(r[0]), filmer: String(r[C.filmer - 1]), code: String(r[C.code - 1] || ''),
        submittedAt: iso(r[C.at - 1]), approvedAt: iso(r[C.approvedAt - 1]), status: st,
        title: String(r[C.finalTitle - 1] || r[4] || ''), asins: String(r[C.asins - 1] || ''),
        pay: Number(r[C.pay - 1]) || s.rate, paidAt: iso(r[C.paidAt - 1]), paidNote: String(r[C.paidNote - 1] || '')
      });
    });
  }
  return { rows: rows, rate: s.rate };
}

/** Marks videos paid (or not paid, to undo) and logs each filmer's total on the Payments tab. */
function apiPay_(body, undo) {
  const ids = (body.ids || []).map(String);
  if (!ids.length) throw new Error('Pick at least one video.');
  const method = String(body.method || '').slice(0, 60);
  const note = String(body.note || '').slice(0, 200);
  const s = settings_();
  const sh = tab_(TAB.subs);
  // Older sheets: add the Paid At / Paid Note headers if they aren't there yet.
  const head = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0];
  if (head.length < C.paidNote) sh.getRange(1, head.length + 1, 1, C.paidNote - head.length).setValues([SUB_HEADERS.slice(head.length, C.paidNote)]).setFontWeight('bold');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const n = sh.getLastRow() - 1;
    const data = sh.getRange(2, 1, n, C.paidNote).getValues();
    const now = new Date();
    const byFilmer = {};
    let count = 0;
    data.forEach(function (r, i) {
      if (ids.indexOf(String(r[0])) < 0) return;
      if (ACCEPTED.indexOf(String(r[C.status - 1])) < 0) return;
      const isPaid = !!r[C.paidAt - 1];
      if (undo ? !isPaid : isPaid) return;
      const amt = Number(r[C.pay - 1]) || s.rate;
      const who = String(r[C.filmer - 1]);
      byFilmer[who] = byFilmer[who] || { amount: 0, ids: [] };
      byFilmer[who].amount += amt;
      byFilmer[who].ids.push(String(r[0]));
      sh.getRange(i + 2, C.paidAt, 1, 2).setValues([undo ? ['', ''] : [now, (method ? method : '') + (note ? (method ? ' - ' : '') + note : '')]]);
      count++;
    });
    const pay = tab_(TAB.pay);
    Object.keys(byFilmer).forEach(function (who) {
      const b = byFilmer[who];
      pay.appendRow([now, who, undo ? -b.amount : b.amount, method || (undo ? 'Undo' : ''), (undo ? 'Undo: ' : 'Videos: ') + b.ids.join(', ') + (note ? ' (' + note + ')' : '')]);
    });
    try { refreshDashboard(); } catch (e) {}
    return { ok: true, videos: count, totals: Object.keys(byFilmer).map(function (w) { return { filmer: w, amount: byFilmer[w].amount, videos: byFilmer[w].ids.length }; }) };
  } finally { lock.releaseLock(); }
}

/** Finds the Amazon product for a scanned barcode (UPC/EAN) from Google's servers. */
function upcToAsin_(upc) {
  upc = String(upc || '').replace(/\D/g, '');
  if (upc.length < 8) return { error: 'Bad barcode' };
  let res;
  try {
    res = UrlFetchApp.fetch('https://www.amazon.com/s?k=' + upc, { muteHttpExceptions: true, headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9' } });
  } catch (e) { return { error: String(e.message || e) }; }
  const html = res.getContentText();
  const re = /data-asin="([A-Z0-9]{10})"[^>]*data-component-type="s-search-result"|data-component-type="s-search-result"[^>]*data-asin="([A-Z0-9]{10})"/g;
  let m;
  while ((m = re.exec(html))) {
    const a = m[1] || m[2];
    const chunk = html.slice(m.index, m.index + 4000);
    if (!/Sponsored/i.test(chunk.slice(0, 2500))) return { asin: a };
  }
  return { asin: '' };
}

/** Adds product details (and parent ASINs) to new job cards, so the extension never has to read Amazon pages. */
function enrichCards_(max) {
  const files = inboxFiles_();
  let done = 0, failed = 0;
  Object.keys(files).filter(function (n) { return /^LIV-\d+\.json$/.test(n); }).sort().reverse().some(function (n) {
    if (done + failed >= max) return true;
    const f = files[n];
    let card;
    try { card = JSON.parse(f.getBlob().getDataAsString()); } catch (e) { return false; }
    if (card.productsLookedUp || !(card.asins || []).length || ['uploaded', 'draft', 'rejected'].indexOf(card.status) >= 0) return false;
    const products = [];
    let ok = true;
    (card.asins || []).forEach(function (a) {
      const info = productInfo_(a);
      if (info.error) ok = false;
      products.push(info);
      Utilities.sleep(400);
    });
    card.products = products;
    if (ok) {
      card.productsLookedUp = new Date().toISOString();
      // Jimmy's rule: always tag the parent along with the child.
      products.forEach(function (pi) {
        if (pi.parentAsin && card.asins.indexOf(pi.parentAsin) < 0) card.asins.push(pi.parentAsin);
      });
      card.parentApplied = 7;
      done++;
    } else failed++;
    f.setContent(JSON.stringify(card, null, 2));
    return false;
  });
  return { ok: true, enriched: done, failed: failed };
}

/** Replaces (or adds to) the On Storefront tab. body: { rows: [[asin, title, date]], replace: true|false } */
function apiStorefront_(body) {
  const rows = (body.rows || []).filter(function (r) { return r && /^[A-Z0-9]{10}$/.test(String(r[0]).toUpperCase()); })
    .map(function (r) { return [String(r[0]).toUpperCase(), String(r[1] || '').slice(0, 200), String(r[2] || '')]; });
  const sh = tab_(TAB.store);
  if (body.replace && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 3).clearContent();
  if (rows.length) sh.getRange(Math.max(sh.getLastRow(), 1) + 1, 1, rows.length, 3).setValues(rows);
  return { ok: true, added: rows.length, total: sh.getLastRow() - 1 };
}

/** Sends a piece of a video (or a thumbnail) from the inbox folder to the extension. */
function apiChunk_(p) {
  const file = DriveApp.getFileById(String(p.id || ''));
  const parents = file.getParents();
  let ok = false;
  while (parents.hasNext()) if (parents.next().getId() === PROPS.getProperty('FOLDER_ID')) ok = true;
  if (!ok) throw new Error('That file is not in the video inbox.');
  const size = file.getSize();
  const start = Math.max(0, Number(p.start) || 0);
  const len = Math.min(Number(p.len) || CHUNK_SIZE, CHUNK_SIZE);
  const end = Math.min(size - 1, start + len - 1);
  if (start > end) return { size: size, start: start, data: '' };
  const res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + file.getId() + '?alt=media&supportsAllDrives=true', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + start + '-' + end },
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code !== 206 && code !== 200) throw new Error('Drive download failed (' + code + ').');
  return { size: size, start: start, data: Utilities.base64Encode(res.getContent()) };
}

const EDITABLE = ['asins', 'status', 'title', 'thumbMode', 'frameTime', 'overlayText', 'overlayPos',
  'reviewerNote', 'error', 'warnings', 'uploadedAt', 'updatedAt', 'upcMatched', 'parentApplied', 'overlayStyle'];

/** The extension saves review changes and upload results here. Filmer and rights info can't be changed. */
function apiSave_(card) {
  if (!/^LIV-\d+$/.test(String(card.id || ''))) throw new Error('Bad video ID.');
  const it = folder_().getFilesByName(card.id + '.json');
  if (!it.hasNext()) throw new Error('Job card not found for ' + card.id);
  const file = it.next();
  const merged = JSON.parse(file.getBlob().getDataAsString());
  EDITABLE.forEach(function (k) { if (card[k] !== undefined) merged[k] = card[k]; });
  file.setContent(JSON.stringify(merged, null, 2));
  updateRow_(card.id, merged);
  return { ok: true };
}

function personalLink_(code) {
  const page = settings_().pageUrl || ScriptApp.getService().getUrl();
  return page + (page.indexOf('?') >= 0 ? '&' : '?') + 'code=' + encodeURIComponent(code);
}

// ---------------- team codes ----------------

function teamRows_() {
  const sh = tab_(TAB.team);
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 12).getValues().map(function (r, i) {
    return {
      name: String(r[0]).trim(),
      code: String(r[1]).trim().toUpperCase(),
      active: r[2] !== false && String(r[2]).toUpperCase() !== 'FALSE',
      email: String(r[4] || '').trim(),
      w9: r[5] === true || /^(TRUE|YES)/.test(String(r[5]).toUpperCase()),
      flReported: r[6] ? String(r[6] instanceof Date ? Utilities.formatDate(r[6], Session.getScriptTimeZone(), 'yyyy-MM-dd') : r[6]) : '',
      signedName: String(r[9] || '').trim(),
      signedAt: r[10] || '',
      signedVersion: String(r[11] || '').trim(),
      row: i + 2
    };
  }).filter(function (m) { return m.name && m.code; });
}

function findMember_(code) {
  code = String(code || '').trim().toUpperCase();
  if (!code) return null;
  const m = teamRows_().filter(function (t) { return t.code === code && t.active; })[0];
  return m || null;
}

function requireMember_(code) {
  const m = findMember_(code);
  if (!m) throw new Error('That code is not active. Check it, or ask whoever invited you.');
  return m;
}

// ---------------- earnings ----------------

/** Earned, paid and owed for every filmer. Earned uses the pay amount locked in when each video was approved. */
function earnings_() {
  const year = new Date().getFullYear();
  const by = {};
  const get = function (name) {
    if (!by[name]) by[name] = { sent: 0, approvedYear: 0, rejectedYear: 0, earnedYear: 0, earnedAll: 0, paidYear: 0, paidAll: 0 };
    return by[name];
  };

  const subs = tab_(TAB.subs);
  if (subs.getLastRow() > 1) {
    subs.getRange(2, 1, subs.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (r) {
      const name = String(r[C.filmer - 1]).trim();
      if (!name) return;
      const e = get(name);
      e.sent++;
      const status = String(r[C.status - 1]);
      const pay = Number(r[C.pay - 1]) || 0;
      const approvedYear = yearOf_(r[C.approvedAt - 1]);
      if (ACCEPTED.indexOf(status) >= 0) {
        e.earnedAll += pay;
        if (approvedYear === year) { e.approvedYear++; e.earnedYear += pay; }
      }
      if (status === 'rejected' && yearOf_(r[C.updated - 1]) === year) e.rejectedYear++;
    });
  }

  const pay = tab_(TAB.pay);
  if (pay && pay.getLastRow() > 1) {
    pay.getRange(2, 1, pay.getLastRow() - 1, 3).getValues().forEach(function (r) {
      const name = String(r[1]).trim();
      const amt = Number(r[2]) || 0;
      if (!name || !amt) return;
      const e = get(name);
      e.paidAll += amt;
      if (yearOf_(r[0]) === year) e.paidYear += amt;
    });
  }

  Object.keys(by).forEach(function (n) { by[n].owed = Math.max(0, by[n].earnedAll - by[n].paidAll); });
  return by;
}

function flStatus_(e, member, s) {
  const projected = e.paidYear + e.owed;
  if (member && member.flReported) return 'Reported ' + member.flReported;
  if (projected >= s.flThreshold) return 'REPORT NOW: Florida New Hire (within 20 days)';
  if (!(member && member.w9) && projected >= s.w9At) return 'Get W-9 now (Florida report needed at ' + money_(s.flThreshold) + ')';
  return 'Under ' + money_(s.flThreshold);
}

function taxStatus_(e, member, s) {
  const projected = e.paidYear + e.owed;
  if (e.paidYear >= s.threshold) return 'Over: 1099-NEC needed' + (member && member.w9 ? '' : ' (NO W-9!)');
  if (projected >= s.threshold) return 'Will pass once paid' + (member && member.w9 ? '' : ': get W-9');
  return 'Under ' + money_(s.threshold);
}

// ---------------- calls from the page ----------------

function signIn(code) {
  const m = requireMember_(code);
  const s = settings_();
  const e = earnings_()[m.name] || { approvedYear: 0, earnedYear: 0, paidYear: 0, owed: 0 };
  const projected = e.paidYear + e.owed;
  return {
    name: m.name,
    code: m.code,
    link: personalLink_(m.code),
    assignments: assignmentsFor_(m.name),
    recent: recentFor_(m.name),
    terms: { company: s.company, version: s.version, rate: s.rate },
    needsAgreement: m.signedVersion !== s.version,
    signedName: m.signedName,
    earnings: {
      rate: s.rate,
      approvedYear: e.approvedYear,
      earnedYear: e.earnedYear,
      paidYear: e.paidYear,
      owed: e.owed,
      needW9: !m.w9 && projected >= s.w9At
    }
  };
}

function assignmentsFor_(name) {
  const sh = tab_(TAB.assign);
  if (sh.getLastRow() < 2) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues();
  const me = name.toLowerCase();
  return rows.filter(function (r) {
    const asin = String(r[0]).trim();
    const who = String(r[2]).trim().toLowerCase();
    const status = String(r[4]).trim().toLowerCase();
    return asin && (status === '' || status === 'open') && (who === '' || who === me);
  }).map(function (r) {
    return { asin: String(r[0]).trim().toUpperCase(), product: String(r[1]), notes: String(r[3]) };
  });
}

function recentFor_(name) {
  const sh = tab_(TAB.subs);
  if (sh.getLastRow() < 2) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, SUB_HEADERS.length).getValues();
  const tz = Session.getScriptTimeZone();
  return rows.filter(function (r) { return String(r[C.filmer - 1]) === name; })
    .slice(-20).reverse()
    .map(function (r) {
      return {
        id: r[0],
        date: r[1] ? Utilities.formatDate(new Date(r[1]), tz, 'MMM d') : '',
        asins: String(r[3]),
        status: String(r[8] || 'new'),
        title: String(r[9] || r[4] || ''),
        note: String(r[11] || ''),
        pay: Number(r[C.pay - 1]) || 0
      };
    });
}

/** New filmers sign themselves up with the Join Code. Their name, email and phone go on the Team tab. */
function joinTeam(form) {
  const s = settings_();
  const name = String(form.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const email = String(form.email || '').trim().slice(0, 120);
  const phone = String(form.phone || '').trim().slice(0, 40);
  if (!s.joinCode || String(form.joinCode || '').trim().toUpperCase() !== s.joinCode) throw new Error('That join code is not right. Ask whoever invited you.');
  if (name.split(' ').length < 2) throw new Error('Please type your first and last name.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Please type a real email address.');

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const team = tab_(TAB.team);
    if (team.getLastRow() > 1) {
      const rows = team.getRange(2, 1, team.getLastRow() - 1, 5).getValues();
      for (let i = 0; i < rows.length; i++) {
        if (String(rows[i][4]).trim().toLowerCase() === email.toLowerCase()) {
          throw new Error('That email already has a code. Ask the team to send it to you again.');
        }
      }
    }
    const code = newCode_();
    team.appendRow([name, code, s.startActive, 'Joined from the page', email, false, '', phone, new Date()]);
    const to = alertTo_(s);
    if (to) MailApp.sendEmail(to, 'Influencer Video Drop: new filmer joined',
      name + ' (' + email + (phone ? ', ' + phone : '') + ') just joined. Code: ' + code + '.' +
      (s.startActive ? '' : '\nThey are waiting for you to set Active to TRUE on the Team tab.') + '\n\n' + ss_().getUrl());
    return { code: code, active: s.startActive, link: personalLink_(code) };
  } finally {
    lock.releaseLock();
  }
}

/** Turns an Amazon app share link (a.co/d/..., amzn.to/...) into an ASIN. */
function resolveLink(code, url) {
  requireMember_(code);
  url = String(url || '').trim();
  if (!/^https?:\/\/(a\.co|amzn\.to|amzn\.com|www\.amazon\.com|amazon\.com)\//i.test(url)) return null;
  for (let hop = 0; hop < 5; hop++) {
    const m = url.match(/\/(?:dp|gp\/product|gp\/aw\/d|d)\/([A-Z0-9]{10})(?:[\/?]|$)/i);
    if (m && /amazon\./i.test(url)) return m[1].toUpperCase();
    let res;
    try { res = UrlFetchApp.fetch(url, { followRedirects: false, muteHttpExceptions: true }); }
    catch (e) { return null; }
    const h = res.getAllHeaders();
    const next = h.Location || h.location;
    if (!next) {
      const body = res.getContentText().slice(0, 200000);
      const b = body.match(/\/dp\/([A-Z0-9]{10})/);
      return b ? b[1] : null;
    }
    url = /^https?:/i.test(next) ? next : url.replace(/^(https?:\/\/[^\/]+).*$/, '$1') + next;
  }
  return null;
}

/** Warns the filmer before upload if a product was already filmed or is already on the storefront. */
function checkAsins(code, asins) {
  requireMember_(code);
  const want = {};
  (asins || []).forEach(function (a) { want[String(a).toUpperCase()] = true; });
  const warnings = [];

  const subs = tab_(TAB.subs);
  if (subs.getLastRow() > 1) {
    subs.getRange(2, 1, subs.getLastRow() - 1, 9).getValues().forEach(function (r) {
      if (String(r[8]) === 'rejected') return;
      String(r[3]).split(/[,\s]+/).forEach(function (a) {
        if (want[a]) warnings.push(a + ' was already sent in by ' + r[2] + ' (' + r[0] + ').');
      });
    });
  }
  const store = tab_(TAB.store);
  if (store.getLastRow() > 1) {
    store.getRange(2, 1, store.getLastRow() - 1, 2).getValues().forEach(function (r) {
      const a = String(r[0]).trim().toUpperCase();
      if (want[a]) warnings.push(a + ' already has a video on the storefront' + (r[1] ? ': "' + r[1] + '"' : '') + '.');
    });
  }
  return warnings;
}

/** Reserves a video ID so the upload can start the moment the filmer stops recording. */
function beginSubmission(code) {
  requireMember_(code);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const n = Number(PROPS.getProperty('NEXT_NUM') || '1');
    PROPS.setProperty('NEXT_NUM', String(n + 1));
    return { id: 'LIV-' + ('0000' + n).slice(-4), chunkSize: CHUNK_SIZE };
  } finally {
    lock.releaseLock();
  }
}

/** One-time agreement. Saved on the Team tab and, word for word, on the Agreements tab. */
function signAgreement(code, data) {
  const m = requireMember_(code);
  const s = settings_();
  const typed = String((data && data.signedName) || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!data || !data.agreed) throw new Error('Please check every box to agree.');
  if (typed.split(' ').length < 2) throw new Error('Type your first and last name to sign.');
  const statements = (data.statements || []).slice(0, 10).map(function (x) { return String(x).slice(0, 800); });
  const now = new Date();
  tab_(TAB.team).getRange(m.row, 10, 1, 3).setValues([[typed, now, s.version]]);
  tab_(TAB.agree).appendRow([now, m.name, m.code, typed, s.version, s.company, statements.join('\n\n')]);
  return { ok: true, signedName: typed };
}

function cleanUpcs_(list) {
  const out = [];
  (list || []).forEach(function (a) {
    a = String(a).trim().replace(/\D/g, '');
    if (a.length >= 8 && a.length <= 14 && out.indexOf(a) < 0) out.push(a);
  });
  return out.slice(0, 10);
}

function cleanAsins_(list) {
  const out = [];
  (list || []).forEach(function (a) {
    a = String(a).trim().toUpperCase();
    if (/^[A-Z0-9]{10}$/.test(a) && out.indexOf(a) < 0) out.push(a);
  });
  return out;
}

function startUpload(code, id, kind, fileName, mimeType, size, origin) {
  const member = requireMember_(code);
  if (kind !== 'w9' && !/^LIV-\d{4,}$/.test(id)) throw new Error('Bad submission ID.');
  if (kind === 'w9' && size > 20 * 1024 * 1024) throw new Error('That file is too big for a W-9. Use a PDF or a photo.');
  const ext = (String(fileName).match(/\.([A-Za-z0-9]{2,5})$/) || [, kind === 'video' ? 'mp4' : 'jpg'])[1].toLowerCase();
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const name = kind === 'video' ? id + '.' + ext : kind === 'w9' ? 'W-9 - ' + member.name + ' - ' + stamp + '.' + ext : id + '-thumb.' + ext;
  const parent = kind === 'w9' ? PROPS.getProperty('W9_FOLDER_ID') : PROPS.getProperty('FOLDER_ID');
  mimeType = mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg');

  const direct = DIRECT_ORIGINS.indexOf(String(origin || '')) >= 0;
  const headers = {
    Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    'X-Upload-Content-Type': mimeType,
    'X-Upload-Content-Length': String(size)
  };
  // With the page's Origin on the request, Google lets that page send the file straight to Drive
  // (much faster). The upload link only works for this one file.
  if (direct) headers.Origin = origin;
  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    payload: JSON.stringify({ name: name, parents: [parent], mimeType: mimeType }),
    headers: headers,
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) throw new Error('Google Drive would not start the upload: ' + res.getContentText().slice(0, 200));
  const rh = res.getAllHeaders();
  const location = rh.Location || rh.location;
  const token = Utilities.getUuid();
  CacheService.getScriptCache().put('up_' + token, JSON.stringify({ loc: location, mime: mimeType, size: size, name: name }), 21600);
  return { token: token, name: name, chunkSize: UPLOAD_CHUNK, url: direct ? location : '' };
}

function upInfo_(token) {
  const raw = CacheService.getScriptCache().get('up_' + token);
  if (!raw) throw new Error('This upload expired. Please start again.');
  return JSON.parse(raw);
}

function nextOffset_(res) {
  const h = res.getAllHeaders();
  const range = h.Range || h.range;
  if (!range) return 0;
  return Number(String(range).split('-')[1]) + 1;
}

function uploadChunk(token, b64, start) {
  const info = upInfo_(token);
  const bytes = Utilities.base64Decode(b64);
  const end = start + bytes.length - 1;
  const res = UrlFetchApp.fetch(info.loc, {
    method: 'put',
    payload: Utilities.newBlob(bytes, info.mime),
    headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + info.size },
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code === 308) return { done: false, next: nextOffset_(res) };
  if (code === 200 || code === 201) return { done: true, fileId: JSON.parse(res.getContentText()).id };
  throw new Error('Upload piece failed (' + code + ').');
}

function uploadStatus(token) {
  const info = upInfo_(token);
  const res = UrlFetchApp.fetch(info.loc, {
    method: 'put',
    payload: '',
    headers: { 'Content-Range': 'bytes */' + info.size },
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code === 308) return { done: false, next: nextOffset_(res) };
  if (code === 200 || code === 201) return { done: true, fileId: JSON.parse(res.getContentText()).id };
  throw new Error('Could not check the upload (' + code + ').');
}

function finishSubmission(code, id, data) {
  const m = requireMember_(code);
  const s = settings_();
  if (m.signedVersion !== s.version) throw new Error('Please sign the filmer agreement first. It only takes a minute, and you only do it once.');
  if (!data.confirmTerms) throw new Error('Please check the box to confirm this video follows your agreement.');
  const folder = folder_();
  const video = DriveApp.getFileById(data.videoFileId);
  const thumb = data.thumbFileId ? DriveApp.getFileById(data.thumbFileId) : null;
  const asins = cleanAsins_(data.asins);
  const upcs = cleanUpcs_(data.upcs);
  if (!asins.length && !upcs.length) throw new Error('Tag the product first: paste the Amazon link or scan the barcode.');
  if (asins.length > 10) throw new Error('Please tag 10 products or fewer.');
  const agreedAt = new Date();
  const rights = {
    signedName: m.signedName,
    agreementSignedAt: m.signedAt ? new Date(m.signedAt).toISOString() : '',
    agreedAt: agreedAt.toISOString(),
    version: s.version,
    company: s.company,
    perVideoConfirmation: String(data.confirmText || '').slice(0, 600)
  };
  const card = {
    id: id,
    filmer: m.name,
    asins: asins,
    upcs: upcs,
    filmerCode: m.code,
    titleIdea: String(data.titleIdea || '').slice(0, 150),
    notes: String(data.notes || '').slice(0, 1000),
    video: video.getName(),
    thumb: thumb ? thumb.getName() : '',
    originalFileName: String(data.originalFileName || '').slice(0, 200),
    submittedAt: agreedAt.toISOString(),
    status: 'new',
    rights: rights
  };
  folder.createFile(id + '.json', JSON.stringify(card, null, 2), 'application/json');

  tab_(TAB.subs).appendRow([
    id, agreedAt, m.name, asins.join(', '), card.titleIdea, card.notes,
    card.video, card.thumb, 'new', '', agreedAt, '', video.getUrl(),
    card.originalFileName, rights.signedName, agreedAt, rights.version, '', '',
    m.code, upcs.join(', ')
  ]);
  markFilmed_(asins, m.name);
  return { id: id, recent: recentFor_(m.name) };
}

/** Called after a filmer uploads their W-9. Marks it received on the Team tab for you to double-check. */
function finishW9(code, fileId) {
  const m = requireMember_(code);
  const file = DriveApp.getFileById(fileId);
  if (file.getParents().next().getId() !== PROPS.getProperty('W9_FOLDER_ID')) throw new Error('Upload problem. Please try again.');
  const sh = tab_(TAB.team);
  const rows = sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0]).trim().toUpperCase() === m.code) {
      sh.getRange(i + 2, 6).setValue('Yes (uploaded ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd') + ', check it)');
      break;
    }
  }
  const s = settings_();
  const to = alertTo_(s);
  if (to) MailApp.sendEmail(to, 'Influencer Video Drop: W-9 received from ' + m.name,
    m.name + ' uploaded a W-9. It is in your "Influencer Video Drop W-9s (private)" Drive folder: ' + file.getUrl() +
    '\n\nPlease look it over (name, address, TIN, signature).');
  return true;
}

function markFilmed_(asins, name) {
  const sh = tab_(TAB.assign);
  if (sh.getLastRow() < 2) return;
  const rng = sh.getRange(2, 1, sh.getLastRow() - 1, 6);
  const rows = rng.getValues();
  let changed = false;
  rows.forEach(function (r) {
    if (asins.indexOf(String(r[0]).trim().toUpperCase()) >= 0 && String(r[4]).toLowerCase() !== 'filmed') {
      r[4] = 'Filmed'; r[5] = name; changed = true;
    }
  });
  if (changed) rng.setValues(rows);
}

// ---------------- status sync + pay + dashboard (runs every 15 minutes) ----------------
// The extension writes its progress into each job card. This copies it into the spreadsheet,
// locks in pay when a video is approved, refreshes the Creator Dashboard, and sends tax alerts.

function syncStatuses() {
  try { enrichCards_(10); } catch (e) { console.warn('enrich failed: ' + e); }
  const s = settings_();
  const sh = tab_(TAB.subs);
  if (sh.getLastRow() > 1) {
    // One pass over the folder: job card name -> file
    const cards = {};
    const it = folder_().getFilesByType('application/json');
    while (it.hasNext()) {
      const f = it.next();
      const n = f.getName();
      if (/^LIV-\d+\.json$/.test(n)) cards[n.replace('.json', '')] = f;
    }

    const rng = sh.getRange(2, 1, sh.getLastRow() - 1, SUB_HEADERS.length);
    const rows = rng.getValues();
    let changed = false;
    rows.forEach(function (r) {
      const status = String(r[C.status - 1] || 'new');
      if (NO_SYNC.indexOf(status) >= 0) return;
      const f = cards[r[0]];
      if (!f) return;
      const lastSync = r[C.updated - 1] ? new Date(r[C.updated - 1]).getTime() : 0;
      if (f.getLastUpdated().getTime() <= lastSync) return;
      try {
        applyCard_(r, JSON.parse(f.getBlob().getDataAsString()), s);
        changed = true;
      } catch (e) {
        // A half-synced card. It will be picked up next run.
      }
    });
    if (changed) rng.setValues(rows);
  }
  refreshDashboard();
}

function applyCard_(r, card, s) {
  const newStatus = String(card.status || r[C.status - 1] || 'new');
  r[C.status - 1] = newStatus;
  r[C.finalTitle - 1] = card.title || '';
  r[C.updated - 1] = new Date();
  r[C.note - 1] = card.reviewerNote || '';
  if (card.asins && card.asins.length) r[C.asins - 1] = card.asins.join(', ');
  if (ACCEPTED.indexOf(newStatus) >= 0 && r[C.pay - 1] === '') {
    r[C.pay - 1] = s.rate;          // pay locked in at today's rate
    r[C.approvedAt - 1] = new Date();
  }
  if (newStatus === 'rejected' || newStatus === 'new') {
    r[C.pay - 1] = '';              // moved out of approved = not owed
    r[C.approvedAt - 1] = '';
  }
}

function updateRow_(id, card) {
  const sh = tab_(TAB.subs);
  if (sh.getLastRow() < 2) return;
  const ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === id) {
      const rng = sh.getRange(i + 2, 1, 1, SUB_HEADERS.length);
      const row = rng.getValues()[0];
      applyCard_(row, card, settings_());
      rng.setValues([row]);
      return;
    }
  }
}

/** Rebuilds the Creator Dashboard tab and emails alerts. Safe to run by hand anytime. */
function refreshDashboard() {
  const s = settings_();
  const earn = earnings_();
  const team = teamRows_();
  const names = {};
  team.forEach(function (t) { names[t.name] = t; });
  Object.keys(earn).forEach(function (n) { if (!names[n]) names[n] = null; });

  const now = new Date();
  const rows = Object.keys(names).sort().map(function (n) {
    const m = names[n];
    const e = earn[n] || { sent: 0, approvedYear: 0, rejectedYear: 0, earnedYear: 0, paidYear: 0, owed: 0 };
    return [n, m ? m.code : '(not on Team tab)', e.sent, e.approvedYear, e.rejectedYear,
      e.earnedYear, e.paidYear, e.owed, m && m.w9 ? 'Yes' : 'No', m && m.flReported ? m.flReported : 'No',
      flStatus_(e, m, s), taxStatus_(e, m, s), now];
  });

  const dash = tab_(TAB.dash);
  if (dash.getLastRow() > 1) dash.getRange(2, 1, dash.getLastRow() - 1, 13).clearContent();
  if (rows.length) {
    dash.getRange(2, 1, rows.length, 13).setValues(rows);
    dash.getRange(2, 6, rows.length, 3).setNumberFormat('$#,##0.00');
  }
  sendAlerts_(earn, names, s);
}

function sendAlerts_(earn, members, s) {
  const year = new Date().getFullYear();
  const lines = [];
  Object.keys(earn).forEach(function (n) {
    const e = earn[n];
    const m = members[n];
    const projected = e.paidYear + e.owed;
    const levels = [];
    if (!(m && m.w9) && projected >= s.w9At) levels.push(['w9', n + ': ' + money_(projected) + ' paid or owed this year with no W-9 on file. Get a W-9 before the next payment.']);
    if (!(m && m.flReported) && projected >= s.flThreshold) levels.push(['fl', n + ': ' + money_(projected) + ' paid or owed this year. Florida requires a New Hire report for contractors paid ' + money_(s.flThreshold) + '+ in a year, within 20 days at servicesforemployers.floridarevenue.com. You need their name, address, SSN and date of birth. Then put the date in the Team tab, "FL New Hire Reported" column.']);
    if (projected >= s.threshold) levels.push(['over', n + ': ' + money_(projected) + ' paid or owed this year, at or over the ' + money_(s.threshold) + ' 1099-NEC threshold. Plan to file a 1099-NEC for ' + year + '.']);
    levels.forEach(function (l) {
      const key = ['alert', year, n, l[0]].join('|');
      if (!PROPS.getProperty(key)) {
        lines.push(l[1]);
        PROPS.setProperty(key, new Date().toISOString());
      }
    });
  });
  const to = alertTo_(s);
  if (lines.length && to) {
    MailApp.sendEmail(to, 'Influencer Video Drop: contractor tax alert',
      'Heads up from the Influencer Video Drop tracker:\n\n- ' + lines.join('\n- ') +
      '\n\nSee the Creator Dashboard tab: ' + ss_().getUrl() +
      '\n\nThis is a tracking reminder, not tax advice. Check with your CPA.');
  }
}

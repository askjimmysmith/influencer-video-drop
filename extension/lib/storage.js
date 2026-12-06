// Settings live in chrome.storage. Big things (folder access, manual video files) live in IndexedDB.
const DB_NAME = 'liu-db';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbGet(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store).objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSet(store, key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    t.objectStore(store).put(value, key);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function idbDel(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    t.objectStore(store).delete(key);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export const DEFAULT_SETTINGS = {
  mode: 'submit',           // 'submit' (straight to Amazon) or 'draft'
  delaySec: 75,             // seconds between uploads in a batch (randomized +/- a third)
  closeTabAfter: true,
  titleMaxLen: 60,           // Amazon's limit
  removeAutoCaption: true,
  allowFirstResult: false,  // never guess a product
  autoThumb: true,
  parentMode: 'both',       // when a product has a parent ASIN: tag the child AND the parent (Jimmy's rule)
  thumbTemplate: 'Mix it up', // default thumbnail look ('Mix it up' = a different look each video)
  aiProvider: 'none',       // 'none' | 'xai' | 'anthropic'
  aiKey: '',
  aiModel: '',
  aiAutoFill: false
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  s.titleMaxLen = Math.min(Number(s.titleMaxLen) || 60, 60); // Amazon allows 60 characters
  if (!s.parentModeChosen) s.parentMode = 'both';            // default: always tag the parent too
  if (!s.thumbChosen) s.thumbTemplate = 'Mix it up';         // vary the look by default
  if (!s.firstResultChosen) s.allowFirstResult = false;      // guessing could tag the wrong product
  if (!s.modeChosen) s.mode = 'submit';                       // old default was draft
  if (!s.delayChosen || Number(s.delaySec) < 30) s.delaySec = 75; // back-to-back uploads trip Amazon's human check
  return s;
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
}

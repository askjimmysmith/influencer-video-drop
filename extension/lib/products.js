// Product titles, brands and parent ASINs, looked up by your web app (never from this browser).
// Results are cached for 14 days so the same ASIN is only looked up once.
const CACHE_KEY = 'productCache';
const MAX_AGE = 14 * 24 * 60 * 60 * 1000;

let cache = null;
async function loadCache() {
  if (!cache) cache = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY] || {};
  return cache;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
function isBlocked(html) { return /validateCaptcha|captcha|Enter the characters you see/i.test(html) && !/id="productTitle"/.test(html); }
async function readPage(url, credentials) {
  const res = await fetch(url, { credentials });
  if (!res.ok) throw new Error('Amazon returned ' + res.status);
  return res.text();
}

// Product details now come from your Google web app, which reads Amazon from Google's servers.
// The extension itself never opens or reads Amazon product pages, so nothing ties those
// lookups to your Amazon account or your browser.
let lookup = null;      // (asin) => Promise<{asin,title,brand,image,parentAsin,selfParent,error}>
let upcLookup = null;   // (upc) => Promise<{asin}>
export function setLookup(fn, upcFn) { lookup = fn; upcLookup = upcFn || null; }

// Save product details the web app already looked up (they come with each team video).
export async function seedProducts(list) {
  const c = await loadCache();
  let changed = false;
  for (const p of list || []) {
    if (!p || !p.asin || !p.title) continue;
    const cur = c[p.asin];
    if (cur && cur.v === 7 && cur.title) continue;
    c[p.asin] = { asin: p.asin, title: p.title, brand: p.brand || '', image: p.image || '', parentAsin: p.parentAsin || '',
      selfParent: !!p.selfParent, hasVariations: !!p.parentAsin, v: 7, at: Date.now() };
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ [CACHE_KEY]: c });
}

export async function getProduct(asin) {
  const c = await loadCache();
  const hit = c[asin];
  if (hit && hit.title && hit.v === 7 && Date.now() - hit.at < MAX_AGE) return hit;
  if (!lookup) return { asin, title: '', error: 'Not connected to your web app yet.' };
  try {
    const r = await lookup(asin);
    if (!r || r.error || !r.title) return { asin, title: '', error: (r && r.error) || 'Could not read the product. The name will be filled in from the upload page.' };
    const rec = { asin, title: r.title, brand: r.brand || '', image: r.image || '', parentAsin: r.parentAsin || '',
      selfParent: !!r.selfParent, hasVariations: !!r.parentAsin, v: 7, at: Date.now() };
    c[asin] = rec;
    await chrome.storage.local.set({ [CACHE_KEY]: c });
    return rec;
  } catch (e) {
    return { asin, title: '', error: String(e.message || e) };
  }
}

// Products with variations (colors, sizes) can have a parent ASIN in the page data. But product
// pages also carry data for OTHER products (related items, sponsored items, other colors),
// each with its own parent. So a parent only counts when it sits in the same bit of page data
// as this product's own ASIN. Anything farther away is ignored, so a related product or a
// different color never gets tagged by mistake.
export function findParent(html, doc, asin) {
  const text = decode(html);
  const childAt = [];
  for (const m of text.matchAll(new RegExp(asin, 'g'))) childAt.push(m.index);
  const near = (i) => childAt.some((c) => Math.abs(c - i) < 300);
  const score = {};
  let selfParent = false;
  const strong = [
    /[pP]arent_?[aA][sS][iI][nN]["']?\s*[:=]\s*["']?([A-Z0-9]{10})\b/g,
    /data-parent-asin=["']([A-Z0-9]{10})["']/g,
    /name=["']parentASIN["'][^>]*value=["']([A-Z0-9]{10})["']/gi,
    /value=["']([A-Z0-9]{10})["'][^>]*name=["']parentASIN["']/gi
  ];
  for (const re of strong) for (const m of text.matchAll(re)) {
    if (!near(m.index)) continue;
    if (m[1] === asin) { selfParent = true; continue; }
    score[m[1]] = (score[m[1]] || 0) + 1;
  }
  const candidates = Object.keys(score).sort((x, y) => score[y] - score[x]).map((x) => ({ asin: x, near: true }));
  const hasVariations = !!doc.querySelector(
    '#twister li, #twister option, [id^="variation_"] li, .inline-twister-row, #inline-twister-expander-content, [data-csa-c-content-id*="twister"]')
    || /dimensionToAsinMap|asinVariationValues/.test(text);
  // Short bits of page code, kept only so the lookup can be fixed. They stay on your
  // computer unless you click "Copy page clues".
  const clues = { pageLength: html.length, keys: [], asins: [] };
  const keyRe = /.{0,70}(parentAsin|parent_asin|parentASIN|dimensionToAsinMap|asinVariationValues|landingAsin|product-reviews\/|twister-js-init|twisterData).{0,70}/g;
  for (const m of text.matchAll(keyRe)) { clues.keys.push(m[0].replace(/\s+/g, ' ')); if (clues.keys.length >= 20) break; }
  const seen = new Set();
  for (const m of text.matchAll(/.{0,50}\b(B0[A-Z0-9]{8})\b.{0,50}/g)) {
    if (m[1] === asin || seen.has(m[1])) continue;
    seen.add(m[1]);
    clues.asins.push(m[0].replace(/\s+/g, ' '));
    if (clues.asins.length >= 40) break;
  }
  return { candidates, hasVariations, clues, selfParent: selfParent && !candidates.length };
}

// Only parents found right next to this product's own ASIN make it here, so take the top one.
export async function confirmParent(candidates) {
  return candidates.length ? candidates[0].asin : '';
}

// An earlier version sometimes picked a related product's parent. Return those old guesses
// (still in the cache) so the dashboard can take them back off a video.
export async function oldParentGuesses(asins) {
  const c = await loadCache();
  return asins.map((a) => c[a]).filter((r) => r && [4, 5, 6].includes(r.v) && r.parentAsin).map((r) => r.parentAsin);
}

// cacheOnly: use only what was looked up before; read nothing from Amazon (used for bulk uploads).
export async function getProducts(asins, { cacheOnly = false } = {}) {
  const out = [];
  const c = await loadCache();
  if (cacheOnly) return asins.map((a) => (c[a] && c[a].v === 7 && c[a].title ? c[a] : { asin: a, title: '' }));
  for (const a of asins) {
    const cached = c[a] && c[a].v === 7 && c[a].title;
    out.push(await getProduct(a));
    if (!cached) await pause(300);
  }
  return out;
}

// A filmer scanned a barcode instead of pasting a link. Your web app searches Amazon for it
// (from Google's servers) and takes the first real result. You confirm it in the review screen.
export async function asinFromUpc(upc) {
  if (!upcLookup) return null;
  try { const r = await upcLookup(upc); return (r && r.asin) || null; } catch (e) { return null; }
}

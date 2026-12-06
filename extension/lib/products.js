// Looks up a product's title and brand from its Amazon page (anonymously when it can).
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

export async function getProduct(asin) {
  const c = await loadCache();
  const hit = c[asin];
  if (hit && hit.title && hit.v === 7 && Date.now() - hit.at < MAX_AGE) return hit;

  try {
    // Look the page up WITHOUT your Amazon sign-in. These background page reads don't look like
    // a person browsing, and doing them as your account is what can make Amazon ask your account
    // "are you human" in the middle of an upload. Only if Amazon blocks the anonymous read do we
    // try once more as you.
    let html = await readPage(`https://www.amazon.com/dp/${asin}`, 'omit');
    // Never retry as your account: if Amazon blocks the anonymous read, skip it. The product
    // name is read from Amazon's own tagging panel during the upload instead.
    if (isBlocked(html)) return { asin, title: '', error: 'Amazon did not show this product right now. The name will be filled in from the upload page.' };
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = (doc.querySelector('#productTitle')?.textContent || '').replace(/\s+/g, ' ').trim();
    if (!title) {
      const captcha = /captcha/i.test(html);
      return { asin, title: '', error: captcha ? 'Amazon asked for a captcha. Open amazon.com in a tab once, then try again.' : 'Could not read the product title.' };
    }
    const brand = (doc.querySelector('#bylineInfo')?.textContent || '')
      .replace(/\s+/g, ' ').trim()
      .replace(/^Visit the\s+/i, '').replace(/\s+Store$/i, '').replace(/^Brand:\s*/i, '');
    const image = doc.querySelector('#landingImage')?.getAttribute('src') || '';
    const found = findParent(html, doc, asin);
    const { hasVariations } = found;
    const parentAsin = await confirmParent(found.candidates);
    const clues = parentAsin ? null : found.clues;
    const rec = { asin, title, brand, image, parentAsin, hasVariations, clues, selfParent: found.selfParent, v: 7, at: Date.now() };
    c[asin] = rec;
    await chrome.storage.local.set({ [CACHE_KEY]: c });
    return rec;
  } catch (e) {
    return { asin, title: '', error: String(e.message || e) };
  }
}

function decode(html) {
  return html
    .replace(/&quot;|&#34;|&#x22;|\\u0022/gi, '"')
    .replace(/&#39;|&#x27;|\\u0027/gi, "'")
    .replace(/\\+"/g, '"');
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
    out.push(await getProduct(a)); // one at a time, with a short pause, to be gentle with Amazon
    if (!cached) await pause(800 + Math.random() * 1200);
  }
  return out;
}

// A filmer scanned a barcode instead of pasting a link. Search Amazon for it (signed in as you)
// and take the first real product result. You confirm it in the review screen.
export async function asinFromUpc(upc) {
  try {
    let html = await readPage(`https://www.amazon.com/s?k=${encodeURIComponent(upc)}`, 'omit');
    if (isBlocked(html)) return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const hit = [...doc.querySelectorAll('[data-component-type="s-search-result"][data-asin]')]
      .find((el) => /^[A-Z0-9]{10}$/.test(el.getAttribute('data-asin')) && !el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text'));
    return hit ? hit.getAttribute('data-asin') : null;
  } catch (e) {
    return null;
  }
}

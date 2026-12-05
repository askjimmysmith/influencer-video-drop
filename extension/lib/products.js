// Looks up a product's title and brand from its Amazon page (uses your normal Amazon sign-in).
// Results are cached for 14 days so the same ASIN is only looked up once.
const CACHE_KEY = 'productCache';
const MAX_AGE = 14 * 24 * 60 * 60 * 1000;

let cache = null;
async function loadCache() {
  if (!cache) cache = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY] || {};
  return cache;
}

export async function getProduct(asin) {
  const c = await loadCache();
  const hit = c[asin];
  if (hit && hit.title && hit.v === 3 && Date.now() - hit.at < MAX_AGE) return hit;

  try {
    const res = await fetch(`https://www.amazon.com/dp/${asin}`, { credentials: 'include' });
    if (!res.ok) throw new Error('Amazon returned ' + res.status);
    const html = await res.text();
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
    const { parentAsin, hasVariations } = findParent(html, doc, asin);
    const rec = { asin, title, brand, image, parentAsin, hasVariations, v: 3, at: Date.now() };
    c[asin] = rec;
    await chrome.storage.local.set({ [CACHE_KEY]: c });
    return rec;
  } catch (e) {
    return { asin, title: '', error: String(e.message || e) };
  }
}

// Products with variations (colors, sizes) have a parent ASIN somewhere in the page data.
// Amazon writes it several ways (plain JSON, escaped JSON inside strings, hidden inputs,
// data attributes, links), so look for all of them and take the one that shows up most.
export function findParent(html, doc, asin) {
  const counts = {};
  const add = (a) => { if (a && /^[A-Z0-9]{10}$/.test(a) && a !== asin) counts[a] = (counts[a] || 0) + 1; };
  const patterns = [
    /[pP]arent_?[aA][sS][iI][nN][\\'"]*\s*[:=]\s*[\\'"]*([A-Z0-9]{10})\b/g,
    /data-parent-asin=["']([A-Z0-9]{10})["']/g,
    /name=["']parentASIN["'][^>]*value=["']([A-Z0-9]{10})["']/gi,
    /value=["']([A-Z0-9]{10})["'][^>]*name=["']parentASIN["']/gi,
    /parent[A-Za-z]*%22%3A%22([A-Z0-9]{10})/g
  ];
  for (const re of patterns) for (const m of html.matchAll(re)) add(m[1]);
  const best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || '';
  const hasVariations = !!best || !!doc.querySelector(
    '#twister li, #twister option, [id^="variation_"] li, .inline-twister-row, #inline-twister-expander-content, [data-csa-c-content-id*="twister"]');
  return { parentAsin: best, hasVariations };
}

export async function getProducts(asins) {
  const out = [];
  for (const a of asins) out.push(await getProduct(a)); // one at a time, to be gentle with Amazon
  return out;
}

// A filmer scanned a barcode instead of pasting a link. Search Amazon for it (signed in as you)
// and take the first real product result. You confirm it in the review screen.
export async function asinFromUpc(upc) {
  try {
    const res = await fetch(`https://www.amazon.com/s?k=${encodeURIComponent(upc)}`, { credentials: 'include' });
    if (!res.ok) return null;
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const hit = [...doc.querySelectorAll('[data-component-type="s-search-result"][data-asin]')]
      .find((el) => /^[A-Z0-9]{10}$/.test(el.getAttribute('data-asin')) && !el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text'));
    return hit ? hit.getAttribute('data-asin') : null;
  } catch (e) {
    return null;
  }
}

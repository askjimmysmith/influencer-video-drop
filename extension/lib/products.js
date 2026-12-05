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
  if (hit && hit.title && hit.v === 4 && Date.now() - hit.at < MAX_AGE) return hit;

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
    const { parentAsin, hasVariations, clues } = findParent(html, doc, asin);
    const rec = { asin, title, brand, image, parentAsin, hasVariations, clues, v: 4, at: Date.now() };
    c[asin] = rec;
    await chrome.storage.local.set({ [CACHE_KEY]: c });
    return rec;
  } catch (e) {
    return { asin, title: '', error: String(e.message || e) };
  }
}

// Products with variations (colors, sizes) have a parent ASIN somewhere in the page data.
// Amazon writes it several ways: plain JSON, JSON tucked inside HTML attributes (&quot;),
// escaped JSON inside strings, hidden inputs, data attributes and links. Check them all
// and take the one that shows up most. The reviews link is a last resort, because Amazon
// groups reviews under the parent.
export function findParent(html, doc, asin) {
  const text = html
    .replace(/&quot;|&#34;|&#x22;|\\u0022/gi, '"')
    .replace(/&#39;|&#x27;|\\u0027/gi, "'")
    .replace(/\\+"/g, '"');
  const counts = {};
  const add = (a, w = 1) => { if (a && /^[A-Z0-9]{10}$/.test(a) && a !== asin) counts[a] = (counts[a] || 0) + w; };
  const strong = [
    /[pP]arent_?[aA][sS][iI][nN]["']?\s*[:=]\s*["']?([A-Z0-9]{10})\b/g,
    /data-parent-asin=["']([A-Z0-9]{10})["']/g,
    /name=["']parentASIN["'][^>]*value=["']([A-Z0-9]{10})["']/gi,
    /value=["']([A-Z0-9]{10})["'][^>]*name=["']parentASIN["']/gi,
    /parent[A-Za-z]*%22%3A%22([A-Z0-9]{10})/g
  ];
  for (const re of strong) for (const m of text.matchAll(re)) add(m[1], 10);
  let best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || '';
  const hasVariations = !!best || !!doc.querySelector(
    '#twister li, #twister option, [id^="variation_"] li, .inline-twister-row, #inline-twister-expander-content, [data-csa-c-content-id*="twister"]');
  if (!best && hasVariations) {
    for (const m of text.matchAll(/\/product-reviews\/([A-Z0-9]{10})/g)) add(m[1]);
    best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || '';
  }
  // If it still can't find one, keep a few short bits of the page around the word "parent"
  // so the lookup can be fixed. These stay on your computer unless you click "Copy page clues".
  let clues = null;
  if (!best && hasVariations) {
    clues = [];
    for (const m of text.matchAll(/.{0,60}(parent|product-reviews|twister).{0,60}/gi)) {
      clues.push(m[0].replace(/\s+/g, ' '));
      if (clues.length >= 25) break;
    }
  }
  return { parentAsin: best, hasVariations, clues };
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

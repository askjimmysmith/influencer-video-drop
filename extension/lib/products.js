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
  if (hit && hit.title && hit.v === 5 && Date.now() - hit.at < MAX_AGE) return hit;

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
    const found = findParent(html, doc, asin);
    const { hasVariations, clues } = found;
    const parentAsin = await confirmParent(found.candidates, asin);
    const rec = { asin, title, brand, image, parentAsin, hasVariations, clues, v: 5, at: Date.now() };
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

// Products with variations (colors, sizes) have a parent ASIN in the page data. But product
// pages also carry data for OTHER products (related and sponsored items), each with its own
// parent. So this only lists candidates, ranked by how close they sit to this product's own
// ASIN in the page. confirmParent() then double-checks the winner before it is used.
export function findParent(html, doc, asin) {
  const text = decode(html);
  const childAt = [];
  for (const m of text.matchAll(new RegExp(asin, 'g'))) childAt.push(m.index);
  const near = (i) => childAt.some((c) => Math.abs(c - i) < 600);
  const score = {};
  const add = (a, i, w) => {
    if (!a || !/^[A-Z0-9]{10}$/.test(a) || a === asin) return;
    score[a] = (score[a] || 0) + w + (near(i) ? 100 : 0);
  };
  const strong = [
    /[pP]arent_?[aA][sS][iI][nN]["']?\s*[:=]\s*["']?([A-Z0-9]{10})\b/g,
    /data-parent-asin=["']([A-Z0-9]{10})["']/g,
    /name=["']parentASIN["'][^>]*value=["']([A-Z0-9]{10})["']/gi,
    /value=["']([A-Z0-9]{10})["'][^>]*name=["']parentASIN["']/gi,
    /parent[A-Za-z]*%22%3A%22([A-Z0-9]{10})/g
  ];
  for (const re of strong) for (const m of text.matchAll(re)) add(m[1], m.index, 10);
  // Amazon groups reviews under the parent, so the reviews link is another hint.
  for (const m of text.matchAll(/\/product-reviews\/([A-Z0-9]{10})/g)) add(m[1], m.index, 5);
  const candidates = Object.keys(score).sort((a, b) => score[b] - score[a]).slice(0, 4)
    .map((a) => ({ asin: a, near: score[a] >= 100 }));
  const hasVariations = !!doc.querySelector(
    '#twister li, #twister option, [id^="variation_"] li, .inline-twister-row, #inline-twister-expander-content, [data-csa-c-content-id*="twister"]')
    || /dimensionToAsinMap|asinVariationValues/.test(text);
  // Short bits of page code around the word "parent", kept only so the lookup can be fixed.
  // They stay on your computer unless you click "Copy page clues".
  const clues = [];
  if (hasVariations) {
    for (const m of text.matchAll(/.{0,60}(parent|product-reviews|dimensionToAsinMap).{0,60}/gi)) {
      clues.push(m[0].replace(/\s+/g, ' '));
      if (clues.length >= 25) break;
    }
  }
  return { candidates: hasVariations ? candidates : [], hasVariations, clues };
}

// A real parent's page lists this product among its variations. Check that before tagging,
// so a related product's parent never gets tagged by mistake.
export async function confirmParent(candidates, child) {
  for (const cand of candidates) {
    try {
      const res = await fetch(`https://www.amazon.com/dp/${cand.asin}`, { credentials: 'include' });
      if (!res.ok) { if (cand.near) return cand.asin; continue; }
      const text = decode(await res.text());
      const map = text.search(/dimensionToAsinMap|asinVariationValues|colorToAsin|variationValues/);
      if (map >= 0 && text.indexOf(child, map) >= 0 && text.indexOf(child, map) - map < 20000) return cand.asin;
      if (map < 0 && cand.near && text.includes(child)) return cand.asin;
    } catch (e) {
      if (cand.near) return cand.asin;
    }
  }
  return '';
}

// An earlier version sometimes picked a related product's parent. Return those old guesses
// (still in the cache) so the dashboard can take them back off a video.
export async function oldParentGuesses(asins) {
  const c = await loadCache();
  return asins.map((a) => c[a]).filter((r) => r && r.v === 4 && r.parentAsin).map((r) => r.parentAsin);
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

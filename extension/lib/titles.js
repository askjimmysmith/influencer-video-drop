// Title ideas. Templates work with no setup. AI (Grok or Claude) is optional.

export function shortName(product, maxWords = 7) {
  let t = String(product?.title || '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return product?.asin || 'This Product';

  const cut = t.split(/\s[-–—|]\s|,|\s(?:with|for|compatible with|includes)\s/i)[0].trim();
  if (cut.length >= 12) t = cut;

  const words = t.split(' ');
  if (words.length > maxWords) t = words.slice(0, maxWords).join(' ');

  const brand = String(product?.brand || '').trim();
  if (brand && brand.length < 25 && !t.toLowerCase().includes(brand.toLowerCase())) t = brand + ' ' + t;
  return t.replace(/[\s,;:&-]+$/, '');
}

// Amazon won't take a colon in a video title (? and ! are fine).
export function cleanTitle(s) {
  return String(s || '').replace(/\s*:\s*/g, ' ').replace(/\s+/g, ' ').trim();
}

function fit(s, max) {
  s = cleanTitle(s);
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '');
}

// Build a title from a template, shrinking product names until it fits.
function build(tpl, products, max) {
  for (let words = 7; words >= 2; words--) {
    const names = products.map((p) => shortName(p, words));
    const s = cleanTitle(tpl(...names));
    if (s.length <= max) return s;
  }
  return fit(tpl(...products.map((p) => shortName(p, 2))), max);
}

const SINGLE = [
  (a) => `Is it worth it? ${a}!`,
  (a) => `${a} Honest Review`,
  (a) => `Watch Before You Buy the ${a}`,
  (a) => `Does the ${a} Really Work?`,
  (a) => `My Honest Take on the ${a}`,
  (a) => `How to Use the ${a}`,
  (a) => `Is the ${a} Worth It?`
];

const COMPARE = [
  (a, b) => `${a} vs ${b} Which One Wins?`,
  (a, b) => `${a} vs ${b} Honest Comparison`,
  (a, b) => `Watch Before You Buy ${a} vs ${b}`
];

export function templateTitles(products, titleIdea, maxLen = 60) {
  const out = [];
  if (titleIdea) out.push(fit(titleIdea, maxLen));
  const list = (products || []).filter(Boolean);
  if (!list.length) return out;
  const main = list[0];
  for (const t of SINGLE) out.push(build(t, [main], maxLen));
  if (list.length >= 2) {
    const a = list[0], b = list[1];
    // Only offer "vs" titles when the two products look different (not just two sizes of the same thing).
    if (shortName(a, 3).toLowerCase() !== shortName(b, 3).toLowerCase()) {
      for (const t of COMPARE) out.push(build(t, [a, b], maxLen));
    }
  }
  return [...new Set(out.filter(Boolean))];
}

export function aiReady(s) {
  return (s.aiProvider === 'xai' || s.aiProvider === 'anthropic') && !!s.aiKey;
}

export async function aiTitles(products, job, s) {
  if (!aiReady(s)) throw new Error('Add an AI key in Settings first.');
  const lines = products.map((p, i) => `${i + 1}. ${p.title || p.asin}${p.brand ? ` (brand: ${p.brand})` : ''}`).join('\n');
  const prompt = [
    'Write 5 title options for an Amazon Influencer product video.',
    'Products tagged in the video (the first one is the main product):',
    lines,
    job.titleIdea ? `The person who filmed it suggested: "${job.titleIdea}"` : '',
    job.notes ? `Filmer notes: ${job.notes}` : '',
    '',
    'Rules:',
    `- Every title must be ${s.titleMaxLen} characters or fewer.`,
    '- Never use a colon (:). Question marks and exclamation points are fine.',
    '- Sound like a real person giving an honest review. Curiosity is good, but it has to be true.',
    '- Use a short, natural product name (brand + what it is), not the full Amazon listing title.',
    '- No emojis, no prices, no discounts, no ALL CAPS words, no other store names, no medical claims, no guaranteed results.',
    '- Only use "vs" if two different products are being compared.',
    'Style examples from this creator\'s storefront:',
    '- Is it worth it? RunStar Digital Bathroom Scale!',
    '- Will Cats Love These? Just Try Cat Treats Review!',
    '',
    'Reply with only a JSON array of 5 strings.'
  ].filter((l) => l !== null).join('\n');

  let text = '';
  if (s.aiProvider === 'xai') {
    const res = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.aiKey}` },
      body: JSON.stringify({ model: s.aiModel || 'grok-4.3', messages: [{ role: 'user', content: prompt }] })
    });
    if (!res.ok) throw new Error(`Grok said no (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const j = await res.json();
    text = j.choices?.[0]?.message?.content || '';
  } else {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': s.aiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({ model: s.aiModel || 'claude-haiku-5-5', max_tokens: 600, messages: [{ role: 'user', content: prompt }] })
    });
    if (!res.ok) throw new Error(`Claude said no (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const j = await res.json();
    text = (j.content || []).map((c) => c.text || '').join('');
  }

  let arr = [];
  const m = text.match(/\[[\s\S]*\]/);
  try { arr = JSON.parse(m ? m[0] : text); }
  catch { arr = text.split('\n').map((l) => l.replace(/^[\s\d.)*"-]+|"\s*,?\s*$/g, '').trim()).filter(Boolean); }
  return arr.map((x) => fit(String(x), s.titleMaxLen)).filter(Boolean).slice(0, 5);
}

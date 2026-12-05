// Opens amazon.com/create/post, loads the form-filler into that tab,
// streams the video into it in 8 MB pieces, then tells it to run.
const CHUNK = 8 * 1024 * 1024;
const JOB_TIMEOUT = 12 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

function waitTabComplete(tabId, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); reject(new Error('Amazon took too long to load.')); }, timeout);
    function onUpd(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpd);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpd); resolve(); }
    }).catch(() => {});
  });
}

function channel(port, onStep) {
  let seq = 0;
  const waiting = new Map();
  let resolveResult, rejectResult;
  const result = new Promise((a, b) => { resolveResult = a; rejectResult = b; });

  port.onMessage.addListener((m) => {
    if (m.type === 'ack') {
      const w = waiting.get(m.seq);
      if (w) { waiting.delete(m.seq); m.error ? w.reject(new Error(m.error)) : w.resolve(m); }
    } else if (m.type === 'step') {
      onStep(m.text);
    } else if (m.type === 'result') {
      resolveResult(m);
    }
  });
  port.onDisconnect.addListener(() => {
    const err = new Error('The Amazon tab closed or reloaded before the upload finished.');
    waiting.forEach((w) => w.reject(err));
    waiting.clear();
    rejectResult(err);
  });

  const send = (msg) => new Promise((resolve, reject) => {
    const s = ++seq;
    waiting.set(s, { resolve, reject });
    port.postMessage({ ...msg, seq: s });
  });
  return { send, result };
}

export async function uploadToAmazon({ videoFile, thumbBlob, asins, title, settings, onStep = () => {} }) {
  onStep('Opening Amazon');
  const tab = await chrome.tabs.create({ url: 'https://www.amazon.com/create/post', active: true });
  try {
    await waitTabComplete(tab.id);
    await sleep(3000);
    const t = await chrome.tabs.get(tab.id);
    if (/\/ap\/signin/.test(t.url || '')) throw new Error('You are not signed in to your Amazon Influencer account in this Chrome profile.');
    if (!/amazon\.com\/create\/post/.test(t.url || '')) throw new Error('Amazon sent us to a different page: ' + t.url);

    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/selectors.js', 'content/amazon-uploader.js'] });
    const port = chrome.tabs.connect(tab.id, { name: 'liu-job' });
    const { send, result } = channel(port, onStep);

    await send({ type: 'begin', video: { name: videoFile.name, type: videoFile.type || 'video/mp4', size: videoFile.size } });
    for (let off = 0; off < videoFile.size; off += CHUNK) {
      const data = await blobToBase64(videoFile.slice(off, off + CHUNK));
      await send({ type: 'chunk', kind: 'video', data });
      onStep(`Handing the video to Amazon tab: ${Math.min(100, Math.round(((off + CHUNK) / videoFile.size) * 100))}%`);
    }
    if (thumbBlob) await send({ type: 'chunk', kind: 'thumb', data: await blobToBase64(thumbBlob) });

    await send({
      type: 'run',
      job: {
        asins,
        title,
        mode: settings.mode === 'submit' ? 'submit' : 'draft',
        removeAutoCaption: !!settings.removeAutoCaption,
        allowFirstResult: !!settings.allowFirstResult
      }
    });

    const res = await Promise.race([
      result,
      sleep(JOB_TIMEOUT).then(() => ({ ok: false, reason: 'The upload took longer than 12 minutes and was stopped.' }))
    ]);
    try { port.disconnect(); } catch (e) {}
    if (res.ok && settings.closeTabAfter) setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 6000);
    return { ok: !!res.ok, reason: res.reason || '', warnings: res.warnings || [], tabId: tab.id };
  } catch (e) {
    return { ok: false, reason: String(e.message || e), warnings: [], tabId: tab.id };
  }
}

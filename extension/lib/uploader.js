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

// What the Amazon tab is showing right now.
async function pageState(tabId) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const text = (document.body && document.body.innerText || '').slice(0, 6000);
      return {
        title: document.title,
        url: location.href,
        hasForm: !window.__liuOldPage && !!document.querySelector('input[type="file"]'),
        refused: /unable to support your request|sorry, something went wrong|we're sorry/i.test(text),
        human: /validateCaptcha|\/errors\//.test(location.href) ||
          /captcha|characters you see|not a robot|(are you|you are|you're|i am|i'm) (a )?human|solve (this|the) puzzle|continue shopping/i.test(text)
      };
    }
  });
  return r.result;
}

// If Amazon shows an "are you human" check, wait for you to finish it in that tab,
// then go back to the upload page and keep going. Gives up after 10 minutes.
async function waitForUploadPage(tab, onStep) {
  const until = Date.now() + 10 * 60 * 1000;
  const plainUntil = Date.now() + 30000;
  let asked = false, reloads = 0;
  while (Date.now() < until) {
    let st;
    try { st = await pageState(tab.id); } catch (e) { await sleep(1500); continue; }
    if (/\/ap\/signin/.test(st.url)) throw new Error('You are not signed in to your Amazon Influencer account in this Chrome profile.');
    if (st.hasForm && /amazon\.com\/create\/post/.test(st.url)) return;
    if (st.refused && !st.hasForm && !st.human) {
      // Amazon showed an error page instead of the upload form. Wait a bit and load it once more.
      if (reloads >= 1) throw new Error('Amazon showed "Sorry, we\'re unable to support your request" instead of the upload page.');
      reloads++;
      onStep('Amazon showed an error page (page: "' + (st.title || '') + '", ' + st.url.slice(0, 80) + '). Waiting 20 seconds, then trying the upload page again');
      await sleep(20000);
      await chrome.tabs.update(tab.id, { url: 'https://www.amazon.com/create/post' });
      await waitTabComplete(tab.id).catch(() => {});
      await sleep(2500);
      continue;
    }
    if (st.human && !st.hasForm) {
      if (!asked) {
        asked = true;
        chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      }
      onStep('Amazon wants you to prove you are human (page: "' + (st.title || '') + '", ' + st.url.slice(0, 80) + '). Finish it in the Amazon tab, and the upload will keep going on its own.');
    } else if (!/amazon\.com\/create\/post/.test(st.url)) {
      onStep('Going back to the Amazon upload page');
      await chrome.tabs.update(tab.id, { url: 'https://www.amazon.com/create/post' });
      await waitTabComplete(tab.id).catch(() => {});
      await sleep(2000);
      continue;
    } else if (!asked && Date.now() > plainUntil) {
      return; // no check showing; let the form-filler wait for the page itself
    }
    await sleep(2000);
  }
  throw new Error('Amazon\'s "are you human" check was not finished within 10 minutes.');
}

// Wait (up to 20 seconds) for Amazon to finish the submit: the page leaves the upload form.
async function waitForSubmitToFinish(tabId) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    await sleep(1000);
    try {
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => ({
        url: location.href,
        form: !!document.querySelector('[data-testid="ocpSubmit"]')
      }) });
      if (!/\/create\/post/.test(r.result.url) || !r.result.form) return;
    } catch (e) { return; } // page is navigating, which also means it's done
  }
}

// One Amazon tab is reused for a whole batch, the way a person would: finish a post, then go back
// to "Create post" in the same tab, instead of opening a brand-new tab for every video.
export async function uploadToAmazon({ videoFile, thumbBlob, asins, title, autoTitle = false, maxLen = 60, settings, reuseTabId = null, closeWhenDone = true, optionalAsins = [], expectTitles = {}, onStep = () => {} }) {
  onStep('Opening Amazon');
  let tab = null;
  if (reuseTabId) {
    try {
      // Mark the old page so we never mistake it for the fresh Create post page.
      await chrome.scripting.executeScript({ target: { tabId: reuseTabId }, func: () => { window.__liuOldPage = true; } }).catch(() => {});
      tab = await chrome.tabs.update(reuseTabId, { url: 'https://www.amazon.com/create/post', active: true });
      onStep('Going back to Create post in the same Amazon tab');
    } catch (e) { tab = null; }
  }
  if (!tab) tab = await chrome.tabs.create({ url: 'https://www.amazon.com/create/post', active: true });
  try {
    await waitTabComplete(tab.id);
    await sleep(3000);
    await waitForUploadPage(tab, onStep);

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
        autoTitle: !!autoTitle && !title,
        maxLen,
        mode: settings.mode === 'submit' ? 'submit' : 'draft',
        removeAutoCaption: !!settings.removeAutoCaption,
        allowFirstResult: !!settings.allowFirstResult,
        optionalAsins,
        expectTitles
      }
    });

    const res = await Promise.race([
      result,
      sleep(JOB_TIMEOUT).then(() => ({ ok: false, reason: 'The upload took longer than 12 minutes and was stopped.' }))
    ]);
    try { port.disconnect(); } catch (e) {}
    if (res.ok) {
      onStep('Letting Amazon finish saving');
      await waitForSubmitToFinish(tab.id);
      if (closeWhenDone && settings.closeTabAfter) setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 6000);
    }
    return { ok: !!res.ok, reason: res.reason || '', warnings: res.warnings || [], title: res.title || '', tabId: tab.id };
  } catch (e) {
    return { ok: false, reason: String(e.message || e), warnings: [], tabId: tab.id };
  }
}

// Runs inside the amazon.com/create/post tab.
// The dashboard streams the video (and thumbnail) into this tab in pieces,
// then sends the job. This script fills Amazon's form the same way a person would.
(() => {
  if (window.__liuUploaderLoaded) return;
  window.__liuUploaderLoaded = true;

  const S = window.LIU_SELECTORS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  const visible = (el) => !!el && el.offsetParent !== null;

  function waitFor(sel, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        const el = q(sel);
        if (el) { clearInterval(timer); resolve(el); }
        else if (Date.now() - start > timeout) { clearInterval(timer); reject(new Error('Not found on page: ' + sel)); }
      }, 100);
    });
  }

  async function waitUntil(fn, timeout, every = 500) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(every);
    }
    return null;
  }

  async function retry(fn, tries = 3, delay = 600) {
    for (let i = 0; i < tries; i++) {
      try { return await fn(); }
      catch (e) { if (i === tries - 1) return null; await sleep(delay); }
    }
    return null;
  }

  async function clickEl(sel, timeout = 5000) {
    const el = await waitFor(sel, timeout);
    el.click();
    return true;
  }

  function setValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Same way Multiseller Pro hands Amazon the file: the input's own files setter, then change, then input.
  function setFiles(input, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files').set.call(input, dt.files);
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function visualMatchesOpen() {
    return visible(q(S.visualMatchesDeselect)) || visible(q(S.visualMatchesText));
  }

  function isChecked(el) {
    if (!el) return false;
    const box = el.matches('input[type="checkbox"]') ? el : el.querySelector('input[type="checkbox"]');
    if (box) return box.checked;
    if (el.matches('[data-testid="tagProductCheckBox"]')) return el.children.length > 0;
    return el.getAttribute('aria-checked') === 'true';
  }

  const names = {};
  // "Is it worth it? <short product name>!" from the name Amazon shows in the tagging panel.
  const PATTERNS = [
    (x) => 'Is it worth it? ' + x + '!',
    (x) => x + ' Honest Review',
    (x) => 'Watch Before You Buy the ' + x,
    (x) => 'How to Use the ' + x,
    (x) => 'Does the ' + x + ' Really Work?'
  ];
  const pattern = PATTERNS[Math.floor(Math.random() * PATTERNS.length)];
  function makeTitle(name, maxLen) {
    let base = String(name || '').split(/,| - | \| |\(|\[/)[0].replace(/\s+/g, ' ').trim();
    let words = base.split(' ').slice(0, 7);
    let t = '';
    const small = /^(for|with|and|the|of|to|in|on|by|a|an|&|-)$/i;
    while (words.length) {
      while (words.length && small.test(words[words.length - 1])) words.pop();
      if (!words.length) break;
      t = pattern(words.join(' '));
      if (t.length <= maxLen) return t;
      words.pop();
    }
    return '';
  }

  const ticked = new Set(); // result rows ticked during this upload

  async function tagOne(asin, job, warnings) {
    if (visualMatchesOpen()) { q(S.visualMatchesDeselect)?.click(); await sleep(400); }

    if (!q(S.productSearchInput) && !q(S.productCheckbox)) {
      q(S.addProductButton)?.click();
      await sleep(800);
    }
    if (!q(S.productSearchInput)) {
      await clickEl(S.searchTab, 3000).catch(() => {});
      await sleep(400);
    }

    // Result rows currently on screen (hidden ones, like the already-selected list, are ignored).
    const rows = () => {
      const w = [...document.querySelectorAll('[data-testid^="selectProductWrapper-"]')].filter((r) => r.offsetParent !== null);
      return w.length ? w : [...document.querySelectorAll(S.productListItem)].filter((r) => r.offsetParent !== null);
    };
    const rowId = (r) => (r.getAttribute('data-testid') || '').replace('selectProductWrapper-', '');
    const before = rows().map(rowId).join(',');

    const input = await waitFor(S.productSearchInput, 6000);
    setValue(input, asin);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    await sleep(900);

    if (visualMatchesOpen()) {
      q(S.visualMatchesDeselect)?.click();
      throw new Error('Amazon opened visual matches instead of search');
    }

    // Wait for THIS search's results (not the last search's rows still on screen).
    await waitUntil(() => {
      const now = rows();
      return now.some((r) => rowId(r) === asin) || (now.length && now.map(rowId).join(',') !== before);
    }, 7000, 250);
    const list = rows();
    if (!list.length) {
      if ((job.optionalAsins || []).includes(asin)) {
        warnings.push('Parent ASIN ' + asin + " didn't show up in Amazon's tag search, so it was skipped. The video is tagged to the product itself.");
        await retry(() => clickEl(S.backButton, 3000), 2, 500).catch(() => {});
        return 'skipped';
      }
      throw new Error('No search results for ' + asin);
    }

    // The exact ASIN if Amazon shows it; otherwise the first result we haven't ticked yet.
    let row = list.find((r) => rowId(r) === asin)
      || list.find((r) => !ticked.has(rowId(r)))
      || list[0];
    const shownAs = rowId(row);
    const target = row.querySelector(S.productCheckbox) || row.querySelector('input[type="checkbox"]') || row;

    // Remember the product name Amazon shows, so a title can be made without reading product pages.
    const line = (row.innerText || '').split('\n').map((t) => t.trim()).filter((t) => t.length > 12 && !/^\$|^\d+(\.\d+)? out of|ratings?$/i.test(t))[0];
    if (line) names[asin] = line;

    if (ticked.has(shownAs) || target.getAttribute('aria-checked') === 'true') {
      warnings.push(asin + ': the search showed ' + shownAs + ', which was already ticked.');
    } else {
      const snap = target.outerHTML;
      target.click();
      await sleep(600);
      // If nothing about the checkbox changed, Amazon may listen on the row instead.
      if (target.outerHTML === snap && row !== target) { row.click(); await sleep(600); }
      ticked.add(shownAs);
      warnings.push(asin + ': ticked ' + shownAs + (shownAs !== asin ? ' (Amazon listed it under that ASIN)' : '') + '.');
    }

    await retry(() => clickEl(S.backButton, 3000), 2, 500);
    await sleep(500);
    return true;
  }

  async function setTitle(title) {
    title = String(title || '').replace(/\s*:\s*/g, ' ').replace(/\s+/g, ' ').trim(); // no colons on Amazon
    const el = await waitFor(S.titleInput, 6000);
    if (el.value !== title) {
      setValue(el, '');
      await sleep(150);
      setValue(el, title);
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      el.blur();
      await sleep(300);
    }
    if (q(S.titleInput)?.value !== title) throw new Error('Title did not stick');
    return true;
  }

  async function runUpload(video, thumb, job, step) {
    if (/\/ap\/signin/.test(location.href)) return { ok: false, reason: 'Not signed in to Amazon in this Chrome profile.' };
    const warnings = [];

    const popupTimer = setInterval(() => {
      for (const sel of S.dismissOnSight) {
        const el = q(sel);
        if (visible(el)) { el.click(); break; }
      }
    }, 500);

    try {
      step('Attaching the video');
      const input = await waitFor(S.videoFileInput, 25000);
      setFiles(input, video);
      await sleep(2000);

      let tagged = 0;
      for (const asin of job.asins) {
        step(`Tagging ${asin} (${tagged + 1} of ${job.asins.length})`);
        const ok = await retry(() => tagOne(asin, job, warnings), 3, 900);
        if (ok) tagged++;
      }
      if (tagged < job.asins.length) {
        return { ok: false, reason: `Only tagged ${tagged} of ${job.asins.length} products. Look at the Amazon tab to see what happened.`, warnings };
      }

      step('Confirming the tagged products');
      if (!(await retry(() => clickEl(S.doneButton, 5000), 3, 600))) {
        return { ok: false, reason: 'Could not find the Done button after tagging.', warnings };
      }
      await sleep(700);

      if (job.removeAutoCaption) {
        const btn = await waitFor(S.removeAutoCaption, 4000).catch(() => null);
        if (btn) { btn.click(); await sleep(500); }
      }

      if (!job.title && job.autoTitle) {
        job.title = makeTitle(names[job.asins[0]] || Object.values(names)[0], job.maxLen || 60);
        if (job.title) warnings.push('Title made from the product name on Amazon: "' + job.title + '"');
        else warnings.push('No title was set. Add one on Amazon if you want.');
      }
      if (job.title) {
        step('Setting the title');
        if (!(await retry(() => setTitle(job.title), 4, 600))) warnings.push('The title may not have saved. Check it on Amazon.');
      }

      if (thumb) {
        step('Setting the thumbnail');
        const ti = q(S.thumbFileInput) || (await waitFor(S.thumbFileInput, 6000).catch(() => null));
        if (ti) {
          setFiles(ti, thumb);
          await sleep(2000);
          if (job.title) await retry(() => setTitle(job.title), 3, 600);
        } else {
          warnings.push('Thumbnail button not found, so Amazon picked the thumbnail.');
        }
      }

      step('Waiting for Amazon to finish processing the video');
      const saveBtn = await waitUntil(() => {
        const b = q(S.saveButton);
        return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null;
      }, 180000, 1000);
      if (!saveBtn) return { ok: false, reason: 'Amazon never turned on the Save button. The video may still be processing.', warnings };
      saveBtn.click();
      await sleep(1200);

      const draft = job.mode === 'draft';
      step(draft ? 'Saving as a draft' : 'Submitting for review');
      const finalBtn = await waitFor(draft ? S.confirmDraft : S.confirmSubmit, 8000).catch(() => null);
      if (!finalBtn) return { ok: false, reason: `Could not find the "${draft ? 'Save draft' : 'Submit'}" button.`, warnings };
      finalBtn.click();
      await sleep(4000);
      return { ok: true, warnings, title: job.title || '' };
    } finally {
      clearInterval(popupTimer);
    }
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'liu-job') return;
    let meta = null;
    let parts = { video: [], thumb: [] };
    let running = false;

    port.onMessage.addListener(async (m) => {
      const ack = (extra = {}) => { try { port.postMessage({ type: 'ack', seq: m.seq, ...extra }); } catch (e) {} };
      try {
        if (m.type === 'begin') {
          meta = m;
          parts = { video: [], thumb: [] };
          ack();
        } else if (m.type === 'chunk') {
          parts[m.kind].push(b64ToBytes(m.data));
          ack();
        } else if (m.type === 'run') {
          ack();
          if (running) return;
          running = true;
          // Named and typed exactly like Multiseller Pro's uploads (video.mp4, video/mp4).
          const video = new File(parts.video, 'video.mp4', { type: 'video/mp4' });
          const thumb = parts.thumb.length ? new File(parts.thumb, 'thumbnail.jpg', { type: 'image/jpeg' }) : null;
          parts = { video: [], thumb: [] };
          const step = (text) => { try { port.postMessage({ type: 'step', text }); } catch (e) {} };
          let res;
          try { res = await runUpload(video, thumb, m.job, step); }
          catch (e) { res = { ok: false, reason: String(e?.message || e) }; }
          try { port.postMessage({ type: 'result', ...res }); } catch (e) {}
        }
      } catch (e) {
        ack({ error: String(e?.message || e) });
      }
    });
  });
})();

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

    const input = await waitFor(S.productSearchInput, 6000);
    setValue(input, asin);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    await sleep(1300);

    if (visualMatchesOpen()) {
      q(S.visualMatchesDeselect)?.click();
      throw new Error('Amazon opened visual matches instead of search');
    }

    // Prefer the exact ASIN in the results.
    const wrapper = await waitFor(S.productWrapperPrefix + asin + '"]', 5000).catch(() => null);
    let target = wrapper ? (wrapper.querySelector(S.productCheckbox) || wrapper.querySelector('input[type="checkbox"]') || wrapper) : null;

    if (!target) {
      // Searching an ASIN often shows the same product under a different color/size ASIN.
      // Pick it when it's the only result, or when its name matches the product we expect.
      const results = [...document.querySelectorAll('[data-testid^="selectProductWrapper-"]')];
      const words = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
      const want = words((job.expectTitles || {})[asin]).slice(0, 8);
      let pickBox = null, why = '';
      if (results.length === 1) { pickBox = results[0]; why = 'the only search result'; }
      else if (want.length) {
        let best = 0;
        for (const r of results) {
          const have = new Set(words(r.innerText));
          const score = want.filter((w) => have.has(w)).length;
          if (score > best) { best = score; pickBox = r; }
        }
        if (best < Math.min(3, want.length)) pickBox = null; else why = 'the result whose name matches';
      }
      if (pickBox) {
        target = pickBox.querySelector(S.productCheckbox) || pickBox.querySelector('input[type="checkbox"]') || pickBox;
        const shown = (pickBox.getAttribute('data-testid') || '').replace('selectProductWrapper-', '');
        warnings.push(asin + ': Amazon listed it as ' + (shown || 'a related ASIN') + ', so ' + why + ' was tagged.');
      }
    }

    if (!target) {
      // Multiseller Pro's way: tick the first result's checkbox (Amazon shows the same product
      // under a related ASIN when you search a parent or a variation).
      const cb = q(S.productCheckbox) || q(S.productListItem);
      if (cb) {
        target = cb;
        const box = cb.closest('[data-testid^="selectProductWrapper-"]');
        const shown = box ? (box.getAttribute('data-testid') || '').replace('selectProductWrapper-', '') : '';
        warnings.push(asin + ': Amazon showed ' + (shown || 'a related listing') + ' for this search, so that result was tagged.');
      }
    }

    if (!target) {
      if ((job.optionalAsins || []).includes(asin)) {
        warnings.push('Parent ASIN ' + asin + " didn't show up in Amazon's tag search, so it was skipped. The video is tagged to the product itself.");
        await retry(() => clickEl(S.backButton, 3000), 2, 500).catch(() => {});
        return 'skipped';
      }
      if (!job.allowFirstResult) throw new Error(asin + ' was not found in Amazon search');
      target = q(S.productCheckbox) || q(S.productListItem);
      if (!target) throw new Error('No search results for ' + asin);
      warnings.push(asin + ': used the first search result because Amazon did not show an exact match.');
    }

    // Remember the product name Amazon shows, so a title can be made without reading product pages.
    const box = wrapper || target.closest('[data-testid^="selectProductWrapper-"]') || target.closest('[data-testid^="selectProductWrapper-"]') || target.closest('[data-testid="ocpProductListItem"]');
    if (box) {
      const line = (box.innerText || '').split('\n').map((t) => t.trim()).filter((t) => t.length > 12 && !/^\$|^\d+(\.\d+)? out of|ratings?$/i.test(t))[0];
      if (line) names[asin] = line;
    }
    const shownAs = ((target.closest('[data-testid^="selectProductWrapper-"]') || {}).getAttribute?.('data-testid') || '').replace('selectProductWrapper-', '');
    if (isChecked(target)) {
      warnings.push(asin + ': the search showed ' + (shownAs || 'a product') + ', which was already ticked, so nothing new was added.');
    } else {
      target.click();
      warnings.push(asin + ': ticked ' + (shownAs || 'the search result') + (shownAs && shownAs !== asin ? ' (Amazon listed it under that ASIN)' : '') + '.');
    }
    await sleep(500);
    // If the tick didn't take, click the row itself (Amazon sometimes listens there instead).
    if (!isChecked(target)) {
      const row = target.closest('[data-testid="ocpProductListItem"]') || target.closest('[data-testid^="selectProductWrapper-"]');
      if (row && row !== target) { row.click(); await sleep(500); }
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

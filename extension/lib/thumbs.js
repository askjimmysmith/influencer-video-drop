// Thumbnails: grab a frame from the video, add optional bold text, save as JPEG.

export class FrameGrabber {
  constructor(file) {
    this.url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    v.src = this.url;
    this.video = v;
    this.ready = new Promise((resolve, reject) => {
      v.addEventListener('loadeddata', () => resolve(), { once: true });
      v.addEventListener('error', () => reject(new Error('Chrome can not play this video format, so Amazon will pick the thumbnail.')), { once: true });
      setTimeout(() => reject(new Error('The video took too long to load.')), 45000);
    });
  }

  get duration() { return isFinite(this.video.duration) ? this.video.duration : 0; }

  async seek(t) {
    await this.ready;
    const v = this.video;
    t = Math.max(0, Math.min(t, Math.max(0, this.duration - 0.05)));
    if (Math.abs(v.currentTime - t) < 0.01 && v.readyState >= 2) return;
    await new Promise((resolve) => {
      const done = () => { v.removeEventListener('seeked', done); resolve(); };
      v.addEventListener('seeked', done);
      v.currentTime = t;
      setTimeout(done, 6000);
    });
  }

  async canvasAt(t, opts = {}) {
    await this.seek(t);
    return renderCanvas(this.video, opts);
  }

  async autoPick() {
    await this.ready;
    const d = this.duration;
    if (!d) return 0;
    let best = d * 0.3, bestScore = -1;
    for (const f of [0.12, 0.22, 0.32, 0.42, 0.52, 0.62, 0.72, 0.82]) {
      const t = d * f;
      await this.seek(t);
      const score = frameScore(this.video);
      if (score > bestScore) { bestScore = score; best = t; }
    }
    return best;
  }

  /** The n best-looking frames, spread across the video. Returns [{ t, canvas }] (small previews). */
  async topFrames(n = 4) {
    await this.ready;
    const d = this.duration;
    if (!d) return [];
    const scored = [];
    for (let i = 0; i < 14; i++) {
      const t = d * (0.06 + 0.88 * (i / 13));
      await this.seek(t);
      scored.push({ t, score: frameScore(this.video) });
    }
    scored.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const f of scored) {
      if (picked.every((p) => Math.abs(p.t - f.t) > d * 0.08)) picked.push(f);
      if (picked.length === n) break;
    }
    picked.sort((a, b) => a.t - b.t);
    const out = [];
    for (const f of picked) {
      await this.seek(f.t);
      const c = document.createElement('canvas');
      const w = 320, h = Math.round(320 * (this.video.videoHeight || 9) / (this.video.videoWidth || 16));
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(this.video, 0, 0, w, h);
      out.push({ t: f.t, canvas: c });
    }
    return out;
  }

  dispose() {
    try { this.video.removeAttribute('src'); this.video.load(); } catch (e) {}
    URL.revokeObjectURL(this.url);
  }
}

// Sharp, well-lit, high-contrast frames score higher.
function frameScore(video) {
  const w = 96;
  const h = Math.max(1, Math.round(96 * (video.videoHeight || 9) / (video.videoWidth || 16)));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const lum = new Float32Array(w * h);
  let sum = 0, sum2 = 0;
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const l = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    lum[p] = l; sum += l; sum2 += l * l;
  }
  const n = w * h;
  const mean = sum / n;
  const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
  let grad = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const p = y * w + x;
      grad += Math.abs(lum[p] - lum[p + 1]) + Math.abs(lum[p] - lum[p + w]);
    }
  }
  grad /= n;
  const exposure = 1 - Math.min(1, Math.abs(mean - 0.5) * 2);
  return grad * 2 + sd + exposure * 0.5;
}

// Amazon wants thumbnails at least 640px wide. We always make a 1280x720 (16:9) image.
// Vertical videos get centered, with a blurred, darker copy filling the sides.
export function renderCanvas(source, { overlayText = '', overlayPos = 'bottom', overlayStyle = 'yellow' } = {}) {
  const W = 1280, H = 720;
  const sw = source.videoWidth || source.width || W;
  const sh = source.videoHeight || source.height || H;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);

  const ratio = sw / sh;
  if (ratio >= 1.6) {
    // Already wide: fill the frame (crop the edges a little if needed).
    const scale = Math.max(W / sw, H / sh);
    const dw = sw * scale, dh = sh * scale;
    ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else {
    // Tall or square: blurred background, then the full frame centered on top.
    const bg = Math.max(W / sw, H / sh) * 1.1;
    ctx.save();
    ctx.filter = 'blur(28px) brightness(0.55)';
    ctx.drawImage(source, (W - sw * bg) / 2, (H - sh * bg) / 2, sw * bg, sh * bg);
    ctx.restore();
    const fg = Math.min(W / sw, H / sh);
    const dw = sw * fg, dh = sh * fg;
    ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }
  drawOverlay(ctx, W, H, String(overlayText || '').trim(), overlayPos, overlayStyle);
  return canvas;
}

// Ready-made looks you can click in the review panel.
export const THUMB_TEMPLATES = [
  { name: 'Worth it?', overlayText: 'Worth it?', overlayPos: 'bottom', overlayStyle: 'yellow' },
  { name: 'Honest Review', overlayText: 'Honest Review', overlayPos: 'top', overlayStyle: 'banner' },
  { name: 'Watch Before You Buy', overlayText: 'Watch Before You Buy', overlayPos: 'bottom', overlayStyle: 'banner' },
  { name: 'Does It Work?', overlayText: 'Does It Work?', overlayPos: 'bottom', overlayStyle: 'yellow' },
  { name: 'Game Changer?', overlayText: 'Game Changer?', overlayPos: 'top', overlayStyle: 'badge' },
  { name: 'How to use?', overlayText: 'How to use?', overlayPos: 'bottom', overlayStyle: 'yellow' },
  { name: 'No text', overlayText: '', overlayPos: 'bottom', overlayStyle: 'yellow' }
];

function drawOverlay(ctx, w, h, text, pos, style = 'yellow') {
  if (!text) return;
  const pad = Math.round(Math.min(w, h) * 0.05);
  const base = Math.min(w, h);
  const font = (size) => `900 ${size}px "Arial Black", Impact, "Helvetica Neue", sans-serif`;
  const maxW = style === 'badge' ? w * 0.6 : w - pad * 2;

  const fitSize = (lines) => {
    let size = Math.round(base * (style === 'yellow' ? 0.16 : 0.12));
    ctx.font = font(size);
    while (size > 14 && Math.max(...lines.map((l) => ctx.measureText(l).width)) > maxW) {
      size -= 2;
      ctx.font = font(size);
    }
    return size;
  };

  let lines = [text];
  let size = fitSize(lines);
  const words = text.split(/\s+/);
  if (size < base * 0.09 && words.length > 1) {
    const mid = Math.ceil(words.length / 2);
    lines = [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
    size = fitSize(lines);
  }

  ctx.font = font(size);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lineH = size * 1.12;
  const blockH = lineH * lines.length;
  let top = pos === 'top' ? pad : pos === 'middle' ? h / 2 - blockH / 2 : h - pad - blockH;

  if (style === 'banner') {
    // Dark band across the full width, white text.
    ctx.fillStyle = 'rgba(0,0,0,0.72)';
    ctx.fillRect(0, top - pad * 0.5, w, blockH + pad);
    ctx.fillStyle = '#ffffff';
    lines.forEach((line, i) => ctx.fillText(line, w / 2, top + lineH * (i + 0.5)));
    return;
  }
  if (style === 'badge') {
    // Rounded red tag in the corner, white text.
    const tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const bw = tw + pad * 1.6, bh = blockH + pad * 0.8;
    const bx = w - pad - bw, by = top;
    ctx.fillStyle = '#d62828';
    const r = Math.min(24, bh / 3);
    ctx.beginPath();
    ctx.moveTo(bx + r, by); ctx.lineTo(bx + bw - r, by); ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
    ctx.lineTo(bx + bw, by + bh - r); ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - r, by + bh);
    ctx.lineTo(bx + r, by + bh); ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - r);
    ctx.lineTo(bx, by + r); ctx.quadraticCurveTo(bx, by, bx + r, by);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    lines.forEach((line, i) => ctx.fillText(line, bx + bw / 2, by + pad * 0.4 + lineH * (i + 0.5)));
    return;
  }
  // Default: big yellow text with a thick black outline.
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(4, size * 0.16);
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#FFE100';
  lines.forEach((line, i) => {
    const y = top + lineH * (i + 0.5);
    ctx.strokeText(line, w / 2, y);
    ctx.fillText(line, w / 2, y);
  });
}

export function canvasToJpeg(canvas, quality = 0.9) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not make the thumbnail image.'))), 'image/jpeg', quality);
  });
}

// Turn any image the filmer sent (PNG, JPG, WEBP) into a JPEG Amazon will take.
export async function imageToJpeg(blob, overlay = {}) {
  const bmp = await createImageBitmap(blob);
  const canvas = renderCanvas(bmp, overlay);
  bmp.close?.();
  return canvasToJpeg(canvas);
}

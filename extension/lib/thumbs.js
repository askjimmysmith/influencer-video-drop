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
export function renderCanvas(source, { overlayText = '', overlayPos = 'bottom' } = {}) {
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
  drawOverlay(ctx, W, H, String(overlayText || '').trim(), overlayPos);
  return canvas;
}

function drawOverlay(ctx, w, h, text, pos) {
  if (!text) return;
  const pad = Math.round(Math.min(w, h) * 0.05);
  const base = Math.min(w, h);
  const font = (size) => `900 ${size}px "Arial Black", Impact, "Helvetica Neue", sans-serif`;

  const fitSize = (lines) => {
    let size = Math.round(base * 0.16);
    ctx.font = font(size);
    while (size > 14 && Math.max(...lines.map((l) => ctx.measureText(l).width)) > w - pad * 2) {
      size -= 2;
      ctx.font = font(size);
    }
    return size;
  };

  let lines = [text];
  let size = fitSize(lines);
  const words = text.split(/\s+/);
  if (size < base * 0.1 && words.length > 1) {
    const mid = Math.ceil(words.length / 2);
    lines = [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
    size = fitSize(lines);
  }

  ctx.font = font(size);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(4, size * 0.16);
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#FFE100';
  const lineH = size * 1.08;
  const blockH = lineH * lines.length;
  let y = pos === 'top' ? pad + lineH / 2 : pos === 'middle' ? h / 2 - blockH / 2 + lineH / 2 : h - pad - blockH + lineH / 2;
  for (const line of lines) {
    ctx.strokeText(line, w / 2, y);
    ctx.fillText(line, w / 2, y);
    y += lineH;
  }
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

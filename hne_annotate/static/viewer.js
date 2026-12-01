// Canvas viewer: draws the image + a label overlay with pan/zoom.
// The overlay is an image-sized canvas whose pixels are recolored only inside
// dirty rectangles, so edits cost O(changed area) instead of O(image).

import { MAX_LABEL } from './labels.js';

function hslToRgb(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

/** RGB (no alpha) packed little-endian for a Uint32 view on ImageData: 0x00BBGGRR. */
function buildLut() {
  const lut = new Uint32Array(MAX_LABEL + 1);
  for (let v = 1; v <= MAX_LABEL; v++) {
    const h = (v * 137.508) % 360;
    const s = 0.75 + 0.2 * ((v * 7) % 3) / 2;
    const l = 0.5 + 0.12 * ((v * 13) % 3) / 2;
    const [r, g, b] = hslToRgb(h, s, l);
    lut[v] = (b << 16) | (g << 8) | r;
  }
  return lut;
}

export const LUT = buildLut();

export function cssColor(id) {
  const c = LUT[id];
  return `rgb(${c & 255},${(c >> 8) & 255},${(c >> 16) & 255})`;
}

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.dpr = window.devicePixelRatio || 1;
    this.scale = 1; this.tx = 0; this.ty = 0;
    this.bitmap = null;
    this.labels = null;
    this.overlay = document.createElement('canvas');
    this.octx = null;
    this.imgData = null;
    this.px = null;
    // display settings
    this.showMasks = true;
    this.outlines = false;
    this.opacity = 0.4;
    this.selected = 0;
    // tool preview state (set by the app)
    this.lassoPts = null;
    this.lassoMode = 'new';
    this.traceStart = null; // cellpose-style tracing: start point (image coords)
    this.traceArmed = false; // true once the cursor has left the closing circle
    this.traceCloseR = 8; // css px
    this.cursor = null; // {x, y} in css px
    this.brushRadius = 0; // image px, 0 = no brush cursor
    this.brushErase = false;
    this._raf = 0;
    this.onRender = null;

    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  resize() {
    this.dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * this.dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * this.dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      if (this.fitted) this.fit();
    }
    this.requestRender();
  }

  get viewW() { return this.canvas.clientWidth; }
  get viewH() { return this.canvas.clientHeight; }

  setImage(bitmap, labels) {
    this.bitmap = bitmap;
    this.labels = labels;
    this.selected = 0;
    const w = labels.w, h = labels.h;
    this.overlay.width = w;
    this.overlay.height = h;
    this.octx = this.overlay.getContext('2d');
    this.imgData = this.octx.createImageData(w, h);
    this.px = new Uint32Array(this.imgData.data.buffer);
    labels.takeDirty();
    this.recolorAll();
    this.fit();
  }

  clear() {
    this.bitmap = null;
    this.labels = null;
    this.requestRender();
  }

  // ---------------------------------------------------------------- transform
  fit() {
    if (!this.labels) return;
    const vw = this.viewW, vh = this.viewH;
    const s = Math.min(vw / this.labels.w, vh / this.labels.h) * 0.96;
    this.scale = s > 0 ? s : 1;
    this.tx = (vw - this.labels.w * this.scale) / 2;
    this.ty = (vh - this.labels.h * this.scale) / 2;
    this.fitted = true;
    this.requestRender();
  }

  minScale() {
    if (!this.labels) return 0.01;
    return Math.min(0.5, Math.min(this.viewW / this.labels.w, this.viewH / this.labels.h) * 0.25);
  }

  zoomAt(cx, cy, factor) {
    const s = Math.min(64, Math.max(this.minScale(), this.scale * factor));
    const f = s / this.scale;
    this.tx = cx - (cx - this.tx) * f;
    this.ty = cy - (cy - this.ty) * f;
    this.scale = s;
    this.fitted = false;
    this.requestRender();
  }

  panBy(dx, dy) { this.tx += dx; this.ty += dy; this.fitted = false; this.requestRender(); }

  toImage(cx, cy) { return { x: (cx - this.tx) / this.scale, y: (cy - this.ty) / this.scale }; }

  /** Center on an image-space box; zoom out only if it does not fit, zoom in if very small on screen. */
  centerOn(b) {
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    const vw = this.viewW, vh = this.viewH;
    const fitS = Math.min(vw / (bw * 2.5), vh / (bh * 2.5));
    if (this.scale > fitS) this.scale = fitS;
    else if (Math.max(bw, bh) * this.scale < 24) this.scale = Math.min(fitS, 24 / Math.max(bw, bh));
    this.tx = vw / 2 - (b.x0 + bw / 2) * this.scale;
    this.ty = vh / 2 - (b.y0 + bh / 2) * this.scale;
    this.fitted = false;
    this.requestRender();
  }

  // ---------------------------------------------------------------- overlay
  recolorAll() {
    if (!this.labels) return;
    this.recolorRect(0, 0, this.labels.w - 1, this.labels.h - 1);
  }

  /** Recompute overlay pixels in the inclusive rect (grown by 1 px for outlines). */
  recolorRect(x0, y0, x1, y1) {
    const L = this.labels;
    if (!L || !this.px) return;
    const W = L.w, H = L.h;
    x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1);
    x1 = Math.min(W - 1, x1 + 1); y1 = Math.min(H - 1, y1 + 1);
    if (x1 < x0 || y1 < y0) return;
    const d = L.data, out = this.px, lut = LUT, sel = this.selected;
    const fillA = this.outlines ? 0 : Math.round(this.opacity * 255);
    const selA = this.outlines ? 70 : Math.min(255, fillA + 70);
    const fillHi = fillA << 24, selHi = selA << 24, edgeHi = 255 << 24;
    const WHITE = 0xffffffff;
    for (let y = y0; y <= y1; y++) {
      let i = y * W + x0;
      const top = y === 0, bot = y === H - 1;
      for (let x = x0; x <= x1; x++, i++) {
        const v = d[i];
        if (v === 0) { out[i] = 0; continue; }
        const edge = top || bot || x === 0 || x === W - 1 ||
          d[i - 1] !== v || d[i + 1] !== v || d[i - W] !== v || d[i + W] !== v;
        if (v === sel) out[i] = edge ? WHITE : (selHi | lut[v]);
        else if (edge) out[i] = edgeHi | lut[v];
        else out[i] = fillA ? (fillHi | lut[v]) : 0;
      }
    }
    this.octx.putImageData(this.imgData, 0, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1);
  }

  setSelected(id) {
    if (id === this.selected) return;
    const old = this.selected;
    this.selected = id;
    if (this.labels) {
      for (const b of this.labels.bboxes([old, id]).values()) this.recolorRect(b.x0, b.y0, b.x1, b.y1);
    }
    this.requestRender();
  }

  // ---------------------------------------------------------------- render
  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
  }

  render() {
    const ctx = this.ctx, dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#0d0e11';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.bitmap || !this.labels) return;

    const dirty = this.labels.takeDirty();
    if (dirty) this.recolorRect(dirty.x0, dirty.y0, dirty.x1, dirty.y1);

    const s = this.scale;
    ctx.setTransform(s * dpr, 0, 0, s * dpr, this.tx * dpr, this.ty * dpr);
    ctx.imageSmoothingEnabled = s < 1;
    ctx.drawImage(this.bitmap, 0, 0);
    if (this.showMasks) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(this.overlay, 0, 0);
    }

    // screen-space decorations
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const color = this.lassoMode === 'cut' ? '#ff6b6b' : this.lassoMode === 'add' ? '#ffd84d' : '#ffffff';
    if (this.traceStart) {
      const sx = this.traceStart.x * s + this.tx, sy = this.traceStart.y * s + this.ty;
      ctx.beginPath();
      ctx.arc(sx, sy, this.traceCloseR, 0, Math.PI * 2);
      ctx.fillStyle = this.traceArmed ? 'rgba(255,255,255,.35)' : 'rgba(255,255,255,.12)';
      ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
      ctx.lineWidth = 1.5; ctx.strokeStyle = color; ctx.stroke();
    }
    if (this.lassoPts && this.lassoPts.length > 1) {
      const pts = this.lassoPts;
      ctx.beginPath();
      ctx.moveTo(pts[0].x * s + this.tx, pts[0].y * s + this.ty);
      for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x * s + this.tx, pts[k].y * s + this.ty);
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
      ctx.lineWidth = 1.5; ctx.strokeStyle = color; ctx.stroke();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      const a = pts[pts.length - 1], b = pts[0];
      ctx.moveTo(a.x * s + this.tx, a.y * s + this.ty);
      ctx.lineTo(b.x * s + this.tx, b.y * s + this.ty);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.cursor && this.brushRadius > 0) {
      const r = Math.max(1, this.brushRadius * s);
      ctx.beginPath();
      ctx.arc(this.cursor.x, this.cursor.y, r, 0, Math.PI * 2);
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke();
      ctx.lineWidth = 1.5; ctx.strokeStyle = this.brushErase ? '#ff6b6b' : '#ffffff'; ctx.stroke();
    }
    if (this.onRender) this.onRender();
  }
}

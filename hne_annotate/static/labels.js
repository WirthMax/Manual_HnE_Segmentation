// Label image state: a Uint16Array (0 = background, 1..n = cells), edit operations,
// per-label pixel counts and undo/redo. All edits go through begin()/set()/commit().

export const MAX_LABEL = 65535;
const MAX_UNDO = 200;
export const MIN_AREA = 5; // cells (or split-off pieces) smaller than this are erased

class Growable {
  constructor(Type, cap = 1024) { this.Type = Type; this.a = new Type(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const b = new this.Type(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  done() { return this.a.slice(0, this.n); }
}

export class Labels {
  constructor(width, height, data = null) {
    this.w = width;
    this.h = height;
    this.data = data || new Uint16Array(width * height);
    this.touched = new Uint8Array(width * height);
    this.counts = new Uint32Array(MAX_LABEL + 1);
    this.maxId = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.op = null;
    this.resetDirty();
    this.recount();
    this.markDirty(0, 0, width - 1, height - 1);
  }

  recount() {
    const c = this.counts, d = this.data;
    c.fill(0);
    for (let i = 0; i < d.length; i++) c[d[i]]++;
    this.maxId = 0;
    for (let v = MAX_LABEL; v > 0; v--) if (c[v]) { this.maxId = v; break; }
  }

  // ---- dirty rect (consumed by the viewer to recolor only what changed)
  resetDirty() { this.dx0 = Infinity; this.dy0 = Infinity; this.dx1 = -1; this.dy1 = -1; }
  markDirty(x0, y0, x1, y1) {
    if (x0 < this.dx0) this.dx0 = x0;
    if (y0 < this.dy0) this.dy0 = y0;
    if (x1 > this.dx1) this.dx1 = x1;
    if (y1 > this.dy1) this.dy1 = y1;
  }
  /** Returns {x0,y0,x1,y1} (inclusive) of changed pixels since the last call, or null. */
  takeDirty() {
    if (this.dx1 < 0) return null;
    const r = { x0: this.dx0, y0: this.dy0, x1: this.dx1, y1: this.dy1 };
    this.resetDirty();
    return r;
  }

  get(x, y) {
    x = Math.floor(x); y = Math.floor(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return 0;
    return this.data[y * this.w + x];
  }

  nextId() {
    while (this.maxId > 0 && !this.counts[this.maxId]) this.maxId--; // after deletes / undo
    if (this.maxId < MAX_LABEL) return this.maxId + 1;
    for (let v = 1; v <= MAX_LABEL; v++) if (!this.counts[v]) return v;
    return 0;
  }

  cellIds() {
    const out = [];
    const c = this.counts;
    for (let v = 1; v <= this.maxId; v++) if (c[v]) out.push(v);
    return out;
  }

  numCells() {
    let n = 0;
    const c = this.counts;
    for (let v = 1; v <= this.maxId; v++) if (c[v]) n++;
    return n;
  }

  // ---- operation recording
  begin() {
    this.op = { idx: new Growable(Uint32Array), old: new Growable(Uint16Array),
      x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
  }

  /** Set pixel i to v inside the current op. */
  set(i, v) {
    const d = this.data;
    const cur = d[i];
    if (cur === v) return;
    const op = this.op;
    if (!this.touched[i]) {
      this.touched[i] = 1;
      op.idx.push(i);
      op.old.push(cur);
    }
    this.counts[cur]--;
    this.counts[v]++;
    if (v > this.maxId) this.maxId = v;
    d[i] = v;
    const x = i % this.w, y = (i - x) / this.w;
    if (x < op.x0) op.x0 = x;
    if (x > op.x1) op.x1 = x;
    if (y < op.y0) op.y0 = y;
    if (y > op.y1) op.y1 = y;
    this.markDirty(x, y, x, y);
  }

  /**
   * Finish the current op; returns true if anything changed.
   * Cells touched by the op (or all cells if `all`) are first split into connected
   * components and components below MIN_AREA are erased, as part of the same undo step.
   */
  commit(all = false) {
    const op = this.op;
    if (!op) return false;
    const ids = new Set(all ? this.cellIds() : []);
    for (let k = 0; k < op.idx.n; k++) { ids.add(op.old.a[k]); ids.add(this.data[op.idx.a[k]]); }
    ids.delete(0);
    this.splitAndPrune([...ids]);
    this.op = null;
    if (op.idx.n === 0) return false;
    const idx = op.idx.done();
    const old = op.old.done();
    const neu = new Uint16Array(idx.length);
    for (let k = 0; k < idx.length; k++) { neu[k] = this.data[idx[k]]; this.touched[idx[k]] = 0; }
    this.undoStack.push({ idx, old, neu, x0: op.x0, y0: op.y0, x1: op.x1, y1: op.y1 });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack.length = 0;
    return true;
  }

  /**
   * Inside an open op: give each 8-connected piece of a cell its own id (the largest piece
   * keeps the original id) and erase pieces smaller than MIN_AREA pixels.
   */
  splitAndPrune(ids) {
    const W = this.w, d = this.data;
    for (const [id, b] of this.bboxes(ids)) {
      const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
      const seen = new Uint8Array(bw * bh);
      const pieces = [];
      for (let ly = 0; ly < bh; ly++) {
        for (let lx = 0; lx < bw; lx++) {
          const l0 = ly * bw + lx;
          if (seen[l0] || d[(b.y0 + ly) * W + b.x0 + lx] !== id) continue;
          seen[l0] = 1;
          const px = [], stack = [l0];
          while (stack.length) {
            const l = stack.pop(), x = l % bw, y = (l - x) / bw;
            px.push((b.y0 + y) * W + b.x0 + x);
            for (let dy = -1; dy <= 1; dy++) {
              const ny = y + dy;
              if (ny < 0 || ny >= bh) continue;
              for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx;
                if (nx < 0 || nx >= bw) continue;
                const n = ny * bw + nx;
                if (seen[n] || d[(b.y0 + ny) * W + b.x0 + nx] !== id) continue;
                seen[n] = 1;
                stack.push(n);
              }
            }
          }
          pieces.push(px);
        }
      }
      pieces.sort((a, b2) => b2.length - a.length);
      pieces.forEach((px, k) => {
        if (px.length >= MIN_AREA && k === 0) return; // largest piece keeps the id
        const v = px.length < MIN_AREA ? 0 : this.nextId();
        for (const i of px) this.set(i, v);
      });
    }
  }

  _apply(rec, vals) {
    const d = this.data, c = this.counts, idx = rec.idx;
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k], v = vals[k];
      c[d[i]]--;
      c[v]++;
      if (v > this.maxId) this.maxId = v;
      d[i] = v;
    }
    this.markDirty(rec.x0, rec.y0, rec.x1, rec.y1);
  }
  undo() {
    const rec = this.undoStack.pop();
    if (!rec) return false;
    this._apply(rec, rec.old);
    this.redoStack.push(rec);
    return true;
  }
  redo() {
    const rec = this.redoStack.pop();
    if (!rec) return false;
    this._apply(rec, rec.neu);
    this.undoStack.push(rec);
    return true;
  }

  // ---- high level edits (each wraps one undoable op)

  /**
   * Rasterize a polygon (image coords) and apply it.
   * mode: 'new' -> fill as a new cell; 'add' -> add to `targetId`; 'cut' -> set to background.
   * preserve: never overwrite pixels of other cells.
   * Returns {changed, id} where id is the cell that was drawn into (0 for 'cut').
   */
  applyPolygon(pts, mode, targetId, preserve, rasterCanvas, minArea = 5) {
    const NONE = { changed: false, id: 0 };
    if (pts.length < 3) return NONE;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const p of pts) {
      if (p.x < minx) minx = p.x; if (p.x > maxx) maxx = p.x;
      if (p.y < miny) miny = p.y; if (p.y > maxy) maxy = p.y;
    }
    const x0 = Math.max(0, Math.floor(minx)), y0 = Math.max(0, Math.floor(miny));
    const x1 = Math.min(this.w, Math.ceil(maxx) + 1), y1 = Math.min(this.h, Math.ceil(maxy) + 1);
    const bw = x1 - x0, bh = y1 - y0;
    if (bw <= 0 || bh <= 0) return NONE;

    if (rasterCanvas.width < bw || rasterCanvas.height < bh) {
      rasterCanvas.width = Math.max(bw, rasterCanvas.width);
      rasterCanvas.height = Math.max(bh, rasterCanvas.height);
    }
    const ctx = rasterCanvas.getContext('2d', { willReadFrequently: true });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(pts[0].x - x0, pts[0].y - y0);
    for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x - x0, pts[k].y - y0);
    ctx.closePath();
    ctx.fill('nonzero');
    const rgba = ctx.getImageData(0, 0, bw, bh).data;

    let inside = 0;
    for (let k = 3; k < rgba.length; k += 4) if (rgba[k] >= 128) inside++;
    if (inside < minArea) return NONE;

    let id;
    if (mode === 'cut') id = 0;
    else if (mode === 'add' && targetId) id = targetId;
    else id = this.nextId();
    if (mode !== 'cut' && !id) return NONE;

    this.begin();
    const d = this.data, W = this.w;
    for (let yy = 0; yy < bh; yy++) {
      let i = (y0 + yy) * W + x0;
      let k = yy * bw * 4 + 3;
      for (let xx = 0; xx < bw; xx++, i++, k += 4) {
        if (rgba[k] < 128) continue;
        const cur = d[i];
        if (mode === 'cut') { if (cur) this.set(i, 0); continue; }
        if (preserve && cur !== 0 && cur !== id) continue;
        this.set(i, id);
      }
    }
    return this.commit() ? { changed: true, id } : NONE;
  }

  /** Paint a filled disc (inside an open op). */
  paintDisc(cx, cy, r, value, preserve) {
    const W = this.w, H = this.h, d = this.data;
    const ys = Math.max(0, Math.floor(cy - r)), ye = Math.min(H - 1, Math.ceil(cy + r));
    const xs = Math.max(0, Math.floor(cx - r)), xe = Math.min(W - 1, Math.ceil(cx + r));
    const r2 = r * r;
    for (let y = ys; y <= ye; y++) {
      const dy = y + 0.5 - cy;
      const dy2 = dy * dy;
      let i = y * W + xs;
      for (let x = xs; x <= xe; x++, i++) {
        const dx = x + 0.5 - cx;
        if (dx * dx + dy2 > r2) continue;
        const cur = d[i];
        if (cur === value) continue;
        if (value !== 0 && preserve && cur !== 0) continue;
        this.set(i, value);
      }
    }
  }

  /** Paint a stroke segment of discs (inside an open op). */
  paintSegment(ax, ay, bx, by, r, value, preserve) {
    const dist = Math.hypot(bx - ax, by - ay);
    const step = Math.max(0.5, r * 0.4);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      this.paintDisc(ax + (bx - ax) * t, ay + (by - ay) * t, r, value, preserve);
    }
  }

  deleteCell(id) {
    if (!id || !this.counts[id]) return false;
    const d = this.data;
    this.begin();
    for (let i = 0; i < d.length; i++) if (d[i] === id) this.set(i, 0);
    return this.commit();
  }

  /** Bounding boxes {x0,y0,x1,y1} (inclusive) for the requested ids, in one pass. */
  bboxes(ids) {
    const want = ids.filter((v) => v && this.counts[v]);
    const res = new Map();
    if (!want.length) return res;
    for (const v of want) res.set(v, { x0: Infinity, y0: Infinity, x1: -1, y1: -1 });
    const d = this.data, W = this.w, H = this.h;
    const single = want.length === 1 ? want[0] : 0;
    for (let y = 0; y < H; y++) {
      let i = y * W;
      for (let x = 0; x < W; x++, i++) {
        const v = d[i];
        if (!v || (single ? v !== single : !res.has(v))) continue;
        const b = res.get(v);
        if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      }
    }
    return res;
  }
}

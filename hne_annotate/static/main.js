import * as api from './api.js';
import { Labels } from './labels.js';
import { Viewer, cssColor } from './viewer.js';

const $ = (id) => document.getElementById(id);
const AUTOSAVE_MS = 800;
const CLICK_SLOP = 4; // css px of movement below which a press counts as a click

// --------------------------------------------------------------------------- state
const viewer = new Viewer($('view'));
const rasterCanvas = document.createElement('canvas');

const S = {
  images: [],          // [{name, has_mask, n_cells}]
  visible: [],         // indices into images after filtering
  folder: '',
  maskDir: '',
  maskSuffix: '_masks',
  cur: null,           // {name, labels, bitmap, readOnly}
  loadToken: 0,
  tool: 'lasso',
  brushSize: 12,
  preserve: true,
  selected: 0,
  dirty: false,
  saveTimer: 0,
  lastError: null,
};

// pointer interaction state
const P = { mode: null, startX: 0, startY: 0, lastX: 0, lastY: 0, moved: 0, pts: null,
  lassoMode: 'new', target: 0, brushId: 0, brushPrev: null, space: false, button: 0 };

// cellpose-style tracing: click to start, move (no button held), closes near the start point
const TRACE_CLOSE_PX = 8;  // css px: entering this circle around the start closes the outline
const TRACE_ARM_PX = 16;   // css px: must first move this far away from the start
const T = { active: false, pts: null, mode: 'new', target: 0, armed: false };

// --------------------------------------------------------------------------- toasts
function toast(msg, isError = false, ms = 3500) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), isError ? Math.max(ms, 7000) : ms);
}

// --------------------------------------------------------------------------- saving
// Per-image save queue: at most one request in flight; only the newest snapshot is sent next.
const saves = new Map();       // name -> {running, pending, promise}
const maskVersion = new Map(); // name -> counter, bumped when a save is enqueued

function enqueueSave(name, w, h, data) {
  maskVersion.set(name, (maskVersion.get(name) || 0) + 1);
  let s = saves.get(name);
  if (!s) { s = { running: false, pending: null, promise: Promise.resolve() }; saves.set(name, s); }
  s.pending = { w, h, data };
  if (!s.running) {
    s.running = true;
    s.promise = (async () => {
      let delay = 1000;
      while (s.pending) {
        const job = s.pending;
        s.pending = null;
        updateBadge();
        try {
          const res = await api.saveMask(name, job.w, job.h, job.data);
          S.lastError = null;
          delay = 1000;
          const entry = S.images.find((e) => e.name === name);
          if (entry) { entry.has_mask = true; entry.n_cells = res.n_cells; updateFileRow(name); }
        } catch (err) {
          S.lastError = err.message;
          toast(`Save failed: ${err.message}`, true);
          if (err.status && err.status < 500) break; // client error: retrying will not help
          if (!s.pending) s.pending = job;
          updateBadge();
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 15000);
        }
      }
      s.running = false;
      updateBadge();
    })();
  }
  updateBadge();
}

function waitForSave(name) {
  const s = saves.get(name);
  return s && s.running ? s.promise : Promise.resolve();
}

function anySaving() {
  for (const s of saves.values()) if (s.running) return true;
  return false;
}

function saveNow() {
  clearTimeout(S.saveTimer);
  S.saveTimer = 0;
  const cur = S.cur;
  if (!cur || !S.dirty || cur.readOnly) return;
  if (P.mode === 'brush' || P.mode === 'lasso') { scheduleSave(); return; } // mid-stroke
  S.dirty = false;
  enqueueSave(cur.name, cur.labels.w, cur.labels.h, cur.labels.data.slice());
}

function scheduleSave() {
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(saveNow, AUTOSAVE_MS);
}

function updateBadge() {
  const b = $('saveBadge');
  let cls, txt;
  if (S.cur && S.cur.readOnly) { cls = 'readonly'; txt = 'Read-only'; }
  else if (S.lastError) { cls = 'error'; txt = 'Save error'; }
  else if (anySaving()) { cls = 'saving'; txt = 'Saving…'; }
  else if (S.dirty) { cls = 'dirty'; txt = 'Unsaved'; }
  else { cls = 'saved'; txt = 'Saved ✓'; }
  b.className = 'badge ' + cls;
  b.textContent = txt;
  if (S.lastError) b.title = S.lastError;
}

/** Called after every committed edit / undo / redo. */
function changed() {
  S.dirty = true;
  scheduleSave();
  updateBadge();
  if (S.selected && !S.cur.labels.counts[S.selected]) setSelected(0);
  scheduleCellList();
  viewer.requestRender();
}

// --------------------------------------------------------------------------- caches / prefetch
const imgCache = new Map();  // name -> Promise<ImageBitmap>
const maskCache = new Map(); // name -> {version, promise}

function getBitmap(name) {
  let p = imgCache.get(name);
  if (!p) {
    p = api.loadImage(name);
    p.catch(() => imgCache.delete(name));
    imgCache.set(name, p);
  }
  return p;
}

function fetchMaskFresh(name) {
  const version = maskVersion.get(name) || 0;
  const promise = waitForSave(name).then(() => api.loadMask(name));
  promise.catch(() => {});
  return { version, promise };
}

function getMask(name) {
  let e = maskCache.get(name);
  maskCache.delete(name);
  if (!e || e.version !== (maskVersion.get(name) || 0) || (saves.get(name) || {}).running) {
    e = fetchMaskFresh(name);
  }
  return e.promise;
}

function prefetchAround(idx) {
  const keep = new Set([S.images[idx].name]);
  const vi = S.visible.indexOf(idx);
  for (const d of [1, -1]) {
    const j = S.visible[vi + d];
    if (j === undefined) continue;
    const name = S.images[j].name;
    keep.add(name);
    getBitmap(name);
    if (!maskCache.has(name)) maskCache.set(name, fetchMaskFresh(name));
  }
  for (const [name, p] of imgCache) {
    if (keep.has(name)) continue;
    imgCache.delete(name);
    p.then((bmp) => { if (!S.cur || S.cur.bitmap !== bmp) bmp.close(); }).catch(() => {});
  }
  for (const name of maskCache.keys()) if (!keep.has(name)) maskCache.delete(name);
}

// --------------------------------------------------------------------------- image list
function applyFilter() {
  const q = $('filter').value.trim().toLowerCase();
  const hideDone = $('hideDone').checked;
  const curName = S.cur && S.cur.name;
  S.visible = [];
  S.images.forEach((e, i) => {
    if (q && !e.name.toLowerCase().includes(q)) return;
    if (hideDone && e.has_mask && e.name !== curName) return;
    S.visible.push(i);
  });
  renderFileList();
}

function fileRowHtml(e) {
  const n = e.n_cells == null ? '' : e.n_cells;
  return `<span class="dot${e.has_mask ? ' done' : ''}"></span><span class="name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span><span class="meta">${n}</span>`;
}

function renderFileList() {
  const ul = $('fileList');
  const frag = document.createDocumentFragment();
  for (const i of S.visible) {
    const e = S.images[i];
    const li = document.createElement('li');
    li.dataset.idx = i;
    li.innerHTML = fileRowHtml(e);
    if (S.cur && e.name === S.cur.name) li.classList.add('current');
    frag.appendChild(li);
  }
  ul.replaceChildren(frag);
  updateProgress();
  const cur = ul.querySelector('li.current');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function updateFileRow(name) {
  const i = S.images.findIndex((e) => e.name === name);
  const li = $('fileList').querySelector(`li[data-idx="${i}"]`);
  if (li) li.innerHTML = fileRowHtml(S.images[i]);
  updateProgress();
}

function updateProgress() {
  const done = S.images.filter((e) => e.has_mask).length;
  $('progress').textContent = `${done} / ${S.images.length} done`;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refreshList() {
  try {
    const res = await api.listImages();
    S.images = res.images;
    S.folder = res.folder;
    S.maskDir = res.mask_dir;
    S.maskSuffix = res.mask_suffix;
    $('folderPath').textContent = res.folder;
    $('helpMaskDir').textContent = `${res.mask_dir}/<name>${res.mask_suffix}.png`;
    applyFilter();
    if (!S.images.length) {
      $('emptyMsg').textContent = `No images found in ${res.folder}`;
      $('emptyMsg').classList.remove('hidden');
    } else {
      $('emptyMsg').classList.add('hidden');
    }
  } catch (err) {
    toast(`Could not list images: ${err.message}`, true);
  }
}

// --------------------------------------------------------------------------- open image
async function openImage(idx) {
  if (idx == null || idx < 0 || idx >= S.images.length) return;
  const name = S.images[idx].name;
  if (S.cur && S.cur.name === name) return;
  cancelInteraction();
  saveNow();
  const token = ++S.loadToken;
  $('stName').textContent = `${name} (loading…)`;
  markCurrentRow(name);

  let bitmap, mask, readOnly = false;
  try {
    [bitmap, mask] = await Promise.all([
      getBitmap(name),
      getMask(name).catch((err) => { if (err.status === 409) return { error: err }; throw err; }),
    ]);
  } catch (err) {
    if (token !== S.loadToken) return;
    toast(err.message, true);
    $('stName').textContent = `${name} (failed to load)`;
    return;
  }
  if (token !== S.loadToken) return;

  const w = bitmap.width, h = bitmap.height;
  let data = null;
  if (mask && mask.error) {
    toast(mask.error.message, true, 10000);
    readOnly = true;
  } else if (mask) {
    if (mask.width !== w || mask.height !== h) {
      toast(`${name}: mask size ${mask.width}x${mask.height} ≠ image ${w}x${h}. Opened read-only.`, true, 10000);
      readOnly = true;
    } else {
      data = mask.data;
    }
  }

  // flush anything drawn on the previous image while this one was loading
  cancelInteraction();
  saveNow();
  const labels = new Labels(w, h, data);
  S.cur = { name, labels, bitmap, readOnly };
  S.dirty = false;
  S.selected = 0;
  viewer.setImage(bitmap, labels);

  $('stName').textContent = name;
  $('stSize').textContent = `${w}×${h}`;
  updateBadge();
  if (!readOnly) { labels.begin(); if (labels.commit(true)) changed(); } // split / prune loaded masks (undoable)
  updateUndoButtons();
  renderCellList();
  prefetchAround(idx);
}

function markCurrentRow(name) {
  const ul = $('fileList');
  for (const li of ul.querySelectorAll('li.current')) li.classList.remove('current');
  const i = S.images.findIndex((e) => e.name === name);
  const li = ul.querySelector(`li[data-idx="${i}"]`);
  if (li) { li.classList.add('current'); li.scrollIntoView({ block: 'nearest' }); }
}

function stepImage(delta) {
  if ($('hideDone').checked) applyFilter(); // drop images finished in the meantime
  if (!S.visible.length) return;
  const curIdx = S.cur ? S.images.findIndex((e) => e.name === S.cur.name) : -1;
  // next visible index after (or before) the current one, even if the current is filtered out
  const next = delta > 0
    ? S.visible.find((i) => i > curIdx)
    : [...S.visible].reverse().find((i) => i < curIdx);
  if (next !== undefined) openImage(next);
}

// --------------------------------------------------------------------------- cells
let cellListRaf = 0;
function scheduleCellList() {
  if (cellListRaf) return;
  cellListRaf = requestAnimationFrame(() => { cellListRaf = 0; renderCellList(); });
}

function renderCellList() {
  const ul = $('cellList');
  if (!S.cur) { ul.replaceChildren(); $('cellCount').textContent = ''; return; }
  const L = S.cur.labels;
  const ids = L.cellIds();
  $('cellCount').textContent = String(ids.length);
  const frag = document.createDocumentFragment();
  for (const id of ids) {
    const li = document.createElement('li');
    li.dataset.id = id;
    li.innerHTML = `<span class="swatch" style="background:${cssColor(id)}"></span><span class="name">#${id}</span><span class="meta">${L.counts[id]} px</span>`;
    if (id === S.selected) li.classList.add('current');
    frag.appendChild(li);
  }
  ul.replaceChildren(frag);
  const cur = ul.querySelector('li.current');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
  updateUndoButtons();
}

function setSelected(id) {
  S.selected = id;
  viewer.setSelected(id);
  const ul = $('cellList');
  for (const li of ul.querySelectorAll('li.current')) li.classList.remove('current');
  if (id) {
    const li = ul.querySelector(`li[data-id="${id}"]`);
    if (li) { li.classList.add('current'); li.scrollIntoView({ block: 'nearest' }); }
  }
  updateStatusCell();
  updateUndoButtons();
}

function selectAndCenter(id) {
  setSelected(id);
  const b = S.cur.labels.bboxes([id]).get(id);
  if (b) viewer.centerOn(b);
}

function stepCell(delta) {
  if (!S.cur) return;
  const ids = S.cur.labels.cellIds();
  if (!ids.length) return;
  let k = ids.indexOf(S.selected);
  if (k < 0) k = delta > 0 ? -1 : 0;
  k = (k + delta + ids.length) % ids.length;
  selectAndCenter(ids[k]);
}

function deleteCell(id) {
  if (!editable() || !id) return;
  if (S.cur.labels.deleteCell(id)) {
    if (S.selected === id) setSelected(0);
    changed();
  }
}

// --------------------------------------------------------------------------- tools
function editable() { return S.cur && !S.cur.readOnly; }

const isBrushTool = (t) => t === 'brush' || t === 'eraser';

function setTool(t) {
  if (T.active && t !== 'cellpose') resetTrace();
  S.tool = t;
  for (const b of document.querySelectorAll('button.tool')) b.classList.toggle('active', b.dataset.tool === t);
  viewer.brushRadius = isBrushTool(t) ? S.brushSize / 2 : 0;
  viewer.brushErase = t === 'eraser';
  updateCursor();
  viewer.requestRender();
  updateStatusMode();
}

function setBrushSize(v) {
  S.brushSize = Math.max(1, Math.min(30, Math.round(v)));
  $('brushSize').value = S.brushSize;
  $('brushSizeVal').textContent = S.brushSize;
  if (isBrushTool(S.tool)) viewer.brushRadius = S.brushSize / 2;
  viewer.requestRender();
}

function setPreserve(v) {
  S.preserve = v;
  $('preserve').checked = v;
  updateStatusMode();
}

function updateCursor() {
  const c = $('view');
  if (P.mode === 'pan') c.style.cursor = 'grabbing';
  else if (P.space || S.tool === 'grab') c.style.cursor = 'grab';
  else if (isBrushTool(S.tool)) c.style.cursor = 'none';
  else c.style.cursor = 'crosshair';
}

function updateUndoButtons() {
  const L = S.cur && S.cur.labels;
  $('undoBtn').disabled = !L || !L.undoStack.length || S.cur.readOnly;
  $('redoBtn').disabled = !L || !L.redoStack.length || S.cur.readOnly;
  $('deleteCellBtn').disabled = !S.selected || !editable();
}

function undo() {
  if (!editable() || P.mode) return;
  if (S.cur.labels.undo()) changed();
}
function redo() {
  if (!editable() || P.mode) return;
  if (S.cur.labels.redo()) changed();
}

// --------------------------------------------------------------------------- status bar
let hover = null; // {x, y} image coords
function updateStatusCell() {
  if (!S.cur || !hover) { $('stPos').textContent = ''; $('stCell').textContent = ''; return; }
  const x = Math.floor(hover.x), y = Math.floor(hover.y);
  const inside = x >= 0 && y >= 0 && x < S.cur.labels.w && y < S.cur.labels.h;
  $('stPos').textContent = inside ? `x ${x}  y ${y}` : '';
  const v = inside ? S.cur.labels.get(x, y) : 0;
  $('stCell').textContent = (v ? `cell #${v}` : (inside ? 'background' : '')) + (S.selected ? `  · selected #${S.selected}` : '');
}
function updateStatusZoom() {
  $('stZoom').textContent = `${Math.round(viewer.scale * 100)}%`;
}
function updateStatusMode() {
  const tool = { lasso: 'Lasso', brush: 'Brush', eraser: 'Eraser', cellpose: 'Cellpose', grab: 'Grab' }[S.tool];
  const hint = T.active ? ' · tracing: return to the start circle (or click) to close, Esc cancels' : '';
  $('stMode').textContent = `${tool}${S.preserve ? ' · preserve cells' : ' · overwrite'}${hint}`;
}
viewer.onRender = updateStatusZoom;

// --------------------------------------------------------------------------- pointer input
const canvas = $('view');

function localXY(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function cancelInteraction() {
  if (P.mode === 'brush' && S.cur) { if (S.cur.labels.commit()) changed(); }
  P.mode = null;
  P.pts = null;
  viewer.lassoPts = null;
  if (T.active) resetTrace();
  viewer.requestRender();
  updateCursor();
}

/** Lasso/trace modifiers: Alt = cut, Shift = add to selected cell (or the cell under the start). */
function polygonMode(e, img) {
  if (e.altKey) return { mode: 'cut', target: 0 };
  if (e.shiftKey) {
    const target = S.selected || S.cur.labels.get(img.x, img.y);
    return target ? { mode: 'add', target } : { mode: 'new', target: 0 };
  }
  return { mode: 'new', target: 0 };
}

function applyPolygonEdit(pts, mode, target) {
  if (!editable()) return;
  const res = S.cur.labels.applyPolygon(pts, mode, target, S.preserve, rasterCanvas);
  if (res.changed) {
    if (res.id) setSelected(res.id);
    changed();
  }
}

function startTrace(img, e) {
  const pm = polygonMode(e, img);
  T.active = true;
  T.armed = false;
  T.pts = [img];
  T.mode = pm.mode;
  T.target = pm.target;
  viewer.lassoPts = T.pts;
  viewer.lassoMode = T.mode;
  viewer.traceStart = img;
  viewer.traceArmed = false;
  updateStatusMode();
  viewer.requestRender();
}

function resetTrace() {
  T.active = false;
  T.pts = null;
  T.armed = false;
  viewer.lassoPts = null;
  viewer.traceStart = null;
  viewer.traceArmed = false;
  updateStatusMode();
  viewer.requestRender();
}

function finishTrace() {
  const { pts, mode, target } = T;
  resetTrace();
  if (S.cur && pts) applyPolygonEdit(pts, mode, target);
}

/** Add hover points to the trace; close it once the cursor returns to the start circle. */
function traceMove(e) {
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  const s = viewer.scale;
  for (const ev of events.length ? events : [e]) {
    const q = localXY(ev);
    const last = T.pts[T.pts.length - 1];
    if (Math.hypot(q.x - (last.x * s + viewer.tx), q.y - (last.y * s + viewer.ty)) < 1.5) continue;
    T.pts.push(viewer.toImage(q.x, q.y));
    const st = T.pts[0];
    const d = Math.hypot(q.x - (st.x * s + viewer.tx), q.y - (st.y * s + viewer.ty));
    if (!T.armed) {
      if (d > TRACE_ARM_PX) { T.armed = true; viewer.traceArmed = true; }
    } else if (d <= TRACE_CLOSE_PX) {
      finishTrace();
      return;
    }
  }
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  if (!S.cur) return;
  canvas.focus({ preventScroll: true });
  const { x, y } = localXY(e);
  P.startX = P.lastX = x; P.startY = P.lastY = y; P.moved = 0; P.button = e.button;
  const img = viewer.toImage(x, y);

  if (e.button === 1 || e.button === 2 || (e.button === 0 && (P.space || S.tool === 'grab'))) {
    P.mode = 'pan';
    canvas.setPointerCapture(e.pointerId);
    updateCursor();
    e.preventDefault();
    return;
  }
  if (e.button !== 0) return;

  if (S.tool === 'cellpose' && T.active) { finishTrace(); return; } // click closes the outline early

  if (e.ctrlKey || e.metaKey) { // delete cell under cursor
    deleteCell(S.cur.labels.get(img.x, img.y));
    return;
  }

  if (S.tool === 'cellpose') { startTrace(img, e); return; }

  canvas.setPointerCapture(e.pointerId);

  if (S.tool === 'lasso') {
    P.mode = 'lasso';
    P.pts = [img];
    const pm = polygonMode(e, img);
    P.lassoMode = pm.mode;
    P.target = pm.target;
    viewer.lassoMode = P.lassoMode;
    viewer.lassoPts = P.pts;
    return;
  }

  if (!editable()) return;
  P.mode = 'brush';
  const L = S.cur.labels;
  if (S.tool === 'eraser') P.brushId = 0;
  else {
    P.brushId = S.selected || L.nextId();
    if (!P.brushId) { P.mode = null; return; }
  }
  L.begin();
  L.paintDisc(img.x, img.y, S.brushSize / 2, P.brushId, S.preserve);
  P.brushPrev = img;
  viewer.requestRender();
});

canvas.addEventListener('pointermove', (e) => {
  const { x, y } = localXY(e);
  viewer.cursor = { x, y };
  hover = viewer.toImage(x, y);
  if (P.mode) P.moved = Math.max(P.moved, Math.hypot(x - P.startX, y - P.startY));

  if (P.mode === 'pan') {
    viewer.panBy(x - P.lastX, y - P.lastY);
  } else if (P.mode === 'lasso') {
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) {
      const q = localXY(ev);
      const last = P.pts[P.pts.length - 1];
      const lx = last.x * viewer.scale + viewer.tx, ly = last.y * viewer.scale + viewer.ty;
      if (Math.hypot(q.x - lx, q.y - ly) >= 1.5) P.pts.push(viewer.toImage(q.x, q.y));
    }
  } else if (P.mode === 'brush') {
    const L = S.cur.labels, r = S.brushSize / 2;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) {
      const q = localXY(ev);
      const img = viewer.toImage(q.x, q.y);
      L.paintSegment(P.brushPrev.x, P.brushPrev.y, img.x, img.y, r, P.brushId, S.preserve);
      P.brushPrev = img;
    }
  }
  if (T.active && P.mode !== 'pan') traceMove(e);
  P.lastX = x; P.lastY = y;
  viewer.requestRender();
  updateStatusCell();
});

function finishPointer(e, cancelled = false) {
  if (!P.mode) return;
  const mode = P.mode;
  const wasClick = P.moved < CLICK_SLOP;
  P.mode = null;
  updateCursor();
  if (!S.cur) return;
  const L = S.cur.labels;
  const { x, y } = localXY(e);
  const img = viewer.toImage(x, y);

  if (mode === 'pan') {
    // right-click (any tool) or a plain left-click with the grab tool = pick the cell under the cursor
    const pick = P.button === 2 || (P.button === 0 && S.tool === 'grab' && !P.space);
    if (wasClick && pick && !cancelled) setSelected(L.get(img.x, img.y));
  } else if (mode === 'lasso') {
    const pts = P.pts;
    P.pts = null;
    viewer.lassoPts = null;
    if (cancelled) { viewer.requestRender(); return; }
    if (wasClick) {
      setSelected(L.get(img.x, img.y));
    } else {
      applyPolygonEdit(pts, P.lassoMode, P.target);
    }
  } else if (mode === 'brush') {
    if (L.commit()) {
      if (P.brushId && P.brushId !== S.selected) setSelected(P.brushId);
      changed();
    }
  }
  viewer.requestRender();
}

canvas.addEventListener('pointerup', (e) => finishPointer(e));
canvas.addEventListener('pointercancel', (e) => finishPointer(e, true));
canvas.addEventListener('pointerleave', () => { viewer.cursor = null; hover = null; viewer.requestRender(); updateStatusCell(); });

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!S.cur) return;
  const { x, y } = localXY(e);
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= 400;
  viewer.zoomAt(x, y, Math.exp(-dy * 0.0015));
  hover = viewer.toImage(x, y);
}, { passive: false });

// --------------------------------------------------------------------------- keyboard
function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === 'INPUT' && (t.type === 'search' || t.type === 'text')) || (t && t.isContentEditable);
}

window.addEventListener('keydown', (e) => {
  if (isTyping(e)) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  const help = $('help');
  if (!help.classList.contains('hidden')) {
    if (k === 'Escape' || k === '?') { help.classList.add('hidden'); e.preventDefault(); }
    return;
  }
  let handled = true;
  if (mod && (k === 'z' || k === 'Z')) { e.shiftKey ? redo() : undo(); }
  else if (mod && (k === 'y' || k === 'Y')) redo();
  else if (mod && (k === 's' || k === 'S')) { saveNow(); toast('Saved'); }
  else if (mod) handled = false;
  else if (k === ' ') { if (!P.space) { P.space = true; updateCursor(); } }
  else if (k === 'ArrowRight' || k === 'PageDown') stepImage(1);
  else if (k === 'ArrowLeft' || k === 'PageUp') stepImage(-1);
  else if (k === 'Tab') stepCell(e.shiftKey ? -1 : 1);
  else if (k === 'Delete' || k === 'Backspace') deleteCell(S.selected);
  else if (k === 'Escape') {
    if (T.active) resetTrace();
    else if (P.mode === 'lasso') cancelInteraction();
    else setSelected(0);
  }
  else if (k === 'l' || k === 'L') setTool('lasso');
  else if (k === 'b' || k === 'B') setTool('brush');
  else if (k === 'e' || k === 'E') setTool('eraser');
  else if (k === 'c' || k === 'C') setTool('cellpose');
  else if (k === 'g' || k === 'G') setTool('grab');
  else if (k === 'n' || k === 'N') { setSelected(0); toast('New cell: next brush stroke starts a new cell', false, 1500); }
  else if (k === '[') setBrushSize(S.brushSize - 1);
  else if (k === ']') setBrushSize(S.brushSize + 1);
  else if (k === 'f' || k === 'F' || k === '0') viewer.fit();
  else if (k === 'h' || k === 'H') toggleMasks();
  else if (k === 'o' || k === 'O') toggleOutlines();
  else if (k === 'p' || k === 'P') setPreserve(!S.preserve);
  else if (k === '?') help.classList.remove('hidden');
  else if (k === '+' || k === '=') zoomCenter(1.25);
  else if (k === '-') zoomCenter(0.8);
  else handled = false;
  if (handled) e.preventDefault();
});

window.addEventListener('keyup', (e) => {
  if (e.key === ' ') { P.space = false; updateCursor(); }
});
window.addEventListener('blur', () => { P.space = false; updateCursor(); });

function zoomCenter(f) { viewer.zoomAt(viewer.viewW / 2, viewer.viewH / 2, f); }

function toggleMasks() {
  viewer.showMasks = !viewer.showMasks;
  $('showMasks').checked = viewer.showMasks;
  viewer.requestRender();
}
function toggleOutlines() {
  viewer.outlines = !viewer.outlines;
  $('outlines').checked = viewer.outlines;
  viewer.recolorAll();
  viewer.requestRender();
}

// --------------------------------------------------------------------------- toolbar wiring
for (const b of document.querySelectorAll('button.tool')) {
  b.addEventListener('click', () => { setTool(b.dataset.tool); b.blur(); });
}
$('brushSize').addEventListener('input', (e) => setBrushSize(Number(e.target.value)));
$('sizeDownBtn').addEventListener('click', (e) => { setBrushSize(S.brushSize - 1); e.target.blur(); });
$('sizeUpBtn').addEventListener('click', (e) => { setBrushSize(S.brushSize + 1); e.target.blur(); });
$('preserve').addEventListener('change', (e) => { setPreserve(e.target.checked); e.target.blur(); });
$('showMasks').addEventListener('change', (e) => { viewer.showMasks = e.target.checked; viewer.requestRender(); e.target.blur(); });
$('outlines').addEventListener('change', (e) => { viewer.outlines = !e.target.checked; toggleOutlines(); e.target.blur(); });
let opacityRaf = 0;
$('opacity').addEventListener('input', (e) => {
  viewer.opacity = Number(e.target.value) / 100;
  if (opacityRaf) return;
  opacityRaf = requestAnimationFrame(() => { opacityRaf = 0; viewer.recolorAll(); viewer.requestRender(); });
});
for (const id of ['brushSize', 'opacity']) $(id).addEventListener('change', (e) => e.target.blur());
$('undoBtn').addEventListener('click', (e) => { undo(); e.target.blur(); });
$('redoBtn').addEventListener('click', (e) => { redo(); e.target.blur(); });
$('deleteCellBtn').addEventListener('click', (e) => { deleteCell(S.selected); e.target.blur(); });
$('newCellBtn').addEventListener('click', (e) => { setSelected(0); e.target.blur(); });
$('helpBtn').addEventListener('click', (e) => { $('help').classList.remove('hidden'); e.target.blur(); });
$('helpClose').addEventListener('click', () => $('help').classList.add('hidden'));
$('help').addEventListener('click', (e) => { if (e.target.id === 'help') $('help').classList.add('hidden'); });
$('refreshBtn').addEventListener('click', (e) => { refreshList(); e.target.blur(); });
$('filter').addEventListener('input', applyFilter);
$('hideDone').addEventListener('change', (e) => { applyFilter(); e.target.blur(); });
$('fileList').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (li) openImage(Number(li.dataset.idx));
});
$('cellList').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (li) selectAndCenter(Number(li.dataset.id));
});

// flush pending edits when the tab is hidden or closed
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); });
window.addEventListener('beforeunload', (e) => {
  saveNow();
  if (S.dirty || anySaving()) { e.preventDefault(); e.returnValue = ''; }
});

// --------------------------------------------------------------------------- start
canvas.tabIndex = 0;
viewer.traceCloseR = TRACE_CLOSE_PX;
setTool('lasso');
setBrushSize(S.brushSize);
updateStatusMode();
updateBadge();
(async () => {
  await refreshList();
  if (S.visible.length) {
    const firstTodo = S.visible.find((i) => !S.images[i].has_mask);
    openImage(firstTodo !== undefined ? firstTodo : S.visible[0]);
  }
})();

// expose for debugging / automated tests
window.__annotator = { S, T, viewer, openImage, saveNow, waitForSave };

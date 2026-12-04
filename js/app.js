import { Viewer, drawSnapMarker, SNAP_NAMES } from './viewer.js';
import { Units, DRAWING_UNITS, DISPLAY_UNITS } from './units.js';
import * as store from './store.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const viewer = new Viewer($('#canvas'));
const units = new Units();
const settings = Object.assign({ theme: 'dark', decimals: 2, display: 'drawing', snap: true }, JSON.parse(localStorage.getItem('settings') || '{}'));
let scene = null, fileKey = null, fileName = '';
let mode = 'inspect';
let measure = [];   // [{x,y,type}]
let hoverSnap = null;

// ---------------------------------------------------------------- settings
function applySettings() {
  document.documentElement.dataset.theme = settings.theme;
  viewer.theme = settings.theme;
  viewer.snapEnabled = settings.snap;
  units.decimals = +settings.decimals;
  units.display = settings.display;
  $('#btn-snap').classList.toggle('on', settings.snap);
  localStorage.setItem('settings', JSON.stringify(settings));
  viewer.invalidate();
  refreshPanels();
}
function fillSelect(sel, opts, val) {
  sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('');
  sel.value = String(val);
}

// ---------------------------------------------------------------- worker
// Drawings are parsed in a background worker so the screen stays responsive. Some browsers / file viewers
// refuse to start workers; then we parse on the page itself instead.
let worker = null, workerReady = false, workerBroken = false, jobId = 0;
const STANDALONE = typeof window.__DWG_WORKER_SRC === 'string';
function wasmBytes() {
  const b = atob(window.__DWG_WASM_B64), u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
function getWorker() {
  if (!worker) {
    workerReady = false;
    worker = STANDALONE
      ? new Worker(URL.createObjectURL(new Blob([window.__DWG_WORKER_SRC], { type: 'text/javascript' })))
      : new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (ev) => { if (ev.data.ready) workerReady = true; });
    if (STANDALONE) worker.postMessage({ wasm: wasmBytes() });
  }
  return worker;
}
function parseInWorker(buffer, name) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = getWorker(); } catch (e) { reject(Object.assign(e, { noWorker: true })); return; }
    const id = ++jobId;
    let started = false;
    const done = () => { w.removeEventListener('message', onMsg); w.removeEventListener('error', onErr); };
    const onMsg = (ev) => {
      if (ev.data.ready) started = true;
      if (ev.data.id !== id) return;
      started = true;
      if (ev.data.progress) { setLoading(ev.data.progress); return; }
      done();
      if (ev.data.error) { resetWorker(); reject(new Error(ev.data.error)); } else resolve(ev.data.scene);
    };
    const onErr = (ev) => {
      ev.preventDefault?.();
      done(); resetWorker();
      const detail = [ev.message, ev.filename && ev.filename.split('/').pop() + (ev.lineno ? ':' + ev.lineno : '')].filter(Boolean).join(' @ ');
      if (!started && !workerReady) reject(Object.assign(new Error('Background reader could not start' + (detail ? ': ' + detail : '')), { noWorker: true }));
      else reject(new Error('The drawing engine stopped while reading this file. It may be too large for this device\'s memory.' + (detail ? ' (' + detail + ')' : '')));
    };
    w.addEventListener('message', onMsg); w.addEventListener('error', onErr);
    w.postMessage({ id, buffer, name }); // copied, so the page keeps the data if we must fall back
  });
}
let engine = null;
async function parseOnPage(buffer, name) {
  if (!engine) {
    engine = await import('./engine.js');
    if (STANDALONE) engine.setWasmBinary(wasmBytes());
  }
  await new Promise((r) => setTimeout(r, 30)); // let the loading message paint
  return engine.parseDrawing(buffer, name, setLoading);
}
async function parse(buffer, name) {
  if (!workerBroken) {
    try { return await parseInWorker(buffer, name); } catch (e) {
      if (!e.noWorker) throw e;
      console.warn(e.message, '- parsing on the page instead');
      workerBroken = true;
    }
  }
  return parseOnPage(buffer, name);
}
function resetWorker() { try { worker?.terminate(); } catch { } worker = null; }

// ---------------------------------------------------------------- opening files
function setLoading(msg) {
  $('#loading').hidden = !msg;
  if (msg) $('#loading-msg').textContent = msg;
}
async function openBuffer(buffer, name, { save = true } = {}) {
  setLoading('Opening ' + name + '…');
  try {
    const copy = save ? buffer : null;
    const sc = await parse(buffer, name);
    scene = sc; fileName = name; fileKey = name + ':' + sc.stats.entities;
    // restore layer visibility for this drawing
    const saved = JSON.parse(localStorage.getItem('layers:' + fileKey) || 'null');
    if (saved) for (const L of scene.layers) if (L.name in saved) L.visible = saved[L.name];
    units.drawing = settings['units:' + fileKey] ?? scene.units.code;
    viewer.setScene(scene);
    $('#title').textContent = name;
    document.title = name + ' – Site DWG Viewer';
    $('#home').hidden = true;
    clearMeasure(); closeInfo();
    renderLayers();
    const skipped = Object.entries(scene.stats.skipped).filter(([k]) => !['VIEWPORT', 'SEQEND', 'VERTEX'].includes(k));
    if (!scene.stats.vertices && !scene.texts.length) toast('This drawing has nothing in Model space to show.');
    else if (skipped.length) console.info('Not drawn:', skipped);
    if (save && copy) store.saveFile(name, copy).then(renderRecent).catch(() => {});
  } catch (err) {
    console.error(err);
    toast(err.message || String(err), 6000);
  } finally {
    setLoading(null);
  }
}
async function openFile(file) {
  if (!file) return;
  if (!/\.(dwg|dxf)$/i.test(file.name)) { toast('Please choose a .dwg or .dxf file.'); return; }
  openBuffer(await file.arrayBuffer(), file.name);
}
$('#file').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
for (const b of document.querySelectorAll('[data-open]')) b.addEventListener('click', () => $('#file').click());
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); openFile(e.dataTransfer.files[0]); });

async function renderRecent() {
  const list = await store.listFiles().catch(() => []);
  const el = $('#recent');
  if (!list.length) { el.innerHTML = '<p class="muted">Drawings you open are kept on this device so you can reopen them offline.</p>'; return; }
  el.innerHTML = '<h3>Recent drawings</h3>' + list.map((f) => `
    <div class="recent-item">
      <button class="recent-open" data-name="${esc(f.name)}"><span class="rname">${esc(f.name)}</span>
        <span class="muted small">${(f.size / 1048576).toFixed(1)} MB · ${new Date(f.date).toLocaleDateString()}</span></button>
      <button class="icon-btn recent-del" data-name="${esc(f.name)}" aria-label="Remove ${esc(f.name)}">✕</button>
    </div>`).join('');
  el.querySelectorAll('.recent-open').forEach((b) => b.addEventListener('click', async () => {
    const f = await store.getFile(b.dataset.name);
    if (f) { store.touchFile(f.name).catch(() => {}); openBuffer(f.data, f.name, { save: false }); }
  }));
  el.querySelectorAll('.recent-del').forEach((b) => b.addEventListener('click', async () => { await store.deleteFile(b.dataset.name); renderRecent(); }));
}
$('#btn-home').addEventListener('click', () => { $('#home').hidden = false; renderRecent(); closeAllSheets(); });
$('#home-close').addEventListener('click', () => { if (scene) $('#home').hidden = true; });

// ---------------------------------------------------------------- layers panel
function renderLayers() {
  if (!scene) return;
  const q = $('#layer-filter').value.trim().toLowerCase();
  const rows = scene.layers.map((L, i) => ({ L, i })).filter(({ L }) => !q || L.name.toLowerCase().includes(q))
    .sort((a, b) => a.L.name.localeCompare(b.L.name, undefined, { numeric: true }));
  $('#layer-list').innerHTML = rows.map(({ L, i }) => `
    <label class="layer-row${L.visible ? '' : ' off'}">
      <span class="swatch" style="background:${viewer.color(L.rgb)}"></span>
      <span class="lname">${esc(L.name)}${L.frozen ? ' <span class="tag">frozen</span>' : ''}</span>
      <span class="muted small">${L.count || ''}</span>
      <input type="checkbox" data-i="${i}" ${L.visible ? 'checked' : ''}><span class="switch"></span>
    </label>`).join('');
  const on = scene.layers.filter((L) => L.visible).length;
  $('#layer-count').textContent = `${on} of ${scene.layers.length} on`;
}
$('#layer-list').addEventListener('change', (e) => {
  const i = e.target.dataset.i; if (i == null) return;
  scene.layers[i].visible = e.target.checked;
  layersChanged();
});
function layersChanged() {
  closeInfo();
  viewer.updateVisibility();
  renderLayers();
  const m = {}; for (const L of scene.layers) m[L.name] = L.visible;
  localStorage.setItem('layers:' + fileKey, JSON.stringify(m));
}
$('#layer-filter').addEventListener('input', renderLayers);
$('#layers-all-on').addEventListener('click', () => { forFiltered((L) => (L.visible = true)); });
$('#layers-all-off').addEventListener('click', () => { forFiltered((L) => (L.visible = false)); });
$('#layers-reset').addEventListener('click', () => { for (const L of scene.layers) L.visible = !L.off && !L.frozen; layersChanged(); });
function forFiltered(fn) {
  const q = $('#layer-filter').value.trim().toLowerCase();
  for (const L of scene.layers) if (!q || L.name.toLowerCase().includes(q)) fn(L);
  layersChanged();
}

// ---------------------------------------------------------------- sheets
function openSheet(id) {
  for (const s of document.querySelectorAll('.sheet')) if (s.id !== id) s.hidden = true;
  $('#' + id).hidden = false;
}
function closeAllSheets() { for (const s of document.querySelectorAll('.sheet')) s.hidden = true; }
$('#btn-layers').addEventListener('click', () => { if (!scene) return; const el = $('#layers'); if (el.hidden) { renderLayers(); openSheet('layers'); } else el.hidden = true; });
$('#btn-settings').addEventListener('click', () => { const el = $('#settings'); if (el.hidden) { refreshPanels(); openSheet('settings'); } else el.hidden = true; });
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => { $('#' + b.dataset.close).hidden = true; });

function refreshPanels() {
  fillSelect($('#set-drawing-units'), DRAWING_UNITS.some(([v]) => v === units.drawing) ? DRAWING_UNITS : [...DRAWING_UNITS, [units.drawing, 'Code ' + units.drawing]], units.drawing);
  fillSelect($('#set-display'), DISPLAY_UNITS, settings.display);
  fillSelect($('#set-decimals'), [0, 1, 2, 3, 4].map((d) => [d, d === 0 ? '0' : '0.' + '0'.repeat(d)]), settings.decimals);
  $('#set-theme').checked = settings.theme === 'light';
  $('#set-units-note').textContent = scene ? (scene.units.code ? `Detected from file: ${DRAWING_UNITS.find(([v]) => v === scene.units.code)?.[1] || 'code ' + scene.units.code}` : 'The file does not say which units it uses. Pick them here.') : '';
  if (scene) updateMeasurePanel();
}
$('#set-drawing-units').addEventListener('change', (e) => { units.drawing = +e.target.value; if (fileKey) settings['units:' + fileKey] = units.drawing; applySettings(); });
$('#set-display').addEventListener('change', (e) => { settings.display = e.target.value; applySettings(); });
$('#set-decimals').addEventListener('change', (e) => { settings.decimals = +e.target.value; applySettings(); });
$('#set-theme').addEventListener('change', (e) => { settings.theme = e.target.checked ? 'light' : 'dark'; applySettings(); renderLayers(); });

// ---------------------------------------------------------------- modes / toolbar
function setMode(m) {
  mode = m;
  $('#btn-inspect').classList.toggle('on', m === 'inspect');
  $('#btn-measure').classList.toggle('on', m === 'measure');
  closeInfo();
  if (m === 'inspect') clearMeasure();
  updateMeasurePanel();
  hint(m === 'measure' ? 'Tap points to measure · long-press for a magnifier' : 'Tap a line or dimension to see its size');
}
$('#btn-inspect').addEventListener('click', () => setMode('inspect'));
$('#btn-measure').addEventListener('click', () => setMode('measure'));
$('#btn-fit').addEventListener('click', () => viewer.fit());
$('#btn-snap').addEventListener('click', () => { settings.snap = !settings.snap; applySettings(); toast(settings.snap ? 'Snap on' : 'Snap off', 1200); });
viewer.precisionEnabled = () => mode === 'measure';

viewer.onTap = (sx, sy) => {
  if (!scene) return;
  if (mode === 'measure') {
    addMeasurePoint(viewer.snapAt(sx, sy));
  } else {
    const r = viewer.pickAt(sx, sy);
    if (r) showInfo(r); else closeInfo();
  }
};
viewer.onPrecision = (phase, cur) => { if (phase === 'end') addMeasurePoint(cur.world); };
viewer.onHover = (sx, sy) => {
  if (mode !== 'measure' || !scene) { if (hoverSnap) { hoverSnap = null; viewer.requestRender(false); } return; }
  const s = viewer.snapAt(sx, sy);
  hoverSnap = s.type ? s : null;
  viewer.requestRender(false);
};

// ---------------------------------------------------------------- measuring
function addMeasurePoint(p) {
  measure.push({ x: p.x, y: p.y, type: p.type });
  updateMeasurePanel();
  viewer.requestRender(false);
}
function clearMeasure() { measure = []; updateMeasurePanel(); viewer.requestRender(false); }
$('#m-undo').addEventListener('click', () => { measure.pop(); updateMeasurePanel(); viewer.requestRender(false); });
$('#m-clear').addEventListener('click', clearMeasure);

function measureStats() {
  let total = 0;
  for (let i = 1; i < measure.length; i++) total += Math.hypot(measure[i].x - measure[i - 1].x, measure[i].y - measure[i - 1].y);
  let area = null;
  if (measure.length >= 3) {
    let a = 0;
    for (let i = 0; i < measure.length; i++) { const p = measure[i], q = measure[(i + 1) % measure.length]; a += p.x * q.y - q.x * p.y; }
    area = Math.abs(a / 2);
  }
  return { total, area };
}
function updateMeasurePanel() {
  const el = $('#measure-panel');
  el.hidden = mode !== 'measure';
  if (el.hidden) return;
  const n = measure.length;
  let html = '';
  if (n === 0) html = '<div class="big muted">Tap the first point</div>';
  else if (n === 1) html = `<div class="big muted">Tap the second point</div><div class="small muted">Snapped: ${SNAP_NAMES[measure[0].type || 0]}</div>`;
  else {
    const a = measure[n - 2], b = measure[n - 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const { total, area } = measureStats();
    html = `<div class="big">${units.len(Math.hypot(dx, dy))}</div>
      <div class="grid2">
        <span>ΔX</span><b>${units.len(Math.abs(dx))}</b>
        <span>ΔY</span><b>${units.len(Math.abs(dy))}</b>
        <span>Angle</span><b>${units.angle(Math.atan2(dy, dx))}</b>
        ${n > 2 ? `<span>Total (${n - 1} segments)</span><b>${units.len(total)}</b><span>Enclosed area</span><b>${units.area(area)}</b>` : ''}
      </div>
      <div class="small muted">Snapped to: ${SNAP_NAMES[a.type || 0]} → ${SNAP_NAMES[b.type || 0]}</div>`;
  }
  $('#measure-body').innerHTML = html;
  $('#m-undo').disabled = !n; $('#m-clear').disabled = !n;
}

viewer.overlayDrawers.push((ctx, v) => {
  if (mode !== 'measure') return;
  const pts = measure.map((p) => v.toScreen(p.x, p.y));
  const accent = '#ff3b6b';
  if (pts.length >= 3) {
    ctx.fillStyle = 'rgba(255,59,107,0.10)';
    ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.fill();
  }
  ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.setLineDash([]);
  ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
  // segment labels
  ctx.font = '600 13px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (let i = 1; i < pts.length; i++) {
    const a = measure[i - 1], b = measure[i];
    const label = units.len(Math.hypot(b.x - a.x, b.y - a.y));
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    if (Math.hypot(x1 - x0, y1 - y0) < 30) continue;
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    const w = ctx.measureText(label).width + 10;
    ctx.fillStyle = 'rgba(20,20,24,0.85)'; roundRect(ctx, mx - w / 2, my - 11, w, 22, 6); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.fillText(label, mx, my);
  }
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    ctx.fillStyle = accent; ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
  }
  if (hoverSnap) drawSnapMarker(ctx, hoverSnap.sx, hoverSnap.sy, hoverSnap.type);
  const cur = v.cursor;
  if (cur && pts.length) {
    const p = cur.snap || cur;
    ctx.strokeStyle = accent; ctx.setLineDash([6, 5]); ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(...pts[pts.length - 1]); ctx.lineTo(p.sx, p.sy); ctx.stroke(); ctx.setLineDash([]);
    const last = measure[measure.length - 1], w = cur.world;
    const label = units.len(Math.hypot(w.x - last.x, w.y - last.y));
    const tw = ctx.measureText(label).width + 12;
    ctx.fillStyle = 'rgba(20,20,24,0.9)'; roundRect(ctx, p.sx + 14, p.sy + 10, tw, 24, 6); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.fillText(label, p.sx + 20, p.sy + 22);
  }
});
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

// ---------------------------------------------------------------- inspect / info card
function showInfo({ info, index, total }) {
  const i = scene.infos[info];
  const parent = i.parent != null ? scene.infos[i.parent] : null;
  const rows = [];
  const row = (k, v) => rows.push(`<span>${esc(k)}</span><b>${v}</b>`);
  let big = '', title = i.type;
  switch (i.type) {
    case 'Dimension': {
      title = `${i.dimKind} dimension`;
      if (i.angular) big = i.measurement != null ? units.angle(i.measurement) : esc(i.shown || '–');
      else big = i.measurement != null ? units.len(i.measurement) : esc(i.shown || '–');
      if (i.shown) row('Text on drawing', esc(i.shown));
      if (i.override) row('⚠ Text override', esc(i.override));
      if (i.measurement == null) row('Note', 'Value not stored in file; showing drawing text');
      if (i.style) row('Style', esc(i.style));
      break;
    }
    case 'Line': big = units.len(i.length); row('ΔX', units.len(Math.abs(i.dx))); row('ΔY', units.len(Math.abs(i.dy))); row('Angle', units.angle(i.angle)); break;
    case 'Circle': big = '⌀ ' + units.len(i.diameter); row('Radius', units.len(i.radius)); row('Circumference', units.len(i.circumference)); row('Area', units.area(i.area)); break;
    case 'Arc': big = 'R ' + units.len(i.radius); row('Arc length', units.len(i.length)); row('Chord', units.len(i.chord)); row('Included angle', units.angle(i.sweep)); break;
    case 'Polyline':
      big = units.len(i.length);
      if (i.closed) row('Area', units.area(i.area));
      row('Closed', i.closed ? 'Yes' : 'No'); row('Vertices', i.vertices);
      break;
    case 'Ellipse': big = units.len(i.major) + ' × ' + units.len(i.minor); row('Perimeter ≈', units.len(i.length)); break;
    case 'Spline': big = '≈ ' + units.len(i.length); break;
    case 'Hatch': case 'Solid hatch': big = '≈ ' + units.area(i.area); if (i.pattern) row('Pattern', esc(i.pattern)); row('Boundary loops', i.loops); break;
    case 'Construction line': case 'Ray': big = units.angle(i.angle); break;
    default: big = '';
  }
  row('Layer', esc(i.layer));
  if (parent && parent.type === 'Block') row('Part of block', esc(parent.name));
  if (total > 1) row('Overlapping', `${index + 1} of ${total} — tap again for next`);
  $('#info-title').textContent = title;
  $('#info-big').innerHTML = big;
  $('#info-big').hidden = !big;
  $('#info-rows').innerHTML = rows.join('');
  $('#info').hidden = false;
  viewer.setHighlightInfo(info);
}
function closeInfo() { $('#info').hidden = true; viewer.setHighlightInfo(null); }
$('#info-close').addEventListener('click', closeInfo);

// ---------------------------------------------------------------- misc UI
let toastTimer;
function toast(msg, ms = 3000) {
  const el = $('#toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.hidden = true), ms);
}
let hintTimer;
function hint(msg) {
  const el = $('#hint'); if (!scene) return;
  el.textContent = msg; el.hidden = false;
  clearTimeout(hintTimer); hintTimer = setTimeout(() => (el.hidden = true), 3500);
}
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'Escape') { if (measure.length) clearMeasure(); closeInfo(); }
  if (e.key === 'f') viewer.fit();
  if (e.key === 'm') setMode('measure');
  if (e.key === 'i') setMode('inspect');
  if ((e.key === 'z' && (e.ctrlKey || e.metaKey)) || e.key === 'Backspace') { measure.pop(); updateMeasurePanel(); viewer.requestRender(false); }
});

// ---------------------------------------------------------------- startup
applySettings();
setMode('inspect');
renderRecent();
if (!STANDALONE && 'serviceWorker' in navigator && location.protocol !== 'file:' && !new URLSearchParams(location.search).has('nosw')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
store.requestPersistence();
// test hook
window.__app = { openBuffer, get scene() { return scene; }, viewer, setMode, get measure() { return measure; } };

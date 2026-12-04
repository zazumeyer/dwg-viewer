// Canvas renderer + touch/mouse navigation + snapping/picking for a scene from scene.js
import { KIND, SNAP } from './scene.js';

const LONG_PRESS_MS = 420;
const MOVE_TOL = 8;          // px before a touch counts as a drag
const LOUPE_OFFSET = 90;     // px the precision cursor sits above the finger

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.scene = null;
    this.theme = 'dark';
    this.s = 1; this.tx = 0; this.ty = 0;       // screen = ((x-ox)*s + tx, -(y-oy)*s + ty)
    this.ox = 0; this.oy = 0;
    this.pointers = new Map();
    this.overlayDrawers = [];
    this.highlight = null;   // Set of prim indices
    this.cursor = null;      // precision cursor {sx, sy, snap}
    this.snapEnabled = true;
    this.onTap = null;       // (sx, sy) => void
    this.onPrecision = null; // (phase, sx, sy) => void ; phase 'move'|'end'
    this.precisionEnabled = () => false;
    this.base = document.createElement('canvas');
    this.baseView = null;
    this.slowRender = false;
    this.needs = false;
    this._bindEvents();
    this._resize();
    new ResizeObserver(() => this._resize()).observe(canvas);
  }

  // ---------------- scene ----------------
  setScene(scene) {
    this.scene = scene;
    const e = scene.extents;
    this.ox = (e.minX + e.maxX) / 2; this.oy = (e.minY + e.maxY) / 2;
    this._buildPaths();
    this.updateVisibility();
    this.highlight = null;
    this.fit(scene.view);
  }

  _buildPaths() {
    const sc = this.scene, P = sc.prims, C = sc.coords, ox = this.ox, oy = this.oy;
    const nPrim = P.start.length;
    // circles / arcs drawn as true curves
    const arcAt = new Int32Array(nPrim).fill(-1);
    for (let i = 0; i < P.arcs.length; i += 6) arcAt[P.arcs[i]] = i;
    // prim bounding boxes
    const bb = new Float64Array(nPrim * 4);
    for (let p = 0; p < nPrim; p++) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let v = P.start[p], e = v + P.count[p]; v < e; v++) {
        const x = C[v * 2], y = C[v * 2 + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      bb[p * 4] = x0; bb[p * 4 + 1] = y0; bb[p * 4 + 2] = x1; bb[p * 4 + 3] = y1;
    }
    // group prims per bucket into spatially compact chunks (Morton order) so off-screen chunks can be skipped
    const ext = sc.extents, W = Math.max(ext.maxX - ext.minX, 1e-9), H = Math.max(ext.maxY - ext.minY, 1e-9);
    const morton = (x, y) => {
      let gx = Math.max(0, Math.min(1023, ((x - ext.minX) / W * 1024) | 0)), gy = Math.max(0, Math.min(1023, ((y - ext.minY) / H * 1024) | 0));
      let z = 0; for (let b = 0; b < 10; b++) z |= ((gx >> b) & 1) << (2 * b) | ((gy >> b) & 1) << (2 * b + 1);
      return z;
    };
    const per = sc.buckets.map(() => []);
    for (let p = 0; p < nPrim; p++) per[P.bucket[p]].push(p);
    this.chunks = sc.buckets.map(() => []);
    const CHUNK_VERTS = 6000;
    for (let b = 0; b < per.length; b++) {
      const big = [], small = [];
      for (const p of per[b]) {
        const w = bb[p * 4 + 2] - bb[p * 4], h = bb[p * 4 + 3] - bb[p * 4 + 1];
        (w > W / 6 || h > H / 6 ? big : small).push(p);
      }
      const key = new Map(small.map((p) => [p, morton((bb[p * 4] + bb[p * 4 + 2]) / 2, (bb[p * 4 + 1] + bb[p * 4 + 3]) / 2)]));
      small.sort((a, c) => key.get(a) - key.get(c));
      const groups = [];
      let cur = [], verts = 0;
      for (const p of small) {
        cur.push(p); verts += arcAt[p] >= 0 ? 4 : P.count[p];
        if (verts >= CHUNK_VERTS) { groups.push(cur); cur = []; verts = 0; }
      }
      if (cur.length) groups.push(cur);
      if (big.length) groups.push(big);
      for (const g of groups) {
        const path = new Path2D();
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of g) {
          x0 = Math.min(x0, bb[p * 4]); y0 = Math.min(y0, bb[p * 4 + 1]); x1 = Math.max(x1, bb[p * 4 + 2]); y1 = Math.max(y1, bb[p * 4 + 3]);
          const s = P.start[p], n = P.count[p], ai = arcAt[p];
          if (ai >= 0) {
            const A = P.arcs, cx = A[ai + 1] - ox, cy = A[ai + 2] - oy, r = A[ai + 3], a0 = A[ai + 4], sw = A[ai + 5];
            path.moveTo(cx + r * Math.cos(a0), cy + r * Math.sin(a0));
            path.arc(cx, cy, r, a0, a0 + sw, sw < 0);
            continue;
          }
          path.moveTo(C[s * 2] - ox, C[s * 2 + 1] - oy);
          for (let v = s + 1; v < s + n; v++) path.lineTo(C[v * 2] - ox, C[v * 2 + 1] - oy);
          if (P.flags[p] & 1) path.closePath();
        }
        this.chunks[b].push({ path, x0, y0, x1, y1 });
      }
    }
    // draw order: hatches, fills, strokes
    this.order = sc.buckets.map((_, i) => i).sort((a, b) => {
      const r = (k) => (k === KIND.HATCH ? 0 : k === KIND.FILL ? 1 : 2);
      return r(sc.buckets[a].kind) - r(sc.buckets[b].kind);
    });
    this.stamp = new Uint32Array(C.length >> 1);
    this.stampVal = 0;
  }

  updateVisibility() {
    const sc = this.scene; if (!sc) return;
    const L = sc.layers;
    this.bucketVisible = sc.buckets.map((b) => b.layers.every((i) => L[i].visible));
    this.invalidate();
  }

  // ---------------- view transform ----------------
  get w() { return this.canvas.clientWidth; }
  get h() { return this.canvas.clientHeight; }
  toScreen(x, y) { return [(x - this.ox) * this.s + this.tx, -(y - this.oy) * this.s + this.ty]; }
  toWorld(sx, sy) { return [(sx - this.tx) / this.s + this.ox, -(sy - this.ty) / this.s + this.oy]; }

  fit(ext) {
    if (!ext) ext = this.scene?.view; if (!ext) return;
    const pad = 16, top = 64, bottom = 84; // keep clear of the top bar and bottom toolbar
    const ww = Math.max(ext.maxX - ext.minX, 1e-9), hh = Math.max(ext.maxY - ext.minY, 1e-9);
    const availH = Math.max(50, this.h - top - bottom - pad * 2);
    this.s = Math.min((this.w - pad * 2) / ww, availH / hh);
    if (!isFinite(this.s) || this.s <= 0) this.s = 1;
    const cx = (ext.minX + ext.maxX) / 2, cy = (ext.minY + ext.maxY) / 2;
    this.tx = this.w / 2 - (cx - this.ox) * this.s;
    this.ty = top + pad + availH / 2 + (cy - this.oy) * this.s;
    this.invalidate();
  }
  zoomAt(sx, sy, f) {
    const sMax = 1e9, sMin = 1e-9;
    const ns = Math.max(sMin, Math.min(sMax, this.s * f));
    f = ns / this.s;
    this.tx = sx - (sx - this.tx) * f; this.ty = sy - (sy - this.ty) * f; this.s = ns;
    this.requestRender(true);
  }

  // ---------------- rendering ----------------
  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    const prevW = this._lastW, prevH = this._lastH;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.base.width = this.canvas.width; this.base.height = this.canvas.height;
    if (prevW) { this.tx += (w - prevW) / 2; this.ty += (h - prevH) / 2; }
    this._lastW = w; this._lastH = h;
    this.invalidate();
  }
  invalidate() { this.baseView = null; this.requestRender(false); }
  requestRender(interactive) {
    this._interactive = this._interactive || interactive;
    if (this.needs) return;
    this.needs = true;
    requestAnimationFrame(() => { this.needs = false; this._frame(); });
  }
  _frame() {
    const interactive = this._interactive; this._interactive = false;
    const ctx = this.ctx, dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const bg = this.theme === 'dark' ? '#1b1d22' : '#ffffff';
    if (!this.scene) { ctx.fillStyle = bg; ctx.fillRect(0, 0, this.canvas.width, this.canvas.height); return; }
    const same = this.baseView && this.baseView.s === this.s && this.baseView.tx === this.tx && this.baseView.ty === this.ty;
    if (!same) {
      if (interactive && this.slowRender && this.baseView) {
        // fast path while gesturing on heavy drawings: transform the last full render
        ctx.fillStyle = bg; ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
        const k = this.s / this.baseView.s;
        ctx.setTransform(k, 0, 0, k, (this.tx - this.baseView.tx * k) * dpr, (this.ty - this.baseView.ty * k) * dpr);
        ctx.drawImage(this.base, 0, 0);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        clearTimeout(this._settle);
        this._settle = setTimeout(() => this.requestRender(false), 140);
        this._drawOverlay();
        return;
      }
      const t0 = performance.now();
      this._renderBase(bg);
      this.slowRender = performance.now() - t0 > 24;
      this.baseView = { s: this.s, tx: this.tx, ty: this.ty };
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.base, 0, 0);
    this._drawOverlay();
  }

  color(rgb) {
    let r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (this.theme === 'light') {
      if (lum > 0.62) { const k = 0.62 / lum * (lum > 0.95 ? 0 : 1); r *= k; g *= k; b *= k; }
    } else if (lum < 0.18) {
      if (lum < 0.02) { r = g = b = 255; } else { const k = 0.35 / lum; r = Math.min(255, r * k + 40); g = Math.min(255, g * k + 40); b = Math.min(255, b * k + 40); }
    }
    return `rgb(${r | 0},${g | 0},${b | 0})`;
  }

  _renderBase(bg) {
    const ctx = this.base.getContext('2d'), sc = this.scene, dpr = this.dpr, s = this.s;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = bg; ctx.fillRect(0, 0, this.base.width, this.base.height);
    ctx.setTransform(dpr * s, 0, 0, -dpr * s, dpr * this.tx, dpr * this.ty);
    ctx.lineWidth = 1 / s;
    ctx.lineJoin = 'round';
    // visible world rectangle (with a little margin)
    const [vx0, vy1] = this.toWorld(-4, -4), [vx1, vy0] = this.toWorld(this.w + 4, this.h + 4);
    for (const b of this.order) {
      if (!this.bucketVisible[b]) continue;
      const bk = sc.buckets[b];
      const col = this.color(bk.rgb);
      if (bk.kind === KIND.STROKE) ctx.strokeStyle = col; else ctx.fillStyle = col;
      if (bk.kind === KIND.HATCH) ctx.globalAlpha = 0.16;
      for (const c of this.chunks[b]) {
        if (c.x1 < vx0 || c.x0 > vx1 || c.y1 < vy0 || c.y0 > vy1) continue;
        if (bk.kind === KIND.STROKE) ctx.stroke(c.path); else ctx.fill(c.path, 'evenodd');
      }
      ctx.globalAlpha = 1;
    }
    // points
    const pts = sc.points;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (let i = 0; i < pts.length; i += 3) {
      if (!this.bucketVisible[pts[i + 2]]) continue;
      const [x, y] = this.toScreen(pts[i], pts[i + 1]);
      ctx.fillStyle = this.color(sc.buckets[pts[i + 2]].rgb);
      ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
    this._drawTexts(ctx);
  }

  _drawTexts(ctx) {
    const sc = this.scene, s = this.s, dpr = this.dpr, W = this.w, H = this.h;
    ctx.textBaseline = 'alphabetic';
    let lastFont = '', lastCol = '';
    for (const t of sc.texts) {
      if (!this.bucketVisible[t.b]) continue;
      const hp = t.h * s;
      if (hp < 2) continue;
      const [x, y] = this.toScreen(t.x, t.y);
      const maxLen = t.lines.reduce((m, l) => Math.max(m, l.length), 0);
      const rad = hp * (maxLen * 0.9 * t.wf + 2) + t.lines.length * (t.ls * s || hp * 1.7);
      if (x + rad < 0 || x - rad > W || y + rad < 0 || y - rad > H) continue;
      const font = `${Math.min(hp / 0.72, 4000).toFixed(1)}px sans-serif`;
      if (font !== lastFont) { ctx.font = font; lastFont = font; }
      const col = this.color(sc.buckets[t.b].rgb);
      if (col !== lastCol) { ctx.fillStyle = col; lastCol = col; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.translate(x, y);
      ctx.rotate(-t.rot);
      if (t.wf !== 1 && t.wf > 0) ctx.scale(t.wf, 1);
      ctx.textAlign = t.ha === 1 ? 'center' : t.ha === 2 ? 'right' : 'left';
      const n = t.lines.length, ls = (t.ls || t.h * 5 / 3) * s;
      let y0;
      if (t.va >= 10) {
        const va = t.va - 10;
        const total = hp + (n - 1) * ls;
        y0 = va === 0 ? hp : va === 1 ? hp - total / 2 : -(n - 1) * ls;
      } else y0 = t.va === 2 ? hp / 2 : t.va === 3 ? hp : 0;
      for (let i = 0; i < n; i++) ctx.fillText(t.lines[i], 0, y0 + i * ls);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  _drawOverlay() {
    const ctx = this.ctx, dpr = this.dpr, sc = this.scene;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.highlight && this.highlight.size) {
      const P = sc.prims, C = sc.coords;
      ctx.strokeStyle = '#ff9f1a'; ctx.lineWidth = 3; ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const p of this.highlight) {
        const s0 = P.start[p], n = P.count[p];
        for (let v = s0; v < s0 + n; v++) {
          const [x, y] = this.toScreen(C[v * 2], C[v * 2 + 1]);
          if (v === s0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }
    for (const d of this.overlayDrawers) d(ctx, this);
    if (this.cursor) this._drawLoupe(ctx);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  _drawLoupe(ctx) {
    const { sx, sy, snap } = this.cursor;
    const R = 56, zoom = 3, dpr = this.dpr;
    const lx = Math.min(Math.max(sx, R + 6), this.w - R - 6), ly = Math.max(sy - LOUPE_OFFSET - R - 30, R + 6);
    ctx.save();
    ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.closePath();
    ctx.fillStyle = this.theme === 'dark' ? '#1b1d22' : '#fff'; ctx.fill();
    ctx.clip();
    const srcR = R / zoom;
    ctx.drawImage(this.canvas, (sx - srcR) * dpr, (sy - srcR) * dpr, srcR * 2 * dpr, srcR * 2 * dpr, lx - R, ly - R, R * 2, R * 2);
    ctx.restore();
    ctx.strokeStyle = '#8ab4ff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
    const px = snap ? lx + (snap.sx - sx) * zoom : lx, py = snap ? ly + (snap.sy - sy) * zoom : ly;
    ctx.strokeStyle = '#ff3b6b'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(px - 12, py); ctx.lineTo(px + 12, py); ctx.moveTo(px, py - 12); ctx.lineTo(px, py + 12); ctx.stroke();
    // crosshair at actual cursor
    ctx.strokeStyle = this.theme === 'dark' ? '#fff' : '#000';
    ctx.beginPath(); ctx.moveTo(sx - 18, sy); ctx.lineTo(sx - 5, sy); ctx.moveTo(sx + 5, sy); ctx.lineTo(sx + 18, sy);
    ctx.moveTo(sx, sy - 18); ctx.lineTo(sx, sy - 5); ctx.moveTo(sx, sy + 5); ctx.lineTo(sx, sy + 18); ctx.stroke();
    if (snap) drawSnapMarker(ctx, snap.sx, snap.sy, snap.type);
  }

  // ---------------- spatial queries ----------------
  _cells(x, y, r) {
    const g = this.scene.grid;
    const c0 = Math.max(0, Math.floor((x - r - g.minX) / g.cs) - 1), c1 = Math.min(g.gx - 1, Math.floor((x + r - g.minX) / g.cs) + 1);
    const r0 = Math.max(0, Math.floor((y - r - g.minY) / g.cs) - 1), r1 = Math.min(g.gy - 1, Math.floor((y + r - g.minY) / g.cs) + 1);
    return [c0, c1, r0, r1];
  }
  // visible segments within r of (x,y): returns [{v, d, px, py}]
  nearSegments(x, y, r, limit = 400) {
    const sc = this.scene, g = sc.grid, C = sc.coords, P = sc.prims;
    const [c0, c1, r0, r1] = this._cells(x, y, r);
    if ((c1 - c0 + 1) * (r1 - r0 + 1) > 250000) return [];
    const stamp = this.stamp; const sv = ++this.stampVal;
    if (sv === 0xffffffff) { stamp.fill(0); this.stampVal = 1; }
    const out = [];
    for (let cy = r0; cy <= r1; cy++) for (let cx = c0; cx <= c1; cx++) {
      const cell = cy * g.gx + cx;
      for (let k = g.segStart[cell]; k < g.segStart[cell + 1]; k++) {
        const v = g.segItems[k];
        if (stamp[v] === this.stampVal) continue; stamp[v] = this.stampVal;
        const p = sc.vertPrim[v];
        if (!this.bucketVisible[P.bucket[p]]) continue;
        const ax = C[v * 2], ay = C[v * 2 + 1], bx = C[v * 2 + 2], by = C[v * 2 + 3];
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        let t = L2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = ax + dx * t, py = ay + dy * t;
        const d = Math.hypot(x - px, y - py);
        if (d <= r) out.push({ v, p, d, px, py });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out.length > limit ? out.slice(0, limit) : out;
  }

  // Snap a screen point. Returns {x, y, type, sx, sy}
  snapAt(sx, sy, radiusPx = 22) {
    const [x, y] = this.toWorld(sx, sy);
    if (!this.scene || !this.snapEnabled) return { x, y, type: 0, sx, sy };
    const r = radiusPx / this.s;
    const sc = this.scene, g = sc.grid, SN = sc.snaps;
    let best = null;
    const consider = (cx, cy, type, bias) => {
      const d = Math.hypot(cx - x, cy - y) * bias;
      if (d <= r && (!best || d < best.d)) best = { x: cx, y: cy, type, d };
    };
    const [c0, c1, r0, r1] = this._cells(x, y, r);
    if ((c1 - c0 + 1) * (r1 - r0 + 1) <= 250000) {
      for (let cy = r0; cy <= r1; cy++) for (let cx = c0; cx <= c1; cx++) {
        const cell = cy * g.gx + cx;
        for (let k = g.snapStart[cell]; k < g.snapStart[cell + 1]; k++) {
          const i = g.snapItems[k];
          if (!this.bucketVisible[SN.bucket[i]]) continue;
          const t = SN.type[i];
          consider(SN.xy[i * 2], SN.xy[i * 2 + 1], t, t === SNAP.END || t === SNAP.NODE ? 0.85 : t === SNAP.CEN ? 0.95 : 1);
        }
      }
    }
    // intersections among nearby segments of different entities
    const segs = this.nearSegments(x, y, r, 60);
    const C = sc.coords;
    for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i], b = segs[j];
      if (a.p === b.p) continue;
      const p = segIntersect(C, a.v, b.v);
      if (p) consider(p[0], p[1], SNAP.INT, 0.85);
    }
    if (!best && segs.length) best = { x: segs[0].px, y: segs[0].py, type: SNAP.NEAR };
    if (!best) return { x, y, type: 0, sx, sy };
    const [bx, by] = this.toScreen(best.x, best.y);
    return { x: best.x, y: best.y, type: best.type, sx: bx, sy: by };
  }

  // Pick entity info near a screen point. Repeated taps at the same place cycle through overlaps.
  pickAt(sx, sy, radiusPx = 18) {
    const [x, y] = this.toWorld(sx, sy);
    const segs = this.nearSegments(x, y, radiusPx / this.s, 400);
    const sc = this.scene;
    const seen = new Set(), cands = [];
    for (const s of segs) {
      let info = sc.prims.info[s.p];
      if (info < 0) continue;
      const top = sc.infos[info].parent;
      if (top != null && sc.infos[top].type === 'Dimension') info = top;
      if (seen.has(info)) continue; seen.add(info);
      const k = (sc.prims.flags[s.p] >> 1) & 3;
      cands.push({ info, d: s.d + (k === KIND.HATCH || k === KIND.FILL ? radiusPx / this.s * 0.5 : 0) });
    }
    cands.sort((a, b) => a.d - b.d);
    if (!cands.length) { this._lastPick = null; return null; }
    let idx = 0;
    const lp = this._lastPick;
    if (lp && Math.hypot(lp.sx - sx, lp.sy - sy) < 12 && lp.cands.length === cands.length) idx = (lp.idx + 1) % cands.length;
    this._lastPick = { sx, sy, idx, cands };
    return { info: cands[idx].info, index: idx, total: cands.length };
  }

  setHighlightInfo(info) {
    if (info == null) { this.highlight = null; this.requestRender(false); return; }
    const sc = this.scene, P = sc.prims, set = new Set();
    for (let p = 0; p < P.start.length; p++) {
      const i = P.info[p];
      if (i === info || (i >= 0 && sc.infos[i].parent === info)) set.add(p);
    }
    this.highlight = set;
    this.requestRender(false);
  }

  // ---------------- input ----------------
  _bindEvents() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this._down(e));
    c.addEventListener('pointermove', (e) => this._move(e));
    c.addEventListener('pointerup', (e) => this._up(e));
    c.addEventListener('pointercancel', (e) => this._up(e, true));
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const f = Math.exp(-(e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY) * 0.0015);
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, f);
    }, { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  _pos(e) { const r = this.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  _down(e) {
    this.canvas.setPointerCapture(e.pointerId);
    const [x, y] = this._pos(e);
    this.pointers.set(e.pointerId, { x, y, x0: x, y0: y });
    if (this.pointers.size === 1) {
      this.gesture = { kind: 'maybeTap', start: performance.now(), x0: x, y0: y };
      clearTimeout(this._lp);
      if (this.precisionEnabled()) {
        this._lp = setTimeout(() => {
          if (this.gesture?.kind === 'maybeTap') { this.gesture.kind = 'precision'; this._precisionMove(x, y); navigator.vibrate?.(10); }
        }, e.pointerType === 'mouse' ? 1e9 : LONG_PRESS_MS);
      }
    } else if (this.pointers.size === 2) {
      clearTimeout(this._lp);
      if (this.gesture?.kind === 'precision') { this.cursor = null; }
      const [a, b] = [...this.pointers.values()];
      this.gesture = { kind: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    }
  }
  _move(e) {
    const p = this.pointers.get(e.pointerId);
    const [x, y] = this._pos(e);
    if (!p) { if (e.pointerType === 'mouse' && this.onHover) this.onHover(x, y); return; }
    const px = p.x, py = p.y; p.x = x; p.y = y;
    const g = this.gesture; if (!g) return;
    if (g.kind === 'maybeTap' && Math.hypot(x - g.x0, y - g.y0) > MOVE_TOL) { clearTimeout(this._lp); g.kind = 'pan'; }
    if (g.kind === 'pan') { this.tx += x - px; this.ty += y - py; this.requestRender(true); }
    else if (g.kind === 'precision') this._precisionMove(x, y);
    else if (g.kind === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      this.tx += cx - g.cx; this.ty += cy - g.cy;
      if (g.d > 0 && d > 0) this.zoomAt(cx, cy, d / g.d);
      g.d = d; g.cx = cx; g.cy = cy;
      this.requestRender(true);
    }
    if (e.pointerType === 'mouse' && this.onHover && (!g || g.kind !== 'pan')) this.onHover(x, y);
  }
  _up(e, cancel) {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    clearTimeout(this._lp);
    const g = this.gesture;
    if (!g) return;
    if (this.pointers.size === 0) {
      this.gesture = null;
      if (cancel) { this.cursor = null; this.requestRender(false); return; }
      if (g.kind === 'maybeTap' && p && this.onTap) this.onTap(p.x, p.y);
      else if (g.kind === 'precision') {
        const cur = this.cursor; this.cursor = null;
        if (cur && this.onPrecision) this.onPrecision('end', cur);
        this.requestRender(false);
      } else this.requestRender(false);
    } else if (this.pointers.size === 1 && g.kind === 'pinch') {
      const [q] = [...this.pointers.values()];
      this.gesture = { kind: 'pan' }; q.x0 = q.x; q.y0 = q.y;
    }
  }
  _precisionMove(fx, fy) {
    const sx = fx, sy = fy - LOUPE_OFFSET;
    const snap = this.snapAt(sx, sy, 16);
    this.cursor = { sx, sy, snap: snap.type ? snap : null, world: snap };
    if (this.onPrecision) this.onPrecision('move', this.cursor);
    this.requestRender(false);
  }
}

function segIntersect(C, v, w) {
  const x1 = C[v * 2], y1 = C[v * 2 + 1], x2 = C[v * 2 + 2], y2 = C[v * 2 + 3];
  const x3 = C[w * 2], y3 = C[w * 2 + 1], x4 = C[w * 2 + 2], y4 = C[w * 2 + 3];
  const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(den) < 1e-18) return null;
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
  const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / den;
  const eps = 1e-9;
  if (t < -eps || t > 1 + eps || u < -eps || u > 1 + eps) return null;
  return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
}

export function drawSnapMarker(ctx, x, y, type) {
  ctx.save();
  ctx.strokeStyle = '#00e0a0'; ctx.lineWidth = 2;
  ctx.beginPath();
  const r = 7;
  switch (type) {
    case SNAP.END: ctx.rect(x - r, y - r, r * 2, r * 2); break;
    case SNAP.MID: ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r * 0.8); ctx.lineTo(x - r, y + r * 0.8); ctx.closePath(); break;
    case SNAP.CEN: ctx.arc(x, y, r, 0, Math.PI * 2); break;
    case SNAP.QUAD: ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); break;
    case SNAP.INT: ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); break;
    case SNAP.NODE: ctx.arc(x, y, r, 0, Math.PI * 2); ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); break;
    case SNAP.NEAR: ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y - r); ctx.lineTo(x - r, y + r); ctx.lineTo(x + r, y + r); ctx.closePath(); break;
    case SNAP.INS: ctx.rect(x - r, y - r, r * 2, r * 2); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); break;
    default: ctx.arc(x, y, 3, 0, Math.PI * 2);
  }
  ctx.stroke();
  ctx.restore();
}
export const SNAP_NAMES = { 0: 'Free', 1: 'Endpoint', 2: 'Midpoint', 3: 'Center', 4: 'Quadrant', 5: 'Node', 6: 'Intersection', 7: 'Nearest', 8: 'Insertion' };

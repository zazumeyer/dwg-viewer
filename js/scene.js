// Converts a parsed DWG database (from libredwg-web) into a flat, render-ready scene:
//  - polylines in world coordinates grouped into style buckets (layer set + colour + kind)
//  - text items, point markers
//  - snap points (endpoint / midpoint / centre / quadrant / node)
//  - per-entity measurement info for "tap to inspect"
//  - a uniform grid spatial index over segments and snap points
// No DOM dependencies: runs inside a Web Worker (and in Node for tests).

import { aciToRgb } from './aci.js';
import { decodeSpecial, mtextToLines } from './text.js';

const TAU = Math.PI * 2;
const I = [1, 0, 0, 1, 0, 0];
export const SNAP = { END: 1, MID: 2, CEN: 3, QUAD: 4, NODE: 5, INT: 6, NEAR: 7, INS: 8 };
export const KIND = { STROKE: 0, FILL: 1, HATCH: 2 };

// affine m = [a,b,c,d,e,f]: x' = a*x + c*y + e, y' = b*x + d*y + f
function mul(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
const T = (x, y) => [1, 0, 0, 1, x || 0, y || 0];
const R = (a) => { const c = Math.cos(a || 0), s = Math.sin(a || 0); return [c, s, -s, c, 0, 0]; };
const S = (sx, sy) => [sx, 0, 0, sy, 0, 0];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// OCS -> WCS (projected to XY) via AutoCAD's arbitrary axis algorithm.
function ocs(N) {
  if (!N) return I;
  let x = N.x || 0, y = N.y || 0, z = N.z ?? 1;
  const l = Math.hypot(x, y, z);
  if (l < 1e-12) return I;
  x /= l; y /= l; z /= l;
  if (Math.abs(x) < 1e-10 && Math.abs(y) < 1e-10) return z > 0 ? I : [-1, 0, 0, 1, 0, 0];
  let ax;
  if (Math.abs(x) < 1 / 64 && Math.abs(y) < 1 / 64) ax = [z, 0, -x]; // Wy x N
  else ax = [-y, x, 0]; // Wz x N
  const al = Math.hypot(ax[0], ax[1], ax[2]);
  ax = ax.map((v) => v / al);
  const ay = [y * ax[2] - z * ax[1], z * ax[0] - x * ax[2], x * ax[1] - y * ax[0]];
  return [ax[0], ax[1], ay[0], ay[1], 0, 0];
}
// uniform scale factor of a similarity transform, or null if it is not one
function simScale(m) {
  const sx = Math.hypot(m[0], m[1]), sy = Math.hypot(m[2], m[3]);
  const dot = m[0] * m[2] + m[1] * m[3];
  if (Math.abs(sx - sy) > 1e-9 * Math.max(sx, sy) || Math.abs(dot) > 1e-9 * sx * sy) return null;
  return sx;
}

const UNIT_NAMES = {
  0: '', 1: 'in', 2: 'ft', 3: 'mi', 4: 'mm', 5: 'cm', 6: 'm', 7: 'km', 8: 'µin', 9: 'mil', 10: 'yd',
  11: 'Å', 12: 'nm', 13: 'µm', 14: 'dm', 15: 'dam', 16: 'hm', 17: 'Gm', 18: 'AU', 19: 'ly', 20: 'pc',
};
const DIM_KINDS = ['Linear', 'Aligned', 'Angular', 'Diameter', 'Radius', 'Angular 3-pt', 'Ordinate'];

function arcPts(cx, cy, r, a0, sweep, segsFull = 72) {
  const n = Math.max(2, Math.min(720, Math.ceil(Math.abs(sweep) / TAU * segsFull)));
  const out = new Array((n + 1) * 2);
  for (let i = 0; i <= n; i++) {
    const a = a0 + sweep * i / n;
    out[i * 2] = cx + r * Math.cos(a); out[i * 2 + 1] = cy + r * Math.sin(a);
  }
  return out;
}

// One bulged polyline segment p0 -> p1.
function bulgeSeg(x0, y0, x1, y1, b) {
  const th = 4 * Math.atan(b);
  const dx = x1 - x0, dy = y1 - y0, c = Math.hypot(dx, dy);
  if (c < 1e-14) return null;
  const d = (c / 2) / Math.tan(th / 2);
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const cx = mx - d * dy / c, cy = my + d * dx / c;
  const r = Math.hypot(x0 - cx, y0 - cy);
  const a0 = Math.atan2(y0 - cy, x0 - cx);
  return { cx, cy, r, a0, sweep: th, len: r * Math.abs(th), segArea: Math.sign(b) * r * r / 2 * (Math.abs(th) - Math.sin(Math.abs(th))) };
}

// Polyline with bulges (local coords). Returns {pts, len, area|null, snaps}
function bulgePolyline(verts, closed) {
  const pts = [], snaps = [];
  let len = 0, shoelace = 0, segAreas = 0;
  const n = verts.length;
  if (!n) return { pts, len: 0, area: null, snaps };
  const segCount = closed ? n : n - 1;
  pts.push(verts[0].x, verts[0].y);
  for (let i = 0; i < n; i++) snaps.push(verts[i].x, verts[i].y, SNAP.END);
  for (let i = 0; i < segCount; i++) {
    const a = verts[i], b = verts[(i + 1) % n];
    shoelace += a.x * b.y - b.x * a.y;
    const bu = a.bulge || 0;
    const arc = Math.abs(bu) > 1e-10 ? bulgeSeg(a.x, a.y, b.x, b.y, bu) : null;
    if (arc) {
      const ap = arcPts(arc.cx, arc.cy, arc.r, arc.a0, arc.sweep, 48);
      for (let k = 2; k < ap.length; k++) pts.push(ap[k]);
      len += arc.len; segAreas += arc.segArea;
      const am = arc.a0 + arc.sweep / 2;
      snaps.push(arc.cx + arc.r * Math.cos(am), arc.cy + arc.r * Math.sin(am), SNAP.MID, arc.cx, arc.cy, SNAP.CEN);
    } else {
      pts.push(b.x, b.y);
      len += Math.hypot(b.x - a.x, b.y - a.y);
      snaps.push((a.x + b.x) / 2, (a.y + b.y) / 2, SNAP.MID);
    }
  }
  return { pts, len, area: closed ? Math.abs(shoelace / 2 + segAreas) : null, snaps };
}

// NURBS evaluation (de Boor) — returns flat [x,y,...]
function nurbs(ctrl, knots, degree, weights, samples) {
  const n = ctrl.length - 1, p = degree;
  if (n < p || knots.length !== n + p + 2) return null;
  const lo = knots[p], hi = knots[n + 1];
  const out = [];
  for (let s = 0; s <= samples; s++) {
    const u = s === samples ? hi : lo + (hi - lo) * s / samples;
    let k = p;
    while (k < n && knots[k + 1] <= u) k++;
    const d = [];
    for (let j = 0; j <= p; j++) {
      const c = ctrl[k - p + j], w = weights ? (weights[k - p + j] ?? 1) : 1;
      d.push([c.x * w, c.y * w, w]);
    }
    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = k - p + j;
        const den = knots[i + p - r + 1] - knots[i];
        const a = den === 0 ? 0 : (u - knots[i]) / den;
        for (let q = 0; q < 3; q++) d[j][q] = (1 - a) * d[j - 1][q] + a * d[j][q];
      }
    }
    const w = d[p][2] || 1;
    out.push(d[p][0] / w, d[p][1] / w);
  }
  return out;
}
// Catmull-Rom through points
function catmull(pts, closed) {
  const n = pts.length; if (n < 3) return pts.flatMap((p) => [p.x, p.y]);
  const out = [];
  const P = (i) => pts[closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i))];
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    for (let t = 0; t < 12; t++) {
      const s = t / 12, s2 = s * s, s3 = s2 * s;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * s + (2 * a - 5 * b + 4 * c - d) * s2 + (-a + 3 * b - 3 * c + d) * s3);
      out.push(f(p0.x, p1.x, p2.x, p3.x), f(p0.y, p1.y, p2.y, p3.y));
    }
  }
  const last = closed ? pts[0] : pts[n - 1];
  out.push(last.x, last.y);
  return out;
}
const polyLen = (p) => { let L = 0; for (let i = 2; i < p.length; i += 2) L += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]); return L; };
const polyArea = (p) => { let A = 0; const n = p.length; for (let i = 0; i < n; i += 2) { const j = (i + 2) % n; A += p[i] * p[j + 1] - p[j] * p[i + 1]; } return A / 2; };

export function buildScene(db, opts = {}) {
  const measureText = opts.measureText || ((s) => s.length * 0.6); // width at height 1
  // ---------- layers ----------
  const layers = [];
  const layerIdx = new Map();
  const layerColor = (L) => {
    const ci = Math.abs(L.colorIndex ?? 7);
    if (ci >= 1 && ci <= 255) return aciToRgb(ci);
    return L.color ?? 0xffffff;
  };
  for (const L of db.tables?.LAYER?.entries || []) {
    if (layerIdx.has(L.name.toUpperCase())) continue;
    layerIdx.set(L.name.toUpperCase(), layers.length);
    layers.push({ name: L.name, rgb: layerColor(L), off: !!L.off || (L.colorIndex ?? 1) < 0, frozen: !!L.frozen, count: 0 });
  }
  const getLayer = (name) => {
    const key = (name || '0').toUpperCase();
    let i = layerIdx.get(key);
    if (i === undefined) { i = layers.length; layerIdx.set(key, i); layers.push({ name: name || '0', rgb: 0xffffff, off: false, frozen: false, count: 0 }); }
    return i;
  };
  // ---------- blocks ----------
  const blocksByName = new Map(), blocksByHandle = new Map();
  for (const b of db.tables?.BLOCK_RECORD?.entries || []) {
    blocksByName.set(b.name.toUpperCase(), b);
    blocksByHandle.set(String(b.handle), b);
  }
  const ms = blocksByName.get('*MODEL_SPACE');
  let msEntities = ms?.entities;
  if (!msEntities || !msEntities.length) msEntities = (db.entities || []).filter((e) => !ms || e.ownerBlockRecordSoftId === ms.handle);

  // ---------- output buffers ----------
  const coords = [];           // x,y pairs (world)
  const primStart = [], primCount = [], primBucket = [], primInfo = [], primFlags = [];
  const primArc = [];          // prim index, cx, cy, r, a0, sweep (world) for true-curve rendering
  const buckets = [], bucketKey = new Map();
  const texts = [];
  const points = [];           // x,y,bucket
  const snaps = [], snapBucket = [];
  const infos = [];
  const deferred = [];         // xlines / rays: need extents
  const warnings = new Map();

  const getBucket = (kind, rgb, layerSet) => {
    const key = kind + '|' + rgb + '|' + layerSet.join(',');
    let b = bucketKey.get(key);
    if (b === undefined) { b = buckets.length; bucketKey.set(key, b); buckets.push({ kind, rgb, layers: layerSet.slice() }); }
    return b;
  };
  const addInfo = (o) => { infos.push(o); return infos.length - 1; };
  // pts: local flat array -> transformed by m
  const addRun = (m, pts, closed, bucket, info, kind = KIND.STROKE, arc = null) => {
    const n = pts.length >> 1;
    if (n < 2) return;
    if (arc) {
      const sc = simScale(m);
      if (sc) {
        const [cx, cy] = apply(m, arc[0], arc[1]);
        const det = m[0] * m[3] - m[1] * m[2];
        const a0 = Math.atan2(m[1] * Math.cos(arc[3]) + m[3] * Math.sin(arc[3]), m[0] * Math.cos(arc[3]) + m[2] * Math.sin(arc[3]));
        primArc.push(primStart.length, cx, cy, arc[2] * sc, a0, det < 0 ? -arc[4] : arc[4]);
      }
    }
    primStart.push(coords.length >> 1);
    for (let i = 0; i < pts.length; i += 2) { const [x, y] = apply(m, pts[i], pts[i + 1]); coords.push(x, y); }
    let cnt = n;
    if (closed && (pts[0] !== pts[pts.length - 2] || pts[1] !== pts[pts.length - 1])) { const [x, y] = apply(m, pts[0], pts[1]); coords.push(x, y); cnt++; }
    primCount.push(cnt); primBucket.push(bucket); primInfo.push(info); primFlags.push((closed ? 1 : 0) | (kind << 1));
  };
  const addSnaps = (m, arr, bucket) => {
    for (let i = 0; i < arr.length; i += 3) { const [x, y] = apply(m, arr[i], arr[i + 1]); snaps.push(x, y, arr[i + 2]); snapBucket.push(bucket); }
  };

  // ---------- context helpers ----------
  const effLayer = (e, ctx) => (ctx.depth > 0 && (e.layer === '0' || !e.layer) ? ctx.layer : getLayer(e.layer));
  const effColor = (e, ctx, li) => {
    if (e.color != null && e.color >= 0) return e.color & 0xffffff;
    const ci = e.colorIndex;
    if (ci == null || ci === 256) return layers[li].rgb;
    if (ci === 0) return ctx.color;
    return aciToRgb(Math.abs(ci));
  };
  const withLayer = (set, li) => (set.includes(li) ? set : [...set, li].sort((a, b) => a - b));

  // Measurement info for a leaf entity under transform m (with parent = top-level info index)
  const fmtInfo = (o, ctx) => { if (ctx.top >= 0) o.parent = ctx.top; return addInfo(o); };

  function emit(e, ctx) {
    if (!e || e.isVisible === false) return;
    const li = effLayer(e, ctx);
    const layerSet = withLayer(ctx.layerSet, li);
    const rgb = effColor(e, ctx, li);
    const stroke = () => getBucket(KIND.STROKE, rgb, layerSet);
    if (ctx.depth === 0) layers[li].count++;
    const layerName = layers[li].name;
    const m = ctx.m;
    const sc = simScale(m);
    switch (e.type) {
      case 'LINE': {
        const p = [e.startPoint.x, e.startPoint.y, e.endPoint.x, e.endPoint.y];
        const [x0, y0] = apply(m, p[0], p[1]), [x1, y1] = apply(m, p[2], p[3]);
        const b = stroke();
        const info = fmtInfo({ type: 'Line', layer: layerName, length: Math.hypot(x1 - x0, y1 - y0), dx: x1 - x0, dy: y1 - y0, angle: Math.atan2(y1 - y0, x1 - x0) }, ctx);
        addRun(m, p, false, b, info);
        addSnaps(m, [p[0], p[1], SNAP.END, p[2], p[3], SNAP.END, (p[0] + p[2]) / 2, (p[1] + p[3]) / 2, SNAP.MID], b);
        break;
      }
      case 'CIRCLE': {
        const mm = mul(m, ocs(e.extrusionDirection));
        const { x, y } = e.center, r = e.radius;
        const b = stroke();
        const rr = sc ? r * sc : null;
        const info = fmtInfo({ type: 'Circle', layer: layerName, radius: rr, diameter: rr && 2 * rr, circumference: rr && TAU * rr, area: rr && Math.PI * rr * rr }, ctx);
        addRun(mm, arcPts(x, y, r, 0, TAU, 96), true, b, info, KIND.STROKE, [x, y, r, 0, TAU]);
        addSnaps(mm, [x, y, SNAP.CEN, x + r, y, SNAP.QUAD, x - r, y, SNAP.QUAD, x, y + r, SNAP.QUAD, x, y - r, SNAP.QUAD], b);
        break;
      }
      case 'ARC': {
        const mm = mul(m, ocs(e.extrusionDirection));
        const { x, y } = e.center, r = e.radius;
        let a0 = e.startAngle, a1 = e.endAngle;
        let sweep = a1 - a0; while (sweep <= 0) sweep += TAU; while (sweep > TAU) sweep -= TAU;
        const b = stroke();
        const rr = sc ? r * sc : null;
        const info = fmtInfo({ type: 'Arc', layer: layerName, radius: rr, length: rr && rr * sweep, sweep, chord: rr && 2 * rr * Math.sin(sweep / 2) }, ctx);
        addRun(mm, arcPts(x, y, r, a0, sweep), false, b, info, KIND.STROKE, [x, y, r, a0, sweep]);
        const am = a0 + sweep / 2;
        addSnaps(mm, [x + r * Math.cos(a0), y + r * Math.sin(a0), SNAP.END, x + r * Math.cos(a1), y + r * Math.sin(a1), SNAP.END,
          x + r * Math.cos(am), y + r * Math.sin(am), SNAP.MID, x, y, SNAP.CEN], b);
        break;
      }
      case 'ELLIPSE': {
        const N = e.extrusionDirection || { x: 0, y: 0, z: 1 };
        const c = e.center, M = e.majorAxisEndPoint, ratio = e.axisRatio || 1;
        // minor = (N x M) * ratio
        const mn = { x: (N.y * (M.z || 0) - (N.z ?? 1) * M.y) * ratio, y: ((N.z ?? 1) * M.x - N.x * (M.z || 0)) * ratio };
        let t0 = e.startAngle || 0, t1 = e.endAngle ?? TAU;
        let sweep = t1 - t0; while (sweep <= 0) sweep += TAU; if (sweep > TAU + 1e-9) sweep = TAU;
        const full = Math.abs(sweep - TAU) < 1e-6;
        const n = Math.max(8, Math.ceil(sweep / TAU * 96));
        const pts = [];
        for (let i = 0; i <= n; i++) { const t = t0 + sweep * i / n; pts.push(c.x + M.x * Math.cos(t) + mn.x * Math.sin(t), c.y + M.y * Math.cos(t) + mn.y * Math.sin(t)); }
        const b = stroke();
        const majR = Math.hypot(M.x, M.y) * (sc || 1);
        const info = fmtInfo({ type: 'Ellipse', layer: layerName, major: sc ? 2 * majR : null, minor: sc ? 2 * majR * ratio : null, length: polyLen(pts.map((v, i) => v)) * (sc || 1), approx: true }, ctx);
        addRun(m, pts, full, b, info);
        const s = [c.x, c.y, SNAP.CEN];
        if (full) s.push(c.x + M.x, c.y + M.y, SNAP.QUAD, c.x - M.x, c.y - M.y, SNAP.QUAD, c.x + mn.x, c.y + mn.y, SNAP.QUAD, c.x - mn.x, c.y - mn.y, SNAP.QUAD);
        else s.push(pts[0], pts[1], SNAP.END, pts[pts.length - 2], pts[pts.length - 1], SNAP.END);
        addSnaps(m, s, b);
        break;
      }
      case 'LWPOLYLINE':
      case 'POLYLINE2D':
      case 'POLYLINE3D': {
        const mm = e.type === 'POLYLINE3D' ? m : mul(m, ocs(e.extrusionDirection));
        let verts = e.vertices || [];
        if (e.type === 'POLYLINE2D' && (e.flag & 64)) { emitPolyface(e, ctx, stroke(), layerName); break; }
        if (e.type === 'POLYLINE2D' && (e.flag & 16)) { emitMesh(e, ctx, stroke(), layerName); break; }
        if (e.type !== 'LWPOLYLINE') {
          if (verts.some((v) => v.flag & 8)) verts = verts.filter((v) => v.flag & 8);
          else verts = verts.filter((v) => !(v.flag & 16));
        }
        if (verts.length < 2) break;
        const closed = !!(e.flag & 1);
        const r = bulgePolyline(verts, closed);
        const b = stroke();
        const s2 = sc ? sc * sc : null;
        const wpts = []; for (let i = 0; i < r.pts.length; i += 2) wpts.push(...apply(mm, r.pts[i], r.pts[i + 1]));
        const info = fmtInfo({
          type: 'Polyline', layer: layerName, vertices: verts.length, closed,
          length: sc ? r.len * sc : polyLen(wpts),
          area: closed ? (s2 ? r.area * s2 : Math.abs(polyArea(wpts))) : null,
        }, ctx);
        addRun(mm, r.pts, closed, b, info);
        addSnaps(mm, r.snaps, b);
        break;
      }
      case 'SPLINE': {
        const ctrl = e.controlPoints || [], fit = e.fitPoints || [];
        let pts = null;
        if (ctrl.length > e.degree && e.knots?.length) pts = nurbs(ctrl, e.knots, e.degree, e.weights?.length ? e.weights : null, Math.min(800, Math.max(32, ctrl.length * 12)));
        if (!pts && fit.length >= 2) pts = catmull(fit, !!(e.flag & 1));
        if (!pts && ctrl.length >= 2) pts = ctrl.flatMap((p) => [p.x, p.y]);
        if (!pts) break;
        const b = stroke();
        const wpts = []; for (let i = 0; i < pts.length; i += 2) wpts.push(...apply(m, pts[i], pts[i + 1]));
        const info = fmtInfo({ type: 'Spline', layer: layerName, length: polyLen(wpts), approx: true }, ctx);
        addRun(m, pts, false, b, info);
        addSnaps(m, [pts[0], pts[1], SNAP.END, pts[pts.length - 2], pts[pts.length - 1], SNAP.END], b);
        break;
      }
      case 'POINT': {
        const [x, y] = apply(m, e.position.x, e.position.y);
        const b = stroke();
        points.push(x, y, b);
        snaps.push(x, y, SNAP.NODE); snapBucket.push(b);
        break;
      }
      case 'SOLID':
      case 'TRACE':
      case '3DFACE': {
        const mm = e.type === '3DFACE' ? m : mul(m, ocs(e.extrusionDirection));
        const c = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3];
        const pts = e.type === '3DFACE' ? [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3] : [c[0], c[1], c[3], c[2]];
        const flat = pts.filter(Boolean).flatMap((p) => [p.x, p.y]);
        const info = fmtInfo({ type: e.type === '3DFACE' ? '3D face' : 'Solid', layer: layerName }, ctx);
        if (e.type === '3DFACE') addRun(mm, flat, true, stroke(), info);
        else addRun(mm, flat, true, getBucket(KIND.FILL, rgb, layerSet), info, KIND.FILL);
        addSnaps(mm, pts.filter(Boolean).flatMap((p) => [p.x, p.y, SNAP.END]), stroke());
        break;
      }
      case 'HATCH': emitHatch(e, ctx, li, layerSet, rgb, layerName); break;
      case 'TEXT':
      case 'ATTRIB':
      case 'ATTDEF': {
        if (e.type === 'ATTDEF' && ctx.depth > 0) break;
        if ((e.type === 'ATTRIB' || e.type === 'ATTDEF') && (e.flags & 1)) break;
        const t = e.type === 'TEXT' ? e : { ...e.text, text: e.type === 'ATTDEF' ? e.tag : e.text?.text };
        if (!t || !t.text) break;
        emitText(t, ctx, stroke(), layerName);
        break;
      }
      case 'MTEXT': emitMText(e, ctx, stroke()); break;
      case 'INSERT': emitInsert(e, ctx, li, layerSet, rgb, layerName); break;
      case 'DIMENSION':
      case 'ARC_DIMENSION':
      case 'LARGE_RADIAL_DIMENSION': emitDimension(e, ctx, li, layerSet, rgb, layerName); break;
      case 'ACAD_TABLE': {
        const blk = blocksByHandle.get(String(e.blockRecordHandle));
        if (blk) {
          const info = ctx.top >= 0 ? ctx.top : addInfo({ type: 'Table', layer: layerName });
          const sub = { m, layer: li, layerSet, color: rgb, top: info, depth: ctx.depth + 1 };
          for (const c of blk.entities || []) emit(c, sub);
        }
        break;
      }
      case 'LEADER': {
        const pts = (e.vertices || []).flatMap((p) => [p.x, p.y]);
        const b = stroke();
        addRun(m, pts, false, b, fmtInfo({ type: 'Leader', layer: layerName }, ctx));
        if (pts.length >= 4) emitArrow(m, pts[2], pts[3], pts[0], pts[1], (e.textHeight || polyLen(pts) / 10) * 0.6, b);
        break;
      }
      case 'MULTILEADER': emitMLeader(e, ctx, stroke(), layerName); break;
      case 'MLINE': {
        const vs = e.vertices || [];
        const nl = e.numberOfLines || (vs[0]?.lines?.length ?? 0);
        const b = stroke();
        const info = fmtInfo({ type: 'Multiline', layer: layerName }, ctx);
        for (let j = 0; j < nl; j++) {
          const pts = [];
          for (const v of vs) {
            const off = v.lines?.[j]?.segmentParams?.[0] ?? 0;
            pts.push(v.vertex.x + v.miterDirection.x * off, v.vertex.y + v.miterDirection.y * off);
          }
          if (e.flags & 2 && pts.length > 2) pts.push(pts[0], pts[1]);
          addRun(m, pts, false, b, info);
          addSnaps(m, pts.flatMap((_, i) => (i % 2 ? [] : [pts[i], pts[i + 1], SNAP.END])), b);
        }
        break;
      }
      case 'XLINE':
      case 'RAY':
        deferred.push({ e, m, b: stroke(), info: fmtInfo({ type: e.type === 'RAY' ? 'Ray' : 'Construction line', layer: layerName, angle: Math.atan2(e.unitDirection.y, e.unitDirection.x) }, ctx) });
        break;
      case 'VIEWPORT': case '3DSOLID': case 'REGION': case 'BODY': case 'WIPEOUT': case 'IMAGE':
      case 'OLE2FRAME': case 'OLEFRAME': case 'TOLERANCE': case 'SHAPE': case 'MESH': case 'SECTION':
      case 'PROXY': case 'SEQEND': case 'VERTEX': case 'LIGHT': case 'SUN':
        warnings.set(e.type, (warnings.get(e.type) || 0) + 1);
        break;
      default:
        warnings.set(e.type, (warnings.get(e.type) || 0) + 1);
    }
  }

  function emitPolyface(e, ctx, b, layerName) {
    const vs = e.vertices || [];
    const pos = vs.filter((v) => v.flag & 64);
    const faces = vs.filter((v) => (v.flag & 128) && !(v.flag & 64));
    const info = fmtInfo({ type: 'Polyface mesh', layer: layerName }, ctx);
    for (const f of faces) {
      const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter((i) => i).map((i) => Math.abs(i) - 1);
      const pts = idx.filter((i) => pos[i]).flatMap((i) => [pos[i].x, pos[i].y]);
      if (pts.length >= 4) addRun(ctx.m, pts, pts.length > 4, b, info);
    }
    addSnaps(ctx.m, pos.flatMap((v) => [v.x, v.y, SNAP.END]), b);
  }

  function emitMesh(e, ctx, b, layerName) {
    const vs = e.vertices || [];
    const M = e.meshMVertexCount || 0, N = e.meshNVertexCount || 0;
    if (!M || !N || vs.length < M * N) return;
    const info = fmtInfo({ type: 'Mesh', layer: layerName }, ctx);
    for (let i = 0; i < M; i++) addRun(ctx.m, vs.slice(i * N, i * N + N).flatMap((v) => [v.x, v.y]), !!(e.flag & 32), b, info);
    for (let j = 0; j < N; j++) { const pts = []; for (let i = 0; i < M; i++) pts.push(vs[i * N + j].x, vs[i * N + j].y); addRun(ctx.m, pts, !!(e.flag & 1), b, info); }
  }

  function emitArrow(m, x0, y0, x1, y1, size, b) {
    // filled arrowhead pointing at (x1,y1) coming from (x0,y0)
    const dx = x1 - x0, dy = y1 - y0, l = Math.hypot(dx, dy);
    if (l < 1e-12 || !(size > 0)) return;
    const ux = dx / l, uy = dy / l, w = size / 6;
    const bx = x1 - ux * size, by = y1 - uy * size;
    const bk = buckets[b];
    addRun(m, [x1, y1, bx - uy * w, by + ux * w, bx + uy * w, by - ux * w], true, getBucket(KIND.FILL, bk.rgb, bk.layers), -1, KIND.FILL);
  }

  function textFrame(m, x, y, rot) {
    // returns world position, world rotation, world scale (y-direction length), honoring mirroring by keeping text readable
    const [wx, wy] = apply(m, x, y);
    const ux = Math.cos(rot), uy = Math.sin(rot);
    const vx = m[0] * ux + m[2] * uy, vy = m[1] * ux + m[3] * uy;
    const hs = Math.hypot(m[0] * -uy + m[2] * ux, m[1] * -uy + m[3] * ux);
    let wr = Math.atan2(vy, vx);
    const det = m[0] * m[3] - m[1] * m[2];
    return { x: wx, y: wy, rot: wr, hs, ws: Math.hypot(vx, vy), mirrored: det < 0 };
  }

  function emitText(t, ctx, b, layerName) {
    const mm = mul(ctx.m, ocs(t.extrusionDirection));
    let ha = t.halign || 0, va = t.valign || 0;
    let p = t.startPoint || { x: 0, y: 0 };
    let rot = t.rotation || 0;
    let h = t.textHeight || 1;
    let wf = t.xScale || 1;
    const text = decodeSpecial(t.text);
    if ((ha || va) && t.endPoint && (t.endPoint.x || t.endPoint.y)) p = t.endPoint;
    if (ha === 3 || ha === 5) { // aligned / fit: between start and end points
      const s = t.startPoint, en = t.endPoint;
      if (en && (en.x || en.y)) {
        rot = Math.atan2(en.y - s.y, en.x - s.x);
        const L = Math.hypot(en.x - s.x, en.y - s.y);
        const w1 = measureText(text) || 1;
        if (ha === 3) h = Math.min(h * 4, L / w1 / wf) || h; else wf = L / (w1 * h) || wf;
        p = { x: (s.x + en.x) / 2, y: (s.y + en.y) / 2 };
      }
      ha = 1;
      va = 0;
    } else if (ha === 4) { ha = 1; va = 2; }
    const f = textFrame(mm, p.x, p.y, rot);
    texts.push({ x: f.x, y: f.y, rot: f.rot, h: h * f.hs, wf: wf * (f.ws / f.hs || 1), lines: [text], ha: Math.min(ha, 2), va, ls: 0, b, info: ctx.top });
  }

  function wrapLines(lines, width, h) {
    if (!(width > 0)) return lines;
    const out = [];
    for (const line of lines) {
      const words = line.split(' ');
      let cur = '';
      for (const w of words) {
        const cand = cur ? cur + ' ' + w : w;
        if (cur && measureText(cand) * h > width * 1.02) { out.push(cur); cur = w; } else cur = cand;
      }
      out.push(cur);
    }
    return out;
  }

  function emitMText(e, ctx, b) {
    const h = e.textHeight || 1;
    let rot = e.rotation || 0;
    if (e.direction && (e.direction.x || e.direction.y)) rot = Math.atan2(e.direction.y, e.direction.x);
    const lines = wrapLines(mtextToLines(e.text), e.rectWidth, h);
    const ap = (e.attachmentPoint || 1) - 1;
    const f = textFrame(ctx.m, e.insertionPoint.x, e.insertionPoint.y, rot);
    texts.push({ x: f.x, y: f.y, rot: f.rot, h: h * f.hs, wf: f.ws / f.hs || 1, lines, ha: ap % 3, va: 10 + Math.floor(ap / 3), ls: h * f.hs * 5 / 3 * (e.lineSpacingFactor || 1), b, info: ctx.top });
  }

  function emitHatch(e, ctx, li, layerSet, rgb, layerName) {
    const mm = mul(ctx.m, ocs(e.extrusionDirection));
    const solid = e.solidFill === 1 || e.patternName === 'SOLID';
    const kind = solid ? KIND.FILL : KIND.HATCH;
    const b = getBucket(kind, rgb, layerSet);
    const loops = [];
    for (const path of e.boundaryPaths || []) {
      let pts = [];
      if (path.vertices) {
        pts = bulgePolyline(path.vertices, true).pts;
      } else if (path.edges) {
        for (const ed of path.edges) {
          let seg = null;
          if (ed.type === 1) seg = [ed.start.x, ed.start.y, ed.end.x, ed.end.y];
          else if (ed.type === 2) {
            let a0 = ed.startAngle, a1 = ed.endAngle;
            let sw = a1 - a0; while (sw < 0) sw += TAU; if (sw === 0) sw = TAU;
            if (ed.isCCW === false) { seg = arcPts(ed.center.x, ed.center.y, ed.radius, -a0, -sw); }
            else seg = arcPts(ed.center.x, ed.center.y, ed.radius, a0, sw);
          } else if (ed.type === 3) {
            const M = ed.end, ratio = ed.lengthOfMinorAxis;
            let a0 = ed.startAngle, a1 = ed.endAngle; let sw = a1 - a0; while (sw < 0) sw += TAU; if (sw === 0) sw = TAU;
            const dir = ed.isCCW === false ? -1 : 1;
            seg = [];
            for (let i = 0; i <= 48; i++) {
              const t = dir * (a0 + sw * i / 48);
              seg.push(ed.center.x + M.x * Math.cos(t) - M.y * ratio * Math.sin(t), ed.center.y + M.y * Math.cos(t) + M.x * ratio * Math.sin(t));
            }
          } else if (ed.type === 4) {
            seg = nurbs(ed.controlPoints || [], ed.knots || [], ed.degree, (ed.controlPoints || []).some((c) => c.weight != null) ? ed.controlPoints.map((c) => c.weight ?? 1) : null, 64)
              || (ed.fitDatum?.length ? catmull(ed.fitDatum, false) : null);
          }
          if (!seg) continue;
          // join: drop first point if it duplicates the previous end
          if (pts.length && Math.hypot(pts[pts.length - 2] - seg[0], pts[pts.length - 1] - seg[1]) < 1e-9) seg = seg.slice(2);
          pts.push(...seg);
        }
      }
      if (pts.length >= 6) loops.push({ pts, flag: path.boundaryPathTypeFlag || 0 });
    }
    if (!loops.length) return;
    const wl = loops.map((L) => { const w = []; for (let i = 0; i < L.pts.length; i += 2) w.push(...apply(mm, L.pts[i], L.pts[i + 1])); return { a: Math.abs(polyArea(w)), flag: L.flag }; });
    let area;
    const ext = wl.filter((L) => L.flag & 1);
    if (wl.length === 1) area = wl[0].a;
    else if (ext.length && ext.length < wl.length) area = ext.reduce((s, L) => s + L.a, 0) - wl.filter((L) => !(L.flag & 1)).reduce((s, L) => s + L.a, 0);
    else { const sorted = wl.map((L) => L.a).sort((x, y) => y - x); area = sorted[0] - sorted.slice(1).reduce((s, v) => s + v, 0); }
    const info = fmtInfo({ type: solid ? 'Solid hatch' : 'Hatch', pattern: e.patternName, layer: layerName, area: Math.abs(area), loops: loops.length, approx: true }, ctx);
    for (const L of loops) addRun(mm, L.pts, true, b, info, kind);
  }

  function emitInsert(e, ctx, li, layerSet, rgb, layerName) {
    const blk = blocksByName.get((e.name || '').toUpperCase());
    if (ctx.depth > 24) return;
    const top = ctx.top >= 0 ? ctx.top : addInfo({ type: 'Block', name: e.name, layer: layerName, scale: [e.xScale, e.yScale], rotation: e.rotation || 0 });
    const ins = e.insertionPoint || { x: 0, y: 0 };
    const base = blk?.basePoint || { x: 0, y: 0 };
    const sx = e.xScale || 1, sy = e.yScale || 1;
    const cols = Math.max(1, e.columnCount || 1), rows = Math.max(1, e.rowCount || 1);
    const mo = mul(ctx.m, ocs(e.extrusionDirection));
    if (blk) {
      const ents = blk.entities || [];
      for (let r = 0; r < rows && r < 100; r++) {
        for (let c = 0; c < cols && c < 100; c++) {
          let m = mul(mo, T(ins.x, ins.y));
          m = mul(m, R(e.rotation));
          m = mul(m, T(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0)));
          m = mul(m, S(sx, sy));
          m = mul(m, T(-base.x, -base.y));
          const sub = { m, layer: li, layerSet, color: rgb, top, depth: ctx.depth + 1 };
          for (const c2 of ents) emit(c2, sub);
        }
      }
    }
    // insertion point snap
    const [x, y] = apply(mo, ins.x, ins.y);
    snaps.push(x, y, SNAP.INS); snapBucket.push(getBucket(KIND.STROKE, rgb, layerSet));
    for (const a of e.attribs || []) emit(a, { ...ctx, top: ctx.top >= 0 ? ctx.top : top });
  }

  function emitDimension(e, ctx, li, layerSet, rgb, layerName) {
    const kind = (e.dimensionType ?? 0) & 0x0f;
    let meas = e.measurement;
    const p1 = e.subDefinitionPoint1, p2 = e.subDefinitionPoint2, dp = e.definitionPoint;
    if (!meas) {
      if ((kind === 0 || kind === 1) && p1 && p2) {
        if (kind === 0) { const a = e.rotationAngle || 0; meas = Math.abs((p2.x - p1.x) * Math.cos(a) + (p2.y - p1.y) * Math.sin(a)); }
        else meas = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      } else if ((kind === 3 || kind === 4) && dp && e.subDefinitionPoint1) meas = Math.hypot(dp.x - p1.x, dp.y - p1.y);
      else meas = null;
    }
    const sc = simScale(ctx.m);
    const angular = kind === 2 || kind === 5;
    const info = ctx.top >= 0 ? ctx.top : addInfo({
      type: 'Dimension', dimKind: DIM_KINDS[kind] || 'Dimension', layer: layerName,
      measurement: meas != null ? (angular ? meas : meas * (sc || 1)) : null, angular,
      override: e.text && e.text !== '<>' ? decodeSpecial(mtextToLines(e.text).join(' ')) : null, style: e.styleName,
    });
    const blk = blocksByName.get((e.name || '').toUpperCase());
    if (ctx.top < 0 && blk) {
      const t = (blk.entities || []).find((c) => c.type === 'MTEXT' || c.type === 'TEXT');
      if (t) infos[info].shown = t.type === 'MTEXT' ? mtextToLines(t.text).join(' ') : decodeSpecial(t.text);
    }
    if (blk && (blk.entities || []).length) {
      const sub = { m: ctx.m, layer: li, layerSet, color: rgb, top: info, depth: ctx.depth + 1 };
      for (const c of blk.entities) emit(c, sub);
    } else if (p1 && p2) {
      const b = getBucket(KIND.STROKE, rgb, layerSet);
      addRun(ctx.m, [p1.x, p1.y, p2.x, p2.y], false, b, info);
      if (e.textPoint && meas != null) {
        const f = textFrame(ctx.m, e.textPoint.x, e.textPoint.y, 0);
        texts.push({ x: f.x, y: f.y, rot: 0, h: Math.hypot(p2.x - p1.x, p2.y - p1.y) / 25 * f.hs, wf: 1, lines: [String(+meas.toFixed(4))], ha: 1, va: 2, ls: 0, b, info });
      }
    }
  }

  function emitMLeader(e, ctx, b, layerName) {
    const info = fmtInfo({ type: 'Multileader', layer: layerName }, ctx);
    const m = ctx.m;
    const ctxData = e.leaderSections ? e : (e.contextData || e);
    for (const sec of ctxData.leaderSections || []) {
      for (const L of sec.leaderLines || []) {
        const pts = (L.vertices || []).flatMap((p) => [p.x, p.y]);
        const lp = sec.lastLeaderLinePoint;
        if (lp && pts.length) pts.push(lp.x, lp.y);
        if (pts.length >= 4) {
          addRun(m, pts, false, b, info);
          emitArrow(m, pts[2], pts[3], pts[0], pts[1], e.arrowheadSize || (e.textHeight || 1), b);
        }
      }
      if (sec.lastLeaderLinePoint && sec.doglegVector && (ctxData.doglegLength || e.doglegLength)) {
        const lp = sec.lastLeaderLinePoint, dv = sec.doglegVector, dl = ctxData.doglegLength || e.doglegLength;
        addRun(m, [lp.x, lp.y, lp.x + dv.x * dl, lp.y + dv.y * dl], false, b, info);
      }
    }
    const txt = ctxData.textContent ?? e.textContent;
    const anchor = ctxData.textAnchor ?? e.textAnchor;
    if (txt && anchor) {
      const h = ctxData.textHeight || e.textHeight || 1;
      const dir = ctxData.textDirection || e.textDirection;
      const rot = dir && (dir.x || dir.y) ? Math.atan2(dir.y, dir.x) : (ctxData.textRotation || 0);
      const ap = Math.max(0, (ctxData.textAttachmentPoint || e.textAttachmentPoint || 1) - 1);
      const lines = wrapLines(mtextToLines(txt), ctxData.textWidth || e.textWidth, h);
      const f = textFrame(m, anchor.x, anchor.y, rot);
      texts.push({ x: f.x, y: f.y, rot: f.rot, h: h * f.hs, wf: 1, lines, ha: ap % 3, va: 10 + Math.floor(ap / 3), ls: h * f.hs * 5 / 3 * (ctxData.textLineSpacingFactor || 1), b, info });
    }
  }

  // ---------- walk model space ----------
  const root = { m: I, layer: getLayer('0'), layerSet: [], color: 0xffffff, top: -1, depth: 0 };
  for (const e of msEntities) {
    try { emit(e, { ...root, top: -1 }); } catch (err) { warnings.set('error:' + e.type, (warnings.get('error:' + e.type) || 0) + 1); }
  }

  // ---------- extents ----------
  const nv = coords.length >> 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y) => { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; };
  for (let i = 0; i < coords.length; i += 2) grow(coords[i], coords[i + 1]);
  for (const t of texts) grow(t.x, t.y);
  for (let i = 0; i < points.length; i += 3) grow(points[i], points[i + 1]);
  if (!isFinite(minX)) { minX = minY = 0; maxX = maxY = 100; }
  // robust extents (ignore far-away stray geometry) for the initial view
  let view = { minX, minY, maxX, maxY };
  if (nv > 50) {
    const xs = [], ys = [];
    const step = Math.max(1, Math.floor(nv / 50000));
    for (let i = 0; i < nv; i += step) { xs.push(coords[i * 2]); ys.push(coords[i * 2 + 1]); }
    xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
    const q = (a, f) => a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * f)))];
    const r = { minX: q(xs, 0.005), maxX: q(xs, 0.995), minY: q(ys, 0.005), maxY: q(ys, 0.995) };
    const rw = r.maxX - r.minX, rh = r.maxY - r.minY;
    if (rw > 0 && rh > 0 && ((maxX - minX) > rw * 8 || (maxY - minY) > rh * 8)) {
      view = { minX: r.minX - rw * 0.1, maxX: r.maxX + rw * 0.1, minY: r.minY - rh * 0.1, maxY: r.maxY + rh * 0.1 };
    }
  }
  // ---------- deferred infinite lines ----------
  const diag = Math.hypot(maxX - minX, maxY - minY) || 100;
  for (const { e, m, b, info } of deferred) {
    const p = e.firstPoint, d = e.unitDirection, L = diag * 4;
    const pts = e.type === 'RAY' ? [p.x, p.y, p.x + d.x * L, p.y + d.y * L] : [p.x - d.x * L, p.y - d.y * L, p.x + d.x * L, p.y + d.y * L];
    addRun(m, pts, false, b, info);
    addSnaps(m, [p.x, p.y, SNAP.END], b);
  }

  // ---------- typed arrays ----------
  const C = Float64Array.from(coords);
  const P = {
    start: Uint32Array.from(primStart), count: Uint32Array.from(primCount), bucket: Uint32Array.from(primBucket),
    info: Int32Array.from(primInfo), flags: Uint8Array.from(primFlags), arcs: Float64Array.from(primArc),
  };
  const nPrim = P.start.length;
  const vertPrim = new Uint32Array(C.length >> 1);
  for (let p = 0; p < nPrim; p++) vertPrim.fill(p, P.start[p], P.start[p] + P.count[p]);
  const SN = { xy: new Float64Array(snaps.length / 3 * 2), type: new Uint8Array(snaps.length / 3), bucket: Uint32Array.from(snapBucket) };
  for (let i = 0, j = 0; i < snaps.length; i += 3, j++) { SN.xy[j * 2] = snaps[i]; SN.xy[j * 2 + 1] = snaps[i + 1]; SN.type[j] = snaps[i + 2]; }

  // ---------- spatial grid (segments + snap points) ----------
  const W = Math.max(maxX - minX, 1e-9), H = Math.max(maxY - minY, 1e-9);
  const nSeg = Math.max(1, C.length >> 1);
  const targetCells = Math.min(512 * 512, Math.max(16, nSeg / 4));
  let cs = Math.sqrt(W * H / targetCells);
  if (!(cs > 0)) cs = Math.max(W, H) / 64;
  cs = Math.max(cs, Math.max(W, H) / 2048);
  const gx = Math.max(1, Math.min(4096, Math.ceil(W / cs))), gy = Math.max(1, Math.min(4096, Math.ceil(H / cs)));
  const grid = { minX, minY, cs, gx, gy };
  const cellOf = (x, y) => {
    const cx = Math.max(0, Math.min(gx - 1, Math.floor((x - minX) / cs)));
    const cy = Math.max(0, Math.min(gy - 1, Math.floor((y - minY) / cs)));
    return cy * gx + cx;
  };
  const forSegCells = (v, fn) => {
    const x0 = C[v * 2], y0 = C[v * 2 + 1], x1 = C[v * 2 + 2], y1 = C[v * 2 + 3];
    const steps = Math.min(20000, Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (cs * 0.5))));
    let last = -1;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const c = cellOf(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
      if (c !== last) { fn(c); last = c; }
    }
  };
  const nCells = gx * gy;
  const segCount = new Uint32Array(nCells + 1);
  for (let p = 0; p < nPrim; p++) {
    const s = P.start[p], e = s + P.count[p] - 1;
    for (let v = s; v < e; v++) forSegCells(v, (c) => segCount[c + 1]++);
  }
  for (let i = 0; i < nCells; i++) segCount[i + 1] += segCount[i];
  const segItems = new Uint32Array(segCount[nCells]);
  const fillPos = segCount.slice(0, nCells);
  for (let p = 0; p < nPrim; p++) {
    const s = P.start[p], e = s + P.count[p] - 1;
    for (let v = s; v < e; v++) forSegCells(v, (c) => { segItems[fillPos[c]++] = v; });
  }
  const snapCellStart = new Uint32Array(nCells + 1);
  const nSnap = SN.type.length;
  const snapCell = new Uint32Array(nSnap);
  for (let i = 0; i < nSnap; i++) { snapCell[i] = cellOf(SN.xy[i * 2], SN.xy[i * 2 + 1]); snapCellStart[snapCell[i] + 1]++; }
  for (let i = 0; i < nCells; i++) snapCellStart[i + 1] += snapCellStart[i];
  const snapItems = new Uint32Array(nSnap);
  const sp = snapCellStart.slice(0, nCells);
  for (let i = 0; i < nSnap; i++) snapItems[sp[snapCell[i]]++] = i;

  const units = db.header?.INSUNITS ?? 0;
  return {
    layers: layers.map((L) => ({ ...L, visible: !L.off && !L.frozen })),
    buckets, coords: C, prims: P, vertPrim, texts, points: Float64Array.from(points), snaps: SN, infos,
    grid: { ...grid, segStart: segCount, segItems, snapStart: snapCellStart, snapItems },
    extents: { minX, minY, maxX, maxY }, view,
    units: { code: units, name: UNIT_NAMES[units] ?? '', lunits: db.header?.LUNITS ?? 2, luprec: db.header?.LUPREC ?? 4 },
    stats: { entities: msEntities.length, vertices: C.length >> 1, prims: nPrim, texts: texts.length, skipped: Object.fromEntries(warnings) },
  };
}

// Transferable buffers of a scene (for postMessage)
export function sceneTransferables(s) {
  return [s.coords.buffer, s.vertPrim.buffer, s.points.buffer, ...Object.values(s.prims).map((a) => a.buffer),
    s.snaps.xy.buffer, s.snaps.type.buffer, s.snaps.bucket.buffer,
    s.grid.segStart.buffer, s.grid.segItems.buffer, s.grid.snapStart.buffer, s.grid.snapItems.buffer];
}

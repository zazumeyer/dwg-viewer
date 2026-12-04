// Unit conversion and formatting
export const TO_METERS = {
  1: 0.0254, 2: 0.3048, 3: 1609.344, 4: 0.001, 5: 0.01, 6: 1, 7: 1000, 8: 2.54e-8, 9: 2.54e-5, 10: 0.9144,
  11: 1e-10, 12: 1e-9, 13: 1e-6, 14: 0.1, 15: 10, 16: 100,
};
export const DRAWING_UNITS = [
  [0, 'Unitless'], [4, 'Millimetres'], [5, 'Centimetres'], [6, 'Metres'], [1, 'Inches'], [2, 'Feet'], [14, 'Decimetres'], [10, 'Yards'], [7, 'Kilometres'],
];
export const DISPLAY_UNITS = [
  ['drawing', 'Same as drawing'], ['mm', 'mm'], ['cm', 'cm'], ['m', 'm'], ['in', 'inches'], ['ft', 'feet (decimal)'], ['ftin', "feet-inches (1'-2 3/4\")"],
];
const DISP_M = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048, ftin: 0.0254 };
const UNIT_LABEL = { 0: '', 1: 'in', 2: 'ft', 3: 'mi', 4: 'mm', 5: 'cm', 6: 'm', 7: 'km', 10: 'yd', 14: 'dm' };

export class Units {
  constructor() { this.drawing = 0; this.display = 'drawing'; this.decimals = 2; this.fraction = 16; }
  // factor drawing-unit -> display-unit, and label
  _lin() {
    if (this.display === 'drawing' || !TO_METERS[this.drawing]) return { f: 1, label: UNIT_LABEL[this.drawing] ?? '', ftin: false };
    return { f: TO_METERS[this.drawing] / DISP_M[this.display], label: this.display === 'ftin' ? '' : this.display, ftin: this.display === 'ftin' };
  }
  len(v) {
    if (v == null || !isFinite(v)) return '–';
    const { f, label, ftin } = this._lin();
    const x = v * f;
    if (ftin) return feetInches(x, this.fraction);
    return fmtNum(x, this.decimals) + (label ? ' ' + label : '');
  }
  area(v) {
    if (v == null || !isFinite(v)) return '–';
    const { f, label, ftin } = this._lin();
    // large metric areas read better in m², imperial in ft²
    let a = v * f * f, l = label;
    if ((l === 'mm' || l === 'cm') && TO_METERS[this.drawing]) { const k = TO_METERS[this.drawing]; a = v * k * k; l = 'm'; }
    if (ftin || l === 'in') { const k = (TO_METERS[this.drawing] || 0.0254) / 0.3048; a = v * k * k; l = 'ft'; }
    return fmtNum(a, Math.max(2, this.decimals)) + (l ? ' ' + l + '²' : ' sq units');
  }
  angle(rad) {
    if (rad == null || !isFinite(rad)) return '–';
    let d = rad * 180 / Math.PI;
    return fmtNum(d, 2) + '°';
  }
}
export function fmtNum(x, dec) {
  return x.toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });
}
export function feetInches(inches, den = 16) {
  const neg = inches < 0; inches = Math.abs(inches);
  let ft = Math.floor(inches / 12);
  let rem = inches - ft * 12;
  let whole = Math.floor(rem);
  let num = Math.round((rem - whole) * den);
  if (num === den) { whole++; num = 0; }
  if (whole === 12) { ft++; whole = 0; }
  let frac = '';
  if (num) { let n = num, d = den; while (n % 2 === 0 && d > 1) { n /= 2; d /= 2; } frac = ` ${n}/${d}`; }
  return `${neg ? '-' : ''}${ft}'-${whole}${frac}"`;
}

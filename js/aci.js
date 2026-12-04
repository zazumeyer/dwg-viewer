// AutoCAD Color Index (ACI) -> 0xRRGGBB
const ACI = new Array(256).fill(0xffffff);
const base = [0x000000, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff, 0x808080, 0xc0c0c0];
for (let i = 0; i < 10; i++) ACI[i] = base[i];
// 10..249: 24 hues x 10 shades. Each shade has a max channel value V and a min value m.
const shades = [[255, 0], [255, 127], [165, 0], [165, 82], [127, 0], [127, 63], [76, 0], [76, 38], [38, 0], [38, 19]];
for (let i = 10; i < 250; i++) {
  const hue = (Math.floor(i / 10) - 1) * 15;
  const [V, m] = shades[i % 10];
  const ch = (deg) => {
    // value of a channel whose peak is at `deg`
    let d = Math.abs(((hue - deg + 540) % 360) - 180);
    if (d <= 60) return V;
    if (d >= 120) return m;
    return Math.floor(m + (V - m) * (120 - d) / 60);
  };
  ACI[i] = (ch(0) << 16) | (ch(120) << 8) | ch(240);
}
const grays = [51, 91, 132, 173, 214, 255];
for (let i = 0; i < 6; i++) ACI[250 + i] = grays[i] * 0x010101;

export const aciToRgb = (i) => ACI[Math.max(0, Math.min(255, i | 0))];

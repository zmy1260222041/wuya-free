import { Camera } from './camera.js';
import { makeInk } from './board.js';
import { makeText } from './text.js';

/** 示例画板：一张有真实跳步的小导图，“大气分子”里还藏着两层更深的细节 */
export function demoObjects() {
  const c = new Camera({ w: 0, h: 0 }), out = []; let z = 1; const add = o => { o.z = z++; out.push(o); return o; };
  const T = (cam, x, y, t, o = {}) => add(makeText(cam.world(x, y), 1 / cam.z, t, { c: 'ink', fs: 26, w: 420, ...o }));
  const wob = (P, r = 2) => { const q = []; P.forEach(([x, y], i) => { const t = i / Math.max(1, P.length - 1); q.push(x - P[0][0], y - P[0][1], r * (0.8 + 0.35 * Math.sin(Math.PI * t))); }); return Float32Array.from(q); };
  const line = (cam, a, b, bow = 0.12, col = 'ink') => {
    const mx = (a[0] + b[0]) / 2 - (b[1] - a[1]) * bow, my = (a[1] + b[1]) / 2 + (b[0] - a[0]) * bow, P = []; for (let i = 0; i <= 12; i++) { const t = i / 12, u = 1 - t; P.push([u * u * a[0] + 2 * u * t * mx + t * t * b[0], u * u * a[1] + 2 * u * t * my + t * t * b[1]]); }
    add(makeInk(cam.world(...a), 1 / cam.z, wob(P), col));
    const an = Math.atan2(b[1] - my, b[0] - mx), h = d => [b[0] - Math.cos(an + d) * 15, b[1] - Math.sin(an + d) * 15]; add(makeInk(cam.world(...h(0.5)), 1 / cam.z, wob([h(0.5), b, h(-0.5)]), col));
  };
  const ring = (cam, x, y, rx, ry, col = 'ink') => { const P = []; for (let i = 0; i <= 44; i++) { const t = -2 + 6.6 * i / 44, g = 1 + 0.03 * Math.sin(t * 2) + 0.03 * i / 44; P.push([x + rx * g * Math.cos(t), y + ry * g * Math.sin(t)]); } add(makeInk(cam.world(...P[0]), 1 / cam.z, wob(P, 2.2), col)); };

  T(c, -118, -23, '天空是蓝的', { fs: 46 }); ring(c, 0, 10, 172, 66, 'blue');
  T(c, -560, -250, '阳光是各色光混合'); T(c, -560, 20, '大气分子'); T(c, -240, -250, '瑞利散射');
  T(c, 330, -170, '眼睛对蓝光敏感'); T(c, 310, 180, '日落时天是红的'); T(c, -330, 210, '天空其实有紫光');
  line(c, [-340, -228], [-256, -230], 0.06); line(c, [-435, 24], [-250, -198], -0.14); line(c, [-165, -200], [-78, -66], 0.1);
  line(c, [320, -138], [170, -30], 0.08); line(c, [140, 62], [300, 184], 0.1); line(c, [-210, 200], [-116, 74], 0.12);

  const d = new Camera({ ...c.world(-508, 74), z: 160, w: 0, h: 0 });   // “大气分子”下方，放大 160 倍
  T(d, -300, -150, '氮气 N₂ 约 78%'); T(d, 60, -150, '氧气 O₂ 约 21%'); T(d, -120, 60, '分子直径约 0.3 纳米'); ring(d, 0, 78, 170, 48, 'green');
  line(d, [-190, -100], [-90, 22], 0.1); line(d, [150, -100], [80, 22], -0.1);
  const e = new Camera({ ...d.world(0, 150), z: 160 * 260, w: 0, h: 0 }); // 再深一层
  T(e, -290, -60, '可见光波长 380–750 纳米\n比分子大一千多倍', { w: 600 }); T(e, -290, 70, '所以是瑞利散射，不是米氏散射', { c: 'blue', w: 600 });
  line(e, [-60, 28], [-60, 66], 0);
  return out;
}

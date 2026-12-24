import { Camera } from './camera.js';
import { makeInk } from './board.js';
import { makeText } from './text.js';

/** 第一次打开时的示例。gap：图上那处跳步，先记好，一开对话就有得问，不用等它看图 */
export const DEMO = {
  name: '示例：什么是第一性原理', tip: '示例图：双指放大“造电池”下的圈，里面还有两层',
  gap: {
    kind: 'leap', labels: ['不能再拆的事实', '新的做法'], sure: 1, derivable: true,
    ask: '手里只有「不能再拆的事实」，你会怎么一步步走到「新的做法」？', hint: '要是从来没人造过电池，手里只有一堆原料和它们的价钱，你会怎么做？',
    answer: '拿这些事实当起点，自己一步一步重新往上推：每一步都要有理由，不能只说“大家都这么做”。拆开只是一半，推出来才算完。', keys: ['往上推', '重新推', '从头推', '重新组合', '推出来'],
    ok: '说到要用这些事实自己重新推理、重新组合出做法，不是拆完就算，也不是套用现成的做法',
  },
};
/** 示例画板：一张有真实跳步的小导图，“造电池”里还藏着两层更深的细节 */
export function demoObjects() {
  const c = new Camera({ w: 0, h: 0 }), out = []; let z = 1; const add = o => { o.z = z++; o.id = 'ex' + o.z; out.push(o); return o; };      // 编号固定：两个窗口同时放进来也只有一份，以后也认得出是这张
  const T = (cam, x, y, t, o = {}) => add(makeText(cam.world(x, y), 1 / cam.z, t, { c: 'ink', fs: 26, w: 420, ...o }));
  const wob = (P, r = 2) => { const q = []; P.forEach(([x, y], i) => { const t = i / Math.max(1, P.length - 1); q.push(x - P[0][0], y - P[0][1], r * (0.8 + 0.35 * Math.sin(Math.PI * t))); }); return Float32Array.from(q); };
  const line = (cam, a, b, bow = 0.12, col = 'ink') => {
    const mx = (a[0] + b[0]) / 2 - (b[1] - a[1]) * bow, my = (a[1] + b[1]) / 2 + (b[0] - a[0]) * bow, P = []; for (let i = 0; i <= 12; i++) { const t = i / 12, u = 1 - t; P.push([u * u * a[0] + 2 * u * t * mx + t * t * b[0], u * u * a[1] + 2 * u * t * my + t * t * b[1]]); }
    add(makeInk(cam.world(...a), 1 / cam.z, wob(P), col));
    const an = Math.atan2(b[1] - my, b[0] - mx), h = d => [b[0] - Math.cos(an + d) * 15, b[1] - Math.sin(an + d) * 15]; add(makeInk(cam.world(...h(0.5)), 1 / cam.z, wob([h(0.5), b, h(-0.5)]), col));
  };
  const ring = (cam, x, y, rx, ry, col = 'ink') => { const P = []; for (let i = 0; i <= 44; i++) { const t = -2 + 6.6 * i / 44, g = 1 + 0.03 * Math.sin(t * 2) + 0.03 * i / 44; P.push([x + rx * g * Math.cos(t), y + ry * g * Math.sin(t)]); } add(makeInk(cam.world(...P[0]), 1 / cam.z, wob(P, 2.2), col)); };

  T(c, -118, -23, '第一性原理', { fs: 46 }); ring(c, 0, 10, 172, 66, 'blue');
  T(c, -540, -250, '一直问为什么'); T(c, -240, -250, '不能再拆的事实'); T(c, 330, -170, '不照着别人做');
  T(c, -560, 20, '例子：造电池'); T(c, 330, 40, '新的做法'); T(c, -330, 160, '代价：很费脑子');
  line(c, [-374, -228], [-256, -230], 0.06); line(c, [-150, -200], [-78, -66], 0.1); line(c, [320, -138], [170, -30], 0.08);
  line(c, [-392, 40], [-192, 16], -0.08); line(c, [186, 34], [316, 56], -0.08); line(c, [-116, 74], [-200, 150], -0.12);

  const d = new Camera({ ...c.world(-482, 74), z: 160, w: 0, h: 0 });   // “例子：造电池”下方，放大 160 倍
  T(d, -160, -225, '马斯克当年算过：能存一度电的电池', { fs: 20 }); T(d, -310, -150, '电池组卖 600 美元'); T(d, 80, -150, '原料只要 80 美元'); T(d, -91, 60, '差的钱花在哪？'); ring(d, 0, 78, 150, 48, 'green');
  line(d, [-190, -100], [-90, 22], 0.1); line(d, [170, -100], [80, 22], -0.1);
  const e = new Camera({ ...d.world(0, 150), z: 160 * 260, w: 0, h: 0 }); // 再深一层
  T(e, -290, -60, '钴、镍、铝、碳、隔膜、外壳等\n按市场价加起来，才 80 美元', { w: 600 }); T(e, -290, 70, '贵的不是原料，是做法', { c: 'blue', w: 600 });
  line(e, [-160, 28], [-160, 66], 0);
  return out;
}

/** 是不是以前那张示例（天空为什么是蓝的），而且一笔都没动过 */
export const OLD = '示例：天空为什么是蓝的';
export function untouched(L) {
  let h = L.length; for (const c of L.map(o => [o.c, o.text || [o.pts.length, ...[0, 1, -3, -2].map(i => Math.round(o.pts.at(i)))], ...[o.x, o.y, o.s].map(v => v.toPrecision(9)), o.r].join()).sort().join('|')) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0 === 2035788731;
}

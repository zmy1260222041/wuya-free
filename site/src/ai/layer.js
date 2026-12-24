// 导师在图上的指向：临时的圈、小青点、展示时的箭头。它浮在图上面，不属于图；字不写在这里，都在屏幕那一行里。
import { Camera, screenBox } from '../camera.js';
import { ddAdd, ddSub } from '../dd.js';
import { inkBox } from '../ink.js';
import { uid } from '../board.js';
import { paint } from '../render.js';

const ease = t => 1 - (1 - t) ** 2;
const ink = (w, s, pts) => { const f = Float32Array.from(pts); return { id: uid(), k: 'ink', x: w.x, xl: w.xl, y: w.y, yl: w.yl, s, r: 0, z: 0, c: 'cue', ai: 1, pts: f, bb: inkBox(f) }; };
/** 折线 → 带起收笔的笔迹 */
const brush = (P, r = 1.7) => P.flatMap(([x, y], i) => { const t = i / Math.max(1, P.length - 1); return [x, y, r * (0.75 + 0.45 * Math.sin(Math.PI * Math.min(1, t * 1.25)) - 0.35 * Math.max(0, t - 0.8) * 2)]; });

export class Layer {
  constructor(board, cam, rnd) { Object.assign(this, { board, cam, rnd }); this.marks = []; this.off = false; /* 对话关着：图上什么指向都不画 */ this.onChange = () => {}; this.still = matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
  now() { return performance.now(); }
  add(m) { m.id ||= uid(); m.t0 = this.now(); this.marks.push(m); this.rnd.touch(true); this.onChange(); return m; }
  drop(m) { const i = this.marks.indexOf(m); if (i >= 0) { this.marks.splice(i, 1); this.rnd.touch(true); this.onChange(); } }
  clear(f = () => true) { this.marks = this.marks.filter(m => !f(m)); this.rnd.touch(true); this.onChange(); }
  onScreen(n, c = this.cam) { return Math.abs(c.sx(n.x, n.xl) - c.w / 2) < c.w / 2 + n.hw * c.z && Math.abs(c.sy(n.y, n.yl) - c.h / 2) < c.h / 2 + n.hh * c.z; }
  /** 写字的比例：节点在屏幕上看得清就按当前屏幕字号写，否则按节点自己的比例写。
   *  正放大了在节点里面写细节时也按屏幕字号，不然一个圈能盖住整个屏幕。cam：要是画面正要飞走，就按落地时的画面算 */
  scaleFor(n, cam = this.cam) { const k = n.s * cam.z; return k > 0.35 && (k < 2.8 || this.onScreen(n, cam)) ? 1 / cam.z : n.s; }
  local(n, s) { return { hw: n.hw / s, hh: n.hh / s }; }

  ring(n, s = this.scaleFor(n)) {
    const { hw, hh } = this.local(n, s), rx = hw * 1.12 + 13, ry = hh * 1.18 + 11, e = 2.5, P = [], a0 = -2.3, N = 46;
    for (let i = 0; i <= N; i++) { const t = a0 + (Math.PI * 2 + 0.38) * i / N, c = Math.cos(t), q = Math.sin(t), g = 1 + 0.022 * Math.sin(t * 2 + 1) + 0.035 * i / N; P.push([Math.sign(c) * Math.abs(c) ** (2 / e) * rx * g, Math.sign(q) * Math.abs(q) ** (2 / e) * ry * g]); }
    return ink(n, s, brush(P, 1.8));
  }
  /** 从 a 到 b 的箭头，走连线外侧：从 a 那个圈的上沿拱到 b 那个圈的上沿（上下摆的走右侧），不压在他自己画的线上 */
  arrow(a, b, s) {
    const dx = ddSub(b.x, b.xl, a.x, a.xl) / s, dy = ddSub(b.y, b.yl, a.y, a.yl) / s, D = Math.hypot(dx, dy) || 1, ux = dx / D, uy = dy / D; let nx = uy, ny = -ux; if (Math.abs(ux) < .35 ? nx < 0 : ny > 0) { nx = -nx; ny = -ny; }
    const e = 2.5, edge = n => { const { hw, hh } = this.local(n, s); return 1 / ((Math.abs(nx) / (hw * 1.12 + 13)) ** e + (Math.abs(ny) / (hh * 1.18 + 11)) ** e) ** (1 / e); }, k = Math.min(10, D * .15), ra = edge(a) + 5, rb = edge(b) + 8;
    const x0 = nx * ra + ux * k, y0 = ny * ra + uy * k, x1 = dx + nx * rb - ux * k, y1 = dy + ny * rb - uy * k, bow = Math.min(64, Math.max(26, Math.hypot(x1 - x0, y1 - y0) * .16)) * 2, mx = (x0 + x1) / 2 + nx * bow, my = (y0 + y1) / 2 + ny * bow, P = [];
    for (let i = 0; i <= 22; i++) { const t = i / 22, u = 1 - t; P.push([u * u * x0 + 2 * u * t * mx + t * t * x1, u * u * y0 + 2 * u * t * my + t * t * y1]); }
    const an = Math.atan2(y1 - my, x1 - mx), h = d => [x1 - Math.cos(an + d) * 13, y1 - Math.sin(an + d) * 13]; return [ink(a, s, brush(P, 1.9)), ink(a, s, brush([h(.5), [x1, y1], h(-.5)], 1.8))];
  }
  /** 把物体编排成先后书写的动画 */
  static seq(objs, t = 0) {
    return objs.map(o => { const n = 160 + Math.min(700, o.pts.length * 4), p = { o, at: t, dur: n }; t += n * (objs.length > 6 ? 0.18 : 0.8); return p; });
  }
  state(m, now) {
    if (m.ttl) { const left = m.t0 + m.ttl - now; if (left <= 0) return 0; return Math.min(1, left / 600); }
    return 1;
  }
  _part(ctx, p, m, cam, dpr, dark, now) {
    const t = this.still ? 1 : Math.max(0, Math.min(1, (now - m.t0 - p.at) / p.dur)); if (t <= 0) return true;
    if (t >= 1) paint(ctx, p.o, cam, dpr, dark);
    else { const n = p.o.pts.length / 3, c = Math.max(2, Math.ceil(n * ease(t))); paint(ctx, { ...p.o, pts: p.o.pts.subarray(0, c * 3), _path: null, _lv: null }, cam, dpr, dark); }
    return t < 1;
  }
  /** 返回是否仍在动画中 */
  draw(ctx) {
    if (this.off) return false;
    const now = this.now(), d = this.rnd.dpr; let busy = false; const dead = [];
    for (const m of this.marks) {
      const a = this.state(m, now); if (!a) { dead.push(m); continue; }
      ctx.globalAlpha = m.dim ? a * 0.45 : a;
      for (const p of m.parts) { const b = screenBox(p.o, this.cam); if (b[2] < 0 || b[0] > this.cam.w || b[3] < 0 || b[1] > this.cam.h) { if (now < m.t0 + p.at + p.dur) busy = true; continue; } if (this._part(ctx, p, m, this.cam, d, this.rnd.dark, now)) busy = true; }
      if (m.p) this._dot(ctx, m, d); if (m.ttl) { const left = m.t0 + m.ttl - now - 620; if (left <= 0) busy = true; else if (!busy) { clearTimeout(this.wake); this.wake = setTimeout(() => this.rnd.touch(true), left); } }      // 停在那儿的圈不用一直重画，到快消失时再画
    }
    ctx.globalAlpha = 1; ctx.setTransform(d, 0, 0, d, 0, 0);
    for (const m of dead) this.drop(m);
    return busy;
  }
  /** 问过的地方，标在节点右上角外面：先放下的是个小问号，讲过的是个小点。怎么缩放都是这么大 */
  _at(m) { return [this.cam.sx(m.p.x, m.p.xl) + 9 + m.p.i * 17, this.cam.sy(m.p.y, m.p.yl) - 6]; }
  _dot(ctx, m, d) {
    const [x, y] = this._at(m); if (x < -12 || y < -12 || x > this.cam.w + 12 || y > this.cam.h + 12) return; const dark = this.rnd.dark, cue = dark ? '#7cc4bf' : '#2f7371', paper = dark ? '#171715' : '#fdfdfb';
    ctx.setTransform(d, 0, 0, d, 0, 0); ctx.fillStyle = cue; ctx.strokeStyle = paper; ctx.lineJoin = 'round'; ctx.lineWidth = 5; if (m.told) { ctx.beginPath(); ctx.arc(x, y, 3.5, 0, 7); ctx.stroke(); ctx.fill(); return; }
    ctx.font = '700 20px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.strokeText('?', x, y); ctx.fillText('?', x, y);
  }
  /** 点到了哪个标记 */
  at(x, y, pad = 22) { if (this.off) return null; let best = null, d = pad; for (const m of this.marks) if (m.p) { const [u, v] = this._at(m), e = Math.hypot(u - x, v - y); if (e <= d) { d = e; best = m; } } return best; }
}

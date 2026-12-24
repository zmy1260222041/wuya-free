import { objView, screenBox } from './camera.js';
import { drawInk } from './ink.js';
import { drawText, legible } from './text.js';
import { ddFrac } from './dd.js';

/** 颜色键 → 明/暗纸面下的实际颜色。cue 只给 AI 用来指位置：刻意不用红色，指出来不等于判错。 */
export const INKS = {
  ink: ['#1b1a18', '#ece7db'], blue: ['#1f4e9c', '#8db4f2'], green: ['#2c6e49', '#86c79d'],
  ochre: ['#a8691b', '#dfae62'], violet: ['#6d3b87', '#c39ddb'], grey: ['#8a8780', '#8f8b82'],
  cue: ['#3a8583', '#7cc4bf'],
};
export const PAPER = ['#fdfdfb', '#171715'];
const DOT = ['90,84,72', '215,205,185'];

export function colorOf(o, dark) {
  return (INKS[o.c] || INKS.ink)[dark ? 1 : 0];
}

/** 把物体画到任意画布（主画面、缓存、AI 快照共用） */
export function paint(ctx, o, cam, dpr, dark, reveal) {
  const v = objView(o, cam);
  if (o.k === 'ink') drawInk(ctx, o, v, cam.w, cam.h, colorOf(o, dark), dpr);
  else drawText(ctx, o, v, colorOf(o, dark), dpr, reveal);
}

const hitRect = (b, r) => b[2] >= r[0] && b[0] <= r[2] && b[3] >= r[1] && b[1] <= r[3];
const TINY = 2.2, DEEP = 0.06;
/** 是不是只画成“深处有内容”的标记（圆圈）：在深得多的倍数下写的，缩到这里连一个字都看不清。
 *  光看尺寸小不算：小数点、句号、字里的短笔画本来就小，要照常画。b 是它的 screenBox */
export function deep(o, b, cam) {
  const k = o.s * cam.z; if (o.k === 'text') return k < 1 && !legible(o, k);
  return k < DEEP && b[2] - b[0] < TINY && b[3] - b[1] < TINY;
}
const SYNC_PTS = 9000; // 可见点数低于此值时每帧直接重绘

const mk = () => document.createElement('canvas');

/**
 * 画面 = 纸 + 网格 + base 缓存（按 baseCam 渲染的一屏墨迹）。
 * 相机一动先把缓存变换过去立刻出图，同时分帧重绘清晰版本；内容少时直接同步重绘。
 */
export class Renderer {
  constructor({ view, fx, live }, board, cam) {
    this.view = view; this.fx = fx; this.live = live;
    this.board = board; this.cam = cam; this.dark = false;
    this.vx = view.getContext('2d', { alpha: false }); this.fxx = fx.getContext('2d'); this.lx = live.getContext('2d', { desynchronized: true });
    this.base = mk(); this.back = mk(); this.wide = mk();
    this.bx = this.base.getContext('2d'); this.kx = this.back.getContext('2d'); this.wx = this.wide.getContext('2d');
    this.baseCam = null; this.baseRev = -1; this.wideCam = null; this.wideRev = -1; this.rev = 0;
    this.job = null; this.wjob = null; this.beacons = []; this.hidden = null;
    this.onFx = () => {}; this.onFrame = () => {}; this.waiters = [];
    this.raf = 0; this.dirty = true; this.fxDirty = true; this.lastMove = 0; this.stats = { sync: 0, job: 0 };
    board.on(e => this.changed(e));
  }
  resize(w, h, dpr) {
    this.dpr = dpr; this.cam.w = w; this.cam.h = h;
    for (const c of [this.view, this.fx, this.live, this.base, this.back]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    for (const c of [this.view, this.fx, this.live]) { c.style.width = w + 'px'; c.style.height = h + 'px'; }
    this.wide.width = Math.round(w * 1.5); this.wide.height = Math.round(h * 1.5); // 3 倍范围，0.5 倍精度
    this.baseCam = null; this.wideCam = null; this.job = null; this.wjob = null; this.touch();
  }
  setDark(d) { if (d === this.dark) return; this.dark = d; this.bump(); }
  /** 请求一帧 */
  touch(fxOnly) { if (fxOnly) this.fxDirty = true; else this.dirty = this.fxDirty = true; if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.frame(); }); }
  /** 内容整体失效 */
  bump() { this.rev++; this.touch(); }

  changed({ type, op }) {
    const cam = this.baseCam, fresh = cam && this.baseRev === this.rev && !this.job;
    this.rev++;
    if (type === 'load' || !fresh || !cam.same(this.cam) || this.hidden) { this.touch(); return; }
    const top = this.board.objs.length - op.add.length;
    if (!op.del.length && !op.upd.length && op.add.every(o => this.board.objs.indexOf(o, Math.max(0, top)) >= 0)) {
      for (const o of op.add) this._paint(this.bx, o, cam);
      if (this.wideCam && this.wideRev === this.rev - 1) { for (const o of op.add) paint(this.wx, o, this.wideCam, 0.5, this.dark); this.wideRev = this.rev; }
      this.baseRev = this.rev; this.touch(); return;
    }
    // 局部重绘
    const R = [Infinity, Infinity, -Infinity, -Infinity];
    const grow = o => { const b = screenBox(o, cam); R[0] = Math.min(R[0], b[0]); R[1] = Math.min(R[1], b[1]); R[2] = Math.max(R[2], b[2]); R[3] = Math.max(R[3], b[3]); };
    for (const o of op.del) grow(o); for (const o of op.add) grow(o);
    for (const u of op.upd) { const o = this.board.map.get(u.id); if (o) { grow({ ...o, ...u.a }); grow(o); } }
    const r = [Math.max(0, Math.floor(R[0] - 2)), Math.max(0, Math.floor(R[1] - 2)), Math.min(cam.w, Math.ceil(R[2] + 2)), Math.min(cam.h, Math.ceil(R[3] + 2))];
    if (r[2] <= r[0] || r[3] <= r[1]) { this.baseRev = this.rev; this.touch(); return; }
    const L = []; let pts = 0;
    for (const o of this.board.objs) { const b = screenBox(o, cam); if (hitRect(b, r)) { L.push(o); pts += o.pts ? o.pts.length / 3 : 20; } }
    if (pts > SYNC_PTS * 2) { this.touch(); return; }
    const c = this.bx, d = this.dpr;
    c.save(); c.setTransform(d, 0, 0, d, 0, 0); c.beginPath(); c.rect(r[0], r[1], r[2] - r[0], r[3] - r[1]); c.clip(); c.clearRect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
    for (const o of L) this._paint(c, o, cam);
    c.restore();
    this.baseRev = this.rev; this.touch();
  }
  _paint(ctx, o, cam) {
    const b = screenBox(o, cam);
    if (deep(o, b, cam)) return false;
    paint(ctx, o, cam, this.dpr, this.dark); return true;
  }
  visible(cam) {
    const r = [0, 0, cam.w, cam.h], L = [], tiny = []; let pts = 0;
    for (const o of this.board.objs) {
      if (this.hidden?.has(o.id)) continue;
      const b = screenBox(o, cam); if (!hitRect(b, r)) continue;
      if (deep(o, b, cam)) { tiny.push([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]); continue; }
      L.push(o); pts += o.pts ? o.pts.length / 3 : 20;
    }
    return { L, tiny, pts };
  }
  static beacons(tiny) {
    const m = new Map();
    for (const [x, y] of tiny) { const k = Math.round(x / 30) + ',' + Math.round(y / 30), e = m.get(k); if (e) { e.x += x; e.y += y; e.n++; } else m.set(k, { x, y, n: 1 }); }
    return [...m.values()].map(e => ({ x: e.x / e.n, y: e.y / e.n, n: e.n }));
  }

  _ensureBase(now) {
    const cam = this.cam;
    if (this.baseCam && this.baseCam.same(cam) && this.baseRev === this.rev) { this.job = null; return; }
    if (this.job && this.job.rev !== this.rev) this.job = null;
    const vis = this.job ? null : this.visible(cam);
    if (vis && vis.pts <= SYNC_PTS) {
      const c = this.bx; c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.base.width, this.base.height);
      for (const o of vis.L) paint(c, o, cam, this.dpr, this.dark);
      this.beacons = Renderer.beacons(vis.tiny); this.baseCam = cam.clone(); this.baseRev = this.rev; this.stats.sync++; return;
    }
    if (!this.job) {
      const c = this.kx; c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.back.width, this.back.height);
      this.job = { cam: cam.clone(), rev: this.rev, L: vis.L, tiny: vis.tiny, i: 0 };
    }
    const J = this.job, end = now + (now - this.lastMove < 120 ? 5 : 10); let pts = 0;
    while (J.i < J.L.length) {
      const o = J.L[J.i++]; paint(this.kx, o, J.cam, this.dpr, this.dark);
      pts += o.pts ? o.pts.length / 3 : 20;
      if (pts > SYNC_PTS || ((J.i & 7) === 0 && performance.now() > end)) break;
    }
    if (J.i >= J.L.length) {
      [this.base, this.back] = [this.back, this.base]; [this.bx, this.kx] = [this.kx, this.bx];
      this.baseCam = J.cam; this.baseRev = J.rev; this.beacons = Renderer.beacons(J.tiny); this.job = null; this.stats.job++;
    }
    if (!(this.baseCam.same(cam) && this.baseRev === this.rev)) this.touch();
  }
  _ensureWide(now) {
    const c = this.cam, W = this.wideCam;
    const ok = W && this.wideRev === this.rev && W.z / c.z > 0.7 && W.z / c.z < 1.5 && Math.abs(W.sx(c.x, c.xl) - W.w / 2) < c.w * 0.5 && Math.abs(W.sy(c.y, c.yl) - W.h / 2) < c.h * 0.5;
    if (ok) { this.wjob = null; return; }
    if (this.wjob && this.wjob.rev !== this.rev) this.wjob = null;
    if (now - this.lastMove < 220) { this.wt ||= setTimeout(() => { this.wt = 0; this.touch(); }, 240); return; }
    if (!this.wjob) {
      const cam = c.clone(); cam.w = c.w * 3; cam.h = c.h * 3;
      this.wx.setTransform(1, 0, 0, 1, 0, 0); this.wx.clearRect(0, 0, this.wide.width, this.wide.height); this.wideCam = null;
      this.wjob = { cam, rev: this.rev, L: this.visible(cam).L, i: 0 };
    }
    const J = this.wjob, end = now + 6;
    while (J.i < J.L.length) { paint(this.wx, J.L[J.i++], J.cam, 0.5, this.dark); if ((J.i & 7) === 0 && performance.now() > end) break; }
    if (J.i >= J.L.length) { this.wideCam = J.cam; this.wideRev = J.rev; this.wjob = null; } else this.touch();
  }
  _blit(ctx, img, ic, res) {
    const c = this.cam, k = c.z / ic.z, d = this.dpr;
    const x = c.sx(ic.x, ic.xl) - ic.w / 2 * k, y = c.sy(ic.y, ic.yl) - ic.h / 2 * k;
    if (k > 1e4 || k < 1e-4 || Math.abs(x) > 1e7 || Math.abs(y) > 1e7) return null;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    if (k === 1 && res === d) ctx.setTransform(1, 0, 0, 1, Math.round(x * d), Math.round(y * d)), ctx.drawImage(img, 0, 0);
    else ctx.drawImage(img, x, y, ic.w * k, ic.h * k);
    return [x, y, ic.w * k, ic.h * k];
  }
  frame() {
    const now = performance.now();
    if (this.dirty) {
      this.dirty = false;
      this._ensureBase(now);
      const c = this.vx, d = this.dpr, cam = this.cam;
      c.setTransform(d, 0, 0, d, 0, 0); c.fillStyle = PAPER[this.dark ? 1 : 0]; c.fillRect(0, 0, cam.w, cam.h);
      this._grid(c, cam);
      const B = this.baseCam;
      if (B) {
        const k = cam.z / B.z, x = cam.sx(B.x, B.xl) - B.w / 2 * k, y = cam.sy(B.y, B.yl) - B.h / 2 * k;
        if (this.wideCam && (x > 1 || y > 1 || x + B.w * k < cam.w - 1 || y + B.h * k < cam.h - 1)) {
          c.save(); c.setTransform(d, 0, 0, d, 0, 0); c.beginPath(); c.rect(0, 0, cam.w, cam.h);
          if (Math.abs(x) < 1e7 && Math.abs(y) < 1e7) c.rect(x, y, B.w * k, B.h * k);
          c.clip('evenodd'); this._blit(c, this.wide, this.wideCam, 0.5); c.restore();
        }
        this._blit(c, this.base, B, d);
        this._beacons(c, B, k, x, y);
      }
      this._ensureWide(now);
      if (this.baseRev === this.rev && B && this.baseCam.same(cam)) for (const f of this.waiters.splice(0)) f();
      this.onFrame(now);
    }
    if (this.fxDirty) {
      this.fxDirty = false; const c = this.fxx;
      c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.fx.width, this.fx.height); c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      if (this.onFx(c, now)) this.touch(true);
    }
  }
  /** 下一次 base 与当前相机/内容完全一致后回调 */
  whenFresh(f) { this.waiters.push(f); this.touch(); }

  _beacons(c, B, k, x, y) {
    if (!this.beacons.length) return;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.strokeStyle = c.fillStyle = `rgba(${DOT[this.dark ? 1 : 0]},.75)`; c.lineWidth = 1.2;
    for (const b of this.beacons) {
      const X = x + b.x * k, Y = y + b.y * k, r = Math.min(9, 4 + Math.log2(b.n + 1) * 0.7);
      c.beginPath(); c.arc(X, Y, 1.7, 0, 7); c.fill(); c.beginPath(); c.arc(X, Y, r, 0, 7); c.stroke();
    }
  }
  /** 无限网格：间距取 4 的幂，细一级随缩放淡入淡出，放到多深都有尺度感 */
  _grid(c, cam) {
    const e = Math.ceil(Math.log2(22 / cam.z) / 2) * 2, rgb = DOT[this.dark ? 1 : 0];
    for (const [q, coarse] of [[e, 0], [e + 2, 1]]) {
      const S = 2 ** q, px = S * cam.z, a = coarse ? 0.42 : 0.42 * Math.min(1, Math.max(0, (px - 22) / 50));
      if (a < 0.02) continue;
      const wx = cam.world(0, 0), ox = -ddFrac(wx.x, wx.xl, S) * px, oy = -ddFrac(wx.y, wx.yl, S) * px, r = coarse ? 1.1 : 0.9;
      c.beginPath();
      for (let y = oy; y < cam.h + r; y += px) for (let x = ox; x < cam.w + r; x += px) c.rect(x - r, y - r, r * 2, r * 2);
      c.fillStyle = `rgba(${rgb},${a})`; c.fill();
    }
  }
}

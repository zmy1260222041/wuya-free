import { ddAdd, ddSub } from './dd.js';
import { objView, screenBox } from './camera.js';
import { cutInk, distSeg, drawInk, flatten, simplify, steady, inkPath } from './ink.js';
import { makeInk, uid } from './board.js';
import { INKS, PAPER, deep, paint } from './render.js';
import { legible } from './text.js';

/** 屏幕点 → 物体局部坐标 */
export function toLocal(v, x, y) { const k2 = v.k * v.k, dx = x - v.tx, dy = y - v.ty; return [(dx * v.a + dy * v.b) / k2, (dy * v.a - dx * v.b) / k2]; }

/** 点命中：返回最上层、离 (x,y) 不超过 pad 像素的物体。屏幕上没画出来的不算，免得选中、删掉看不见的东西 */
export function hitTest(board, cam, x, y, pad = 12) {
  for (let i = board.objs.length - 1; i >= 0; i--) {
    const o = board.objs[i], b = screenBox(o, cam);
    if (x < b[0] - pad || x > b[2] + pad || y < b[1] - pad || y > b[3] + pad || deep(o, b, cam)) continue;
    const v = objView(o, cam); if (o.k === 'text') { if (legible(o, v.k)) return o; continue; }
    const [lx, ly] = toLocal(v, x, y), f = flatten(o.pts, Math.min(v.k, 16));
    if (f.length === 3) return o;
    for (let j = 3; j < f.length; j += 3) if (distSeg(lx, ly, f[j - 3], f[j - 2], f[j], f[j + 1]) < pad / v.k + f[j + 2]) return o;
  }
  return null;
}

export class Tools {
  constructor(board, cam, rnd, opt) {
    Object.assign(this, { board, cam, rnd, opt }); // opt: {tool,color,size,eraser,eraseWhole}
    this.cur = null; this.sel = null; this.hov = null; this.ghost = null;
    this.onSelect = () => {}; this.onStroke = () => {}; this.onTap = () => false; this.onPoke = () => {};
    board.on(e => { if (this.sel && (e.type === 'undo' || e.type === 'redo' || e.type === 'load' || e.op.del.length)) this.reselect(); });
  }
  /** 换工具从下一笔起生效：手上正画着、擦着的照常做完，不能因为另一只手点了一下就整笔丢掉 */
  set(k, v) { this.opt[k] = v; if (k === 'tool') { if (!/^(pen|eraser)$/.test(this.cur?.t)) this.cancel(); if (v !== 'lasso') this.clearSel(); } this.hov = null; this.rnd.touch(true); }

  down(p) {
    this.hov = null;
    if (this.sel) {
      const m = this.selHit(p.x, p.y);
      if (m) return this.beginXf(m, p);
      this.clearSel(); if (this.opt.tool !== 'lasso') return;
    }
    const T = this.opt.tool;
    if (T === 'pen') this.cur = { t: 'pen', o: this.cam.world(p.x, p.y), x0: p.x, y0: p.y, s: 1 / this.cam.z, color: this.opt.color, size: this.opt.size, pts: [0, 0, this.rad(p, 0, this.opt.size)], raw: p, sx: 0, sy: 0, dist: 0 };
    else if (T === 'eraser') { this.cur = { t: 'eraser', last: p, any: false }; this.erase(p, p); this.rnd.touch(true); }
    else this.cur = { t: 'lasso', L: [p.x, p.y] };
  }
  move(L, P) {
    const c = this.cur; if (!c) return;
    if (c.t === 'pen') { for (const p of L) this.addPt(c, p); this.drawLive(c, P); }
    else if (c.t === 'eraser') { for (const p of L) { if (Math.hypot(p.x - c.last.x, p.y - c.last.y) < 0.8) continue; this.erase(c.last, p); c.last = p; } this.rnd.touch(true); }
    else if (c.t === 'lasso') { for (const p of L) { const n = c.L.length; if (Math.hypot(p.x - c.L[n - 2], p.y - c.L[n - 1]) > 2) c.L.push(p.x, p.y); } this.rnd.touch(true); }
    else if (c.t === 'xf') this.moveXf(c, L[L.length - 1]);
  }
  up(p) {
    const c = this.cur; if (!c) return; this.cur = null;
    if (c.t === 'pen') {
      const tap = c.dist < 5 && Math.hypot(p.x - c.x0, p.y - c.y0) < 10;
      this.addPt(c, p, true); this.clearLive();         // 平滑后的笔尖总落后一点，抬笔时补到真正的位置
      if (tap && this.onTap(c.x0, c.y0, p.type)) return;
      if (c.dist < 2) for (let i = 2; i < c.pts.length; i += 3) c.pts[i] = Math.max(c.pts[i], c.size / 2);   // 点至少和笔一样粗：刚碰到纸时的压力很小，照着画会看不见
      const o = makeInk(c.o, c.s, simplify(steady(c.pts)), c.color, { z: this.board.topZ() });
      this.board.do({ add: [o] }); this.onStroke(o);
    } else if (c.t === 'eraser') { this.rnd.touch(true); if (c.any) this.onStroke(null); }
    else if (c.t === 'lasso') this.endLasso(c, p);
    else if (c.t === 'xf') this.endXf(c);
  }
  /** 画面要变了，手上这一笔先收好 */
  finish() { if (this.cur?.t === 'pen') this.up(this.cur.raw); }
  cancel() {
    const c = this.cur; this.cur = null; if (!c) return;
    if (c.t === 'pen') this.clearLive();
    if (c.t === 'eraser' && c.any) { this.board.undo(); this.board.redoS.pop(); }
    if (c.t === 'xf') { this.ghost = null; this.rnd.hidden = null; this.rnd.bump(); this.onSelect(this.sel); }
    this.rnd.touch(true);
  }
  hover(p) { this.hov = p; if (this.opt.tool === 'eraser') this.rnd.touch(true); }

  /* ---- 画笔 ---- */
  rad(p, v, size) {
    const b = size / 2;
    if (p.type === 'pen') return b * (0.4 + 1.05 * Math.pow(Math.min(1, p.p || 0.05), 0.75));
    return b * (1.12 - Math.min(0.5, v * 0.16));       // 手指/鼠标无压感：按速度变细
  }
  addPt(c, p, last) {
    const dt = Math.max(1, p.t - c.raw.t), v = Math.hypot(p.x - c.raw.x, p.y - c.raw.y) / dt;
    const a = last ? 1 : p.type === 'pen' ? 0.72 : 0.5;  // 轻度平滑，保住汉字的转折
    c.sx += (p.x - c.x0 - c.sx) * a; c.sy += (p.y - c.y0 - c.sy) * a; c.raw = p;
    const n = c.pts.length, d = Math.hypot(c.sx - c.pts[n - 3], c.sy - c.pts[n - 2]);
    if (d < 0.6 && (n === 3 || !last || !d)) { if (n === 3 && p.type === 'pen' && !last) c.pts[2] = Math.max(c.pts[2], this.rad(p, v, c.size)); return; }   // 还没动：停在原地按得越重，点越大
    c.dist += d;
    const r = last ? c.pts[n - 1] : c.pts[n - 1] + (this.rad(p, v, c.size) - c.pts[n - 1]) * (p.type === 'pen' ? 0.45 : 0.25);   // 抬笔事件的压力是 0，不能当真
    if (n === 3 && p.type === 'pen') c.pts[2] = r;
    c.pts.push(c.sx, c.sy, r);
  }
  drawLive(c, P) {
    const pts = c.pts.slice(), n = pts.length, r = pts[n - 1];
    pts.push(c.raw.x - c.x0, c.raw.y - c.y0, r); for (const p of P) pts.push(p.x - c.x0, p.y - c.y0, r * 0.9);
    const x = this.rnd.lx, d = this.rnd.dpr;
    this.clearLive();
    let b = c.box || [c.x0, c.y0, c.x0, c.y0];
    for (let i = Math.max(0, n - 60); i < pts.length; i += 3) { const X = pts[i] + c.x0, Y = pts[i + 1] + c.y0, m = pts[i + 2] + 8; b = [Math.min(b[0], X - m), Math.min(b[1], Y - m), Math.max(b[2], X + m), Math.max(b[3], Y + m)]; }
    c.box = b; this.liveBox = b;
    drawInk(x, { pts, r: 0 }, { tx: c.x0, ty: c.y0, a: 1, b: 0, k: 1 }, this.cam.w, this.cam.h, INKS[c.color][this.rnd.dark ? 1 : 0], d);
  }
  clearLive() { const b = this.liveBox; if (!b) return; const x = this.rnd.lx, d = this.rnd.dpr; x.setTransform(d, 0, 0, d, 0, 0); x.clearRect(b[0] - 4, b[1] - 4, b[2] - b[0] + 8, b[3] - b[1] + 8); this.liveBox = null; }

  /* ---- 橡皮 ---- */
  erase(a, b) {
    const R = this.opt.eraser / 2, x0 = Math.min(a.x, b.x) - R, x1 = Math.max(a.x, b.x) + R, y0 = Math.min(a.y, b.y) - R, y1 = Math.max(a.y, b.y) + R;
    const del = [], add = [];
    for (const o of this.board.objs) {
      const q = screenBox(o, this.cam);
      if (q[0] > x1 || q[2] < x0 || q[1] > y1 || q[3] < y0) continue;
      const v = objView(o, this.cam), [ax, ay] = toLocal(v, a.x, a.y), [bx, by] = toLocal(v, b.x, b.y);
      if (o.k === 'text') { const B = o.bb, inn = (x, y) => x > B[0] && x < B[2] && y > B[1] && y < B[3]; if (inn(ax, ay) || inn(bx, by)) del.push(o); continue; }
      const cut = cutInk(o.pts, ax, ay, bx, by, R / v.k);
      if (!cut) continue;
      del.push(o);
      if (!this.opt.eraseWhole) for (const pts of cut) add.push({ ...makeInk(o, o.s, pts, o.c), r: o.r, z: o.z, ...(o.ai ? { ai: 1 } : {}) });
    }
    if (del.length) { this.board.do({ del, add }, { merge: this.cur?.any }); if (this.cur) this.cur.any = true; }
  }

  /* ---- 套选 ---- */
  endLasso(c, p) {
    const L = c.L; let per = 0;
    for (let i = 2; i < L.length; i += 2) per += Math.hypot(L[i] - L[i - 2], L[i + 1] - L[i - 1]);
    if (per < 12) { if (!this.onTap(p.x, p.y, p.type)) { const o = hitTest(this.board, this.cam, p.x, p.y, 16); this.select(o ? [o] : []); } return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < L.length; i += 2) { x0 = Math.min(x0, L[i]); x1 = Math.max(x1, L[i]); y0 = Math.min(y0, L[i + 1]); y1 = Math.max(y1, L[i + 1]); }
    const inside = (x, y) => { let r = false; for (let i = 0, j = L.length - 2; i < L.length; j = i, i += 2) if ((L[i + 1] > y) !== (L[j + 1] > y) && x < (L[j] - L[i]) * (y - L[i + 1]) / (L[j + 1] - L[i + 1]) + L[i]) r = !r; return r; };
    const hit = [];
    for (const o of this.board.objs) {
      const b = screenBox(o, this.cam); if (b[0] > x1 || b[2] < x0 || b[1] > y1 || b[3] < y0) continue;
      const v = objView(o, this.cam); let n = 0, m = 0;
      const test = (x, y) => { m++; if (inside(v.tx + x * v.a - y * v.b, v.ty + x * v.b + y * v.a)) n++; };
      if (o.k === 'text') { const B = o.bb; for (let i = 0; i < 9; i++) test(B[0] + (B[2] - B[0]) * (i % 3) / 2, B[1] + (B[3] - B[1]) * Math.floor(i / 3) / 2); }
      else { const f = flatten(o.pts, Math.max(1e-3, Math.min(1, v.k))); for (let i = 0; i < f.length; i += 3) test(f[i], f[i + 1]); }
      if (n / m >= 0.55) hit.push(o);
    }
    this.select(hit);
  }
  select(objs) {
    if (!objs.length) return this.clearSel();
    const c = this.cam.world(this.cam.w / 2, this.cam.h / 2); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const o of objs) { const b = screenBox(o, this.cam); x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
    const z = this.cam.z, m = this.cam.world((x0 + x1) / 2, (y0 + y1) / 2) || c;
    this.sel = { ids: new Set(objs.map(o => o.id)), ...m, hw: (x1 - x0) / 2 / z, hh: (y1 - y0) / 2 / z, r: 0 };
    this.onSelect(this.sel); this.rnd.touch(true);
  }
  reselect() { const L = [...this.sel.ids].map(i => this.board.map.get(i)).filter(Boolean); this.select(L); }
  clearSel() { if (!this.sel) return; this.sel = null; this.onSelect(null); this.rnd.touch(true); }
  selObjs() { return this.sel ? this.board.objs.filter(o => this.sel.ids.has(o.id)) : []; }
  remove() { const L = this.selObjs(); this.clearSel(); this.board.do({ del: L }); }
  duplicate() {
    const L = this.selObjs(), d = 22 / this.cam.z, z = this.board.topZ();
    const add = L.map((o, i) => { const q = { ...o, id: uid(), z: z + i }; [q.x, q.xl] = ddAdd(o.x, o.xl, d); [q.y, q.yl] = ddAdd(o.y, o.yl, d); return q; });
    this.board.do({ add }); this.select(add);
  }

  /** 选框在屏幕上的几何，含进行中的变换 */
  selGeo() {
    const s = this.sel; if (!s) return null; const t = this.cur?.t === 'xf' ? this.cur : this.ghost || { dx: 0, dy: 0, rot: 0 };
    const z = this.cam.z, r = s.r + t.rot, pad = 12, hw = Math.max(s.hw * z, 6) + pad, hh = Math.max(s.hh * z, 6) + pad;
    const x = this.cam.sx(s.x, s.xl) + t.dx * z, y = this.cam.sy(s.y, s.yl) + t.dy * z, c = Math.cos(r), n = Math.sin(r);
    const P = (u, v) => [x + u * c - v * n, y + u * n + v * c];
    return { x, y, r, hw, hh, P, handle: P(0, -hh - 34), corners: [P(-hw, -hh), P(hw, -hh), P(hw, hh), P(-hw, hh)] };
  }
  selHit(x, y) {
    const g = this.selGeo(); if (!g) return null;
    if (Math.hypot(x - g.handle[0], y - g.handle[1]) < 24) return 'rotate';
    const c = Math.cos(g.r), n = Math.sin(g.r), W = this.cam.w, H = this.cam.h;
    const inn = (x, y) => Math.abs((x - g.x) * c + (y - g.y) * n) <= g.hw + 4 && Math.abs((y - g.y) * c - (x - g.x) * n) <= g.hh + 4;
    if (!inn(x, y)) return null;
    // 放大到选框里面、四边都看不见了：这时在屏幕上画是想套选里面的东西，不是拖那个看不见的框
    return inn(0, 0) && inn(W, 0) && inn(0, H) && inn(W, H) ? null : 'move';
  }
  beginXf(mode, p) {
    const g = this.selGeo(); this.ghost = null;
    const L = this.selObjs(); let pts = 0; for (const o of L) pts += o.pts ? o.pts.length / 3 : 20;
    this.cur = { t: 'xf', mode, x: p.x, y: p.y, dx: 0, dy: 0, rot: 0, a0: Math.atan2(p.y - g.y, p.x - g.x), L, bmp: null };
    if (pts > 7000) { // 选区很大时拖动位图，松手后再精绘
      const b = document.createElement('canvas'); b.width = this.rnd.view.width; b.height = this.rnd.view.height; const c = b.getContext('2d');
      for (const o of L) paint(c, o, this.cam, this.rnd.dpr, this.rnd.dark); this.cur.bmp = b;
    }
    this.rnd.hidden = this.sel.ids; this.rnd.bump(); this.onSelect(this.sel, true);
  }
  moveXf(c, p) {
    c.far = Math.max(c.far || 0, Math.hypot(p.x - c.x, p.y - c.y));
    const z = this.cam.z;
    if (c.mode === 'move') { c.dx = (p.x - c.x) / z; c.dy = (p.y - c.y) / z; }
    else {
      const g = this.cam, x = g.sx(this.sel.x, this.sel.xl), y = g.sy(this.sel.y, this.sel.yl);
      let r = Math.atan2(p.y - y, p.x - x) - c.a0; const tot = this.sel.r + r, q = Math.round(tot / (Math.PI / 4)) * (Math.PI / 4);
      if (Math.abs(tot - q) < 0.045) r = q - this.sel.r;   // 45° 倍数轻微吸附
      c.rot = r;
    }
    this.rnd.touch(true);
  }
  xfObj(o, s, t) {
    const c = Math.cos(t.rot), n = Math.sin(t.rot), dx = ddSub(o.x, o.xl, s.x, s.xl), dy = ddSub(o.y, o.yl, s.y, s.yl);
    const [x, xl] = ddAdd(s.x, s.xl, dx * c - dy * n + t.dx), [y, yl] = ddAdd(s.y, s.yl, dx * n + dy * c + t.dy);
    return { x, xl, y, yl, r: o.r + t.rot };
  }
  endXf(c) {
    const s = this.sel;
    const tap = !(c.far >= 8); if (!s || tap || (Math.hypot(c.dx, c.dy) * this.cam.z < 0.5 && Math.abs(c.rot) < 1e-4)) { this.rnd.hidden = null; this.rnd.bump(); this.onSelect(s); if (s && tap && c.mode === 'move') this.onPoke(); return; }
    const upd = c.L.map(o => ({ id: o.id, a: { x: o.x, xl: o.xl, y: o.y, yl: o.yl, r: o.r }, b: this.xfObj(o, s, c) }));
    this.board.do({ upd });
    [s.x, s.xl] = ddAdd(s.x, s.xl, c.dx); [s.y, s.yl] = ddAdd(s.y, s.yl, c.dy); s.r += c.rot;
    // 新的一屏画好之前，继续用叠加层显示选中内容，避免闪烁
    this.ghost = { dx: 0, dy: 0, rot: 0, L: c.L };
    this.rnd.hidden = null; const G = this.ghost;
    this.rnd.whenFresh(() => { if (this.ghost === G) { this.ghost = null; this.rnd.touch(true); } });
    this.onSelect(s); this.onStroke(null);
  }

  /** 画在 fx 层：橡皮光标、套索、选框 */
  draw(ctx) {
    const c = this.cur, d = this.rnd.dpr, accent = this.rnd.dark ? '#8db4f2' : '#1f4e9c', soft = this.rnd.dark ? 'rgba(236,231,219,.75)' : 'rgba(27,26,24,.6)';
    const G = c?.t === 'xf' ? c : this.ghost;
    if (G) {
      if (G.bmp) {
        const x = this.cam.sx(this.sel.x, this.sel.xl), y = this.cam.sy(this.sel.y, this.sel.yl), z = this.cam.z;
        ctx.save(); ctx.translate(x + c.dx * z, y + c.dy * z); ctx.rotate(c.rot); ctx.translate(-x, -y); ctx.drawImage(G.bmp, 0, 0, this.cam.w, this.cam.h); ctx.restore();
      } else for (const o of G.L) { if (o.k === 'ink') inkPath(o, objView(o, this.cam).k); paint(ctx, c?.t === 'xf' ? { ...o, ...this.xfObj(o, this.sel, c) } : o, this.cam, d, this.rnd.dark); }
      ctx.setTransform(d, 0, 0, d, 0, 0);
    }
    const g = this.selGeo();
    if (g) {
      ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.setLineDash([6, 5]); ctx.beginPath();
      g.corners.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
      const a = g.P(0, -g.hh), h = g.handle; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(h[0], h[1]); ctx.stroke();
      ctx.beginPath(); ctx.arc(h[0], h[1], 11, 0, 7); ctx.fillStyle = PAPER[this.rnd.dark ? 1 : 0]; ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(h[0], h[1], 5, -2.4, 1.6); ctx.stroke();
      if (c?.t === 'xf' && c.mode === 'rotate') { let D = Math.round((this.sel.r + c.rot) * 180 / Math.PI) % 360; if (D < 0) D += 360; ctx.fillStyle = accent; ctx.font = '600 15px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(D + '°', h[0], h[1] - 26); }
    }
    if (c?.t === 'lasso') {
      ctx.beginPath(); for (let i = 0; i < c.L.length; i += 2) i ? ctx.lineTo(c.L[i], c.L[i + 1]) : ctx.moveTo(c.L[0], c.L[1]);
      ctx.fillStyle = this.rnd.dark ? 'rgba(141,180,242,.1)' : 'rgba(31,78,156,.07)'; ctx.fill('evenodd'); ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.setLineDash([6, 5]); ctx.stroke(); ctx.setLineDash([]);
    }
    const e = c?.t === 'eraser' ? c.last : this.opt.tool === 'eraser' ? this.hov : null;
    if (e) { ctx.beginPath(); ctx.arc(e.x, e.y, this.opt.eraser / 2, 0, 7); ctx.strokeStyle = soft; ctx.lineWidth = 1.3; ctx.stroke(); }
  }
}

// 让模型“看懂”无限画布：
// 1) 按笔迹的书写比例把内容分成若干层（band），每层再按空间分成视图（frame），每个视图都以可读的比例渲染；
// 2) 在每层里把笔画聚成节点并编号（N1、N2…），编号画在快照上，模型用编号说话，落笔位置就不会漂。
import { Camera, objView, screenBox } from '../camera.js';
import { ddAdd, ddSub } from '../dd.js';
import { PAPER, paint } from '../render.js';

class UF { constructor(n) { this.p = Array.from({ length: n }, (_, i) => i); } find(i) { while (this.p[i] !== i) i = this.p[i] = this.p[this.p[i]]; return i; } join(a, b) { a = this.find(a); b = this.find(b); if (a !== b) this.p[Math.max(a, b)] = Math.min(a, b); } }
const med = (A, q = 0.5) => { const s = A.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
const uni = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
export const gapOf = (a, b) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3]));

/** 对盒子做间距聚类（按 x 扫描，避免全量两两比较） */
function group(boxes, gap) {
  const n = boxes.length, uf = new UF(n), ord = [...boxes.keys()].sort((a, b) => boxes[a][0] - boxes[b][0]); let act = [];
  for (const i of ord) { const b = boxes[i]; act = act.filter(j => boxes[j][2] + gap >= b[0]); for (const j of act) if (gapOf(boxes[j], b) <= gap) uf.join(i, j); act.push(i); }
  const m = new Map(); for (let i = 0; i < n; i++) { const r = uf.find(i); (m.get(r) || m.set(r, []).get(r)).push(i); }
  return [...m.values()];
}
function strokeShape(o) {
  if (o._sh) return o._sh; const p = o.pts, n = p.length; let L = 0;
  for (let i = 3; i < n; i += 3) L += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2]);
  return (o._sh = { L, end: Math.hypot(p[n - 3] - p[0], p[n - 2] - p[1]), diag: Math.hypot(o.bb[2] - o.bb[0], o.bb[3] - o.bb[1]) });
}

/** 笔画首末点的屏幕坐标 */
function ends(o, cam) { const p = o.pts, n = p.length, v = objView(o, cam), at = (x, y) => [v.tx + x * v.a - y * v.b, v.ty + x * v.b + y * v.a]; return [at(p[0], p[1]), at(p[n - 3], p[n - 2])]; }
/** 离首末连线最远的点：V 形的尖 */
function tip(o, cam) {
  const p = o.pts, n = p.length, dx = p[n - 3] - p[0], dy = p[n - 2] - p[1]; let b = 0, m = -1;
  for (let i = 0; i < n; i += 3) { const d = Math.abs((p[i] - p[0]) * dy - (p[i + 1] - p[1]) * dx); if (d > m) { m = d; b = i; } }
  const v = objView(o, cam); return [v.tx + p[b] * v.a - p[b + 1] * v.b, v.ty + p[b] * v.b + p[b + 1] * v.a];
}

export class Perceiver {
  constructor(board, cam) { this.board = board; this.cam = cam; this.label = new Map(); this.next = 1; this.nodes = new Map(); this.frames = []; this.edges = []; this.rev = -1; }
  reset() { this.label.clear(); this.next = 1; this.rev = -1; }

  /** 重新分析结构；内容没变就直接复用 */
  analyse() {
    if (this.rev === this.board.rev) return this; this.rev = this.board.rev;
    const objs = this.board.objs; this.frames = []; this.edges = []; this.nodes = new Map(); const used = new Set(), relabel = new Map();
    if (!objs.length) { this.label = relabel; return this; }
    // 比例分层
    const S = objs.map(o => ({ o, l: Math.log2(o.s) })).sort((a, b) => b.l - a.l), bands = []; let cur = null;
    for (const e of S) { if (!cur || cur.l0 - e.l > 3.2 || cur.last - e.l > 1.6) bands.push(cur = { l0: e.l, L: [] }); cur.L.push(e.o); cur.last = e.l; }
    const pending = [];
    for (const [bi, band] of bands.entries()) {
      const z = 1 / med(band.L.map(o => o.s), 0.25), ref = band.L[0];
      const cam = new Camera({ x: ref.x, xl: ref.xl, y: ref.y, yl: ref.yl, z, w: 0, h: 0 });
      const boxes = band.L.map(o => screenBox(o, cam));
      for (const g of group(boxes, 240)) {
        const L = g.map(i => band.L[i]), B = g.map(i => boxes[i]), box = B.reduce(uni);
        pending.push(...this._nodes(L, B, cam, bi));
        this._tiles(box, B, cam, bi, L);
      }
    }
    // 编号跟随笔画：同一批笔画下次仍是同一个编号
    pending.sort((a, b) => b.objs.length - a.objs.length);
    const fresh = [];
    for (const nd of pending) {
      const v = new Map(); for (const o of nd.objs) { const l = this.label.get(o.id); if (l) v.set(l, (v.get(l) || 0) + 1); }
      const best = [...v].sort((a, b) => b[1] - a[1]).find(([l]) => !used.has(l));
      if (best) { nd.id = best[0]; used.add(nd.id); } else fresh.push(nd);
    }
    fresh.sort((a, b) => a.band - b.band || a.box[1] - b.box[1] || a.box[0] - b.box[0]);
    for (const nd of fresh) { nd.id = 'N' + this.next++; nd.isNew = true; }
    for (const nd of pending) { for (const o of nd.objs) relabel.set(o.id, nd.id); this.nodes.set(nd.id, nd); }
    this.label = relabel;
    for (const e of this.edges) { e.from = e.a?.id; e.to = e.b?.id; }
    this.edges = this.edges.filter(e => e.from && e.to && e.from !== e.to);
    // 视图层级：找到包含本视图中心、且更粗一级的节点/视图
    this.frames.forEach((f, i) => { f.id = 'V' + (i + 1); });
    for (const f of this.frames) {
      f.nodes = [...this.nodes.values()].filter(n => n.band === f.band && this._in(n, f));
      let best = null;
      for (const n of this.nodes.values()) if (n.band < f.band) {
        const d = Math.hypot(Math.max(0, Math.abs(ddSub(f.x, f.xl, n.x, n.xl)) - n.hw), Math.max(0, Math.abs(ddSub(f.y, f.yl, n.y, n.yl)) - n.hh));
        if (!best || n.band > best.n.band || (n.band === best.n.band && d < best.d)) best = { n, d };
      }
      if (best) { f.parent = best.n.id; f.ratio = best.n.s / (1 / f.z); }
    }
    return this;
  }
  _in(n, f) { return Math.abs(ddSub(n.x, n.xl, f.x, f.xl)) * f.z <= f.w / 2 && Math.abs(ddSub(n.y, n.yl, f.y, f.yl)) * f.z <= f.h / 2; }

  _nodes(L, B, cam, band) {
    const size = B.map(b => Math.max(b[2] - b[0], b[3] - b[1]));
    // 字的大小：手写取笔画尺寸，文字取字号；过长的笔画多半是连线，不参与估计
    const gl = L.map((o, i) => (o.k === 'text' ? o.fs * o.s * cam.z : size[i])).filter(v => v > 3 && v < 110), ch = Math.min(60, Math.max(14, gl.length ? med(gl, 0.6) : 26));
    const join = Math.min(38, Math.max(14, ch * 1.02)), conn = [], enc = []; let rest = []; const maybe = [];
    L.forEach((o, i) => {
      if (o.k !== 'ink') { rest.push(i); return; }
      const q = strokeShape(o), k = o.s * cam.z, len = q.L * k;
      if (len > Math.max(70, ch * 2.6) && q.end / q.L > 0.55 && q.end * k > ch * 1.8) conn.push(i);
      else if (len > ch * 5 && q.end / q.L < 0.22 && q.diag * k > ch * 1.8) enc.push(i);
      else if (len > ch * 1.5 && q.end / q.L > 0.8) maybe.push(i);
      else rest.push(i);
    });
    const cluster = ix => group(ix.map(i => B[i]), join).map(g => ({ ix: g.map(j => ix[j]), box: g.map(j => B[ix[j]]).reduce(uni) }));
    // 短直线：两头各挨着一团不同的字才算连线，否则是笔画（横、竖、长撇）
    if (maybe.length) {
      const g0 = cluster(rest).filter(g => g.ix.length > 2 || g.ix.some(i => L[i].k === 'text'));
      for (const i of maybe) { const [p, q] = ends(L[i], cam), at = P => g0.reduce((m, g) => { const d = gapOf(g.box, [...P, ...P]); return d < Math.min(m.d, ch * 1.2) ? { g, d } : m; }, { d: Infinity }).g, a = at(p), b = at(q); (a && b && a !== b ? conn : rest).push(i); }
    }
    // 箭头：连线端点上的小 V，只用来定方向，不算节点。单独一个点没有长度（end / L 是 NaN），也不是箭头
    const heads = new Map();
    if (conn.length) { const E = conn.flatMap(i => ends(L[i], cam).map((p, e) => ({ i, e, p })));
      rest = rest.filter(i => { const o = L[i]; if (o.k !== 'ink' || size[i] > ch * 1.4 || size[i] < 4) return true; const q = strokeShape(o); if (!(q.end / q.L <= 0.93 && q.end / q.L >= 0.2)) return true;
        const t = tip(o, cam), h = E.find(x => Math.hypot(x.p[0] - t[0], x.p[1] - t[1]) < 7 + ch * 0.16); if (!h) return true; heads.set(h.i, (heads.get(h.i) || 0) | (h.e ? 1 : 2)); return false; }); }
    let gs = cluster(rest);
    // 圈/框把里面的内容并成一个节点
    for (const i of enc.sort((a, b) => size[a] - size[b])) {
      const b = B[i], inn = gs.filter(g => { const x = (g.box[0] + g.box[2]) / 2, y = (g.box[1] + g.box[3]) / 2; return x > b[0] && x < b[2] && y > b[1] && y < b[3]; });
      if (size[i] > 1100 && inn.length > 6) continue;    // 大圈是分区，不当成一个节点
      gs = gs.filter(g => !inn.includes(g)); gs.push({ ix: [i, ...inn.flatMap(g => g.ix)], box: inn.map(g => g.box).reduce(uni, b) });
    }
    // 下划线等紧贴文字的长笔画并入节点，其余作为连线
    const edges = [];
    for (const i of conn) {
      const b = B[i], flat = b[3] - b[1] < ch * 0.7;
      const host = flat && gs.find(g => b[0] > g.box[0] - ch && b[2] < g.box[2] + ch && b[1] > g.box[1] && b[1] - g.box[3] < ch * 0.8);
      if (host) { host.ix.push(i); host.box = uni(host.box, b); } else edges.push(i);
    }
    const out = gs.map(g => {
      const w = cam.world((g.box[0] + g.box[2]) / 2, (g.box[1] + g.box[3]) / 2);
      return { band, objs: g.ix.map(i => L[i]), box: g.box, ...w, hw: (g.box[2] - g.box[0]) / 2 / cam.z, hh: (g.box[3] - g.box[1]) / 2 / cam.z, s: 1 / cam.z };
    });
    for (const i of edges) {
      const near = P => { let m = null, d = Math.max(90, ch * 3); for (const g of out) { const q = gapOf(g.box, [...P, ...P]); if (q < d) { d = q; m = g; } } return m; }, [p, q] = ends(L[i], cam);
      const d = heads.get(i) || 0; this.edges.push(d === 2 ? { o: L[i], a: near(q), b: near(p), dir: 1 } : { o: L[i], a: near(p), b: near(q), dir: d });
    }
    return out;
  }
  _tiles(box, B, cam, band, L) {
    const P = 70, W = box[2] - box[0] + P * 2, H = box[3] - box[1] + P * 2, nx = W <= 2200 ? 1 : Math.min(64, Math.ceil((W - 150) / 1450)), ny = H <= 1700 ? 1 : Math.min(64, Math.ceil((H - 150) / 1100));    // 封顶：坏数据能让范围大到永远切不完
    const w = nx === 1 ? W : (W - 150) / nx + 150, h = ny === 1 ? H : (H - 150) / ny + 150;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x0 = box[0] - P + i * (w - 150), y0 = box[1] - P + j * (h - 150), r = [x0, y0, x0 + w, y0 + h];
      const inn = L.filter((_, q) => gapOf(B[q], r) === 0); if (!inn.length) continue;
      this.frames.push({ band, ...cam.world(x0 + w / 2, y0 + h / 2), z: cam.z, w, h, sig: sig(inn) });
    }
  }

  /** 某点附近最合适的“自然比例”视图（双击放大用） */
  frameAt(px, py) {
    this.analyse(); const c = this.cam; let best = null;
    for (const f of this.frames) {
      const x = c.sx(f.x, f.xl), y = c.sy(f.y, f.yl), k = c.z / f.z, d = Math.hypot(Math.max(0, Math.abs(px - x) - f.w * k / 2), Math.max(0, Math.abs(py - y) - f.h * k / 2));
      if (d > 28 || k > 0.62) continue;             // 只考虑明显比当前更深的
      if (!best || d < best.d - 6 || (Math.abs(d - best.d) <= 6 && k > best.k)) best = { f, d, k };
    }
    return best?.f || null;
  }
  /** 全部内容的范围 */
  bounds(L = this.board.objs) {
    if (!L.length) return null;
    const c = new Camera({ x: L[0].x, xl: L[0].xl, y: L[0].y, yl: L[0].yl, z: 1 / Math.max(...L.map(o => o.s)), w: 0, h: 0 }), b = L.map(o => screenBox(o, c)).reduce(uni);
    return { ...c.world((b[0] + b[2]) / 2, (b[1] + b[3]) / 2), hw: (b[2] - b[0]) / 2 / c.z, hh: (b[3] - b[1]) / 2 / c.z };
  }

  /** 只画这几笔的一张小图：看它们单独写的是什么 */
  snip(ids) { const L = ids.map(i => this.board.map.get(i)).filter(Boolean), b = L.length && this.bounds(L); if (!b) return null; const z = 1 / Math.max(...L.map(o => o.s)), w = Math.max(200, b.hw * 2 * z * 1.25), h = Math.max(120, b.hh * 2 * z * 1.4); return this.shoot({ x: b.x, xl: b.xl, y: b.y, yl: b.yl, z, w, h }, { max: 520, tags: false, only: L }); }
  /** 渲染一个视图为画布，并画上节点编号 */
  shoot(f, { max = 1280, tags = true, only = this.board.objs } = {}) {
    const k = Math.min(1, max / Math.max(f.w, f.h)), cam = new Camera({ ...f, z: f.z * k, w: Math.round(f.w * k), h: Math.round(f.h * k) });
    const cv = document.createElement('canvas'); cv.width = cam.w; cv.height = cam.h; const c = cv.getContext('2d', { alpha: false });
    c.fillStyle = PAPER[0]; c.fillRect(0, 0, cam.w, cam.h);
    for (const o of only) { const b = screenBox(o, cam); if (b[2] < 0 || b[0] > cam.w || b[3] < 0 || b[1] > cam.h || Math.max(b[2] - b[0], b[3] - b[1]) < 1) continue; paint(c, o, cam, 1, false); }
    if (tags) {
      c.setTransform(1, 0, 0, 1, 0, 0); c.font = '600 13px system-ui,sans-serif'; c.textBaseline = 'middle'; c.textAlign = 'left';
      for (const n of this.nodes.values()) {
        const w = n.hw * 2 * cam.z, h = n.hh * 2 * cam.z, x = cam.sx(n.x, n.xl), y = cam.sy(n.y, n.yl);
        if (Math.max(w, h) < 26 || w > cam.w * 3 || x + w / 2 < 0 || x - w / 2 > cam.w || y + h / 2 < 0 || y - h / 2 > cam.h) continue;
        const tw = c.measureText(n.id).width + 8, tx = Math.max(0, Math.min(cam.w - tw, x - w / 2 - 4)), ty = Math.max(0, Math.min(cam.h - 17, y - h / 2 - 19));
        c.fillStyle = 'rgba(0,120,140,.92)'; c.fillRect(tx, ty, tw, 17); c.fillStyle = '#fff'; c.fillText(n.id, tx + 4, ty + 9);
      }
    }
    return cv;
  }

  /** 当前视口也作为一个视图 */
  view() { const c = this.cam; return { id: 'VIEW', x: c.x, xl: c.xl, y: c.y, yl: c.yl, z: c.z, w: c.w, h: c.h }; }
  visibleNodes(min = 14) {
    const c = this.cam, r = [];
    for (const n of this.nodes.values()) { const x = c.sx(n.x, n.xl), y = c.sy(n.y, n.yl), w = n.hw * c.z, h = n.hh * c.z; if (Math.max(w, h) * 2 < min || w > c.w * 2 || x + w < 0 || x - w > c.w || y + h < 0 || y - h > c.h) continue; r.push(n); }
    return r;
  }
  /** 视图 f 是否已经在当前屏幕上清晰可读 */
  covered(f) {
    const c = this.cam, k = c.z / f.z, x = Math.abs(c.sx(f.x, f.xl) - c.w / 2), y = Math.abs(c.sy(f.y, f.yl) - c.h / 2);
    return k >= 0.6 && k <= 4 && x + (f.w / 2 - 60) * k <= c.w / 2 && y + (f.h / 2 - 60) * k <= c.h / 2;
  }

  /** 给模型的文字版结构说明 */
  describe(changed = new Set()) {
    this.analyse(); const T = [];
    if (!this.nodes.size) return '画布目前是空的。';
    const seen = this.visibleNodes().map(n => n.id);
    T.push(`用户屏幕上现在能看到的节点：${seen.join('、') || '（空白处）'}。`);
    for (const f of this.frames) {
      const deep = f.parent ? `，位于 ${f.parent} 处的更深一层（放大约 ${f.ratio >= 100 ? Math.round(f.ratio).toLocaleString('en-US') : f.ratio.toFixed(1)} 倍）` : '';
      T.push(`视图 ${f.id}${deep}：节点 ${f.nodes.map(n => n.id).join('、') || '无'}。`);
    }
    if (this.edges.length) T.push('几何上检测到的连线（可能有误，以图像为准）：' + this.edges.slice(0, 80).map(e => `${e.from}${['—', '→', '', '↔'][e.dir]}${e.to}`).join('，') + '。');
    const neu = [...changed].filter(id => this.nodes.has(id));
    if (neu.length) T.push(`刚刚新增或改动的节点：${neu.join('、')}。`);
    return T.join('\n');
  }
}

function sig(L) { let h = 2166136261; for (const o of L) for (const s of [o.id, o.x, o.xl, o.y, o.yl, o.r, o.pts ? o.pts.length : o.text]) { const t = String(s); for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619); } return h >>> 0; }

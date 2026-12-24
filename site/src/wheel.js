// 工具环：一圈工具，圆心是当前颜色和粗细；点圆心（或再点一次当前工具）向外展开色片和粗细弧。
// 按住圆心可以把整个环拖到别处。只负责界面，不知道画布怎么实现。
import { INKS } from './render.js';

const R0 = 48, R1 = 94, OUT = 8, F0 = 104, F1 = 146, S0 = 152, S1 = 194, SPAN = 150;
const NAMES = { ink: '墨', blue: '蓝', green: '绿', ochre: '赭', violet: '紫', grey: '灰' };
// 左右对称，换到右手边也一样顺手：上面五格是工具，下面两格是撤销、重做
const SLOTS = [['pen', 0, 164], ['pen', 1, 216], ['pen', 2, 268], ['eraser', 0, 320], ['lasso', 0, 12], ['redo', 0, 63.5], ['undo', 0, 113.5]];
const HALF = { redo: 25, undo: 25 };
const rad = d => d * Math.PI / 180, tint = c => `light-dark(${INKS[c].join()})`;
const pol = (r, d) => [r * Math.cos(rad(d)), r * Math.sin(rad(d))];

/** 扇形按钮：紧贴的外框 + clip-path，看得见的地方才点得到。圆心在父元素原点 */
function sector(b, r0, r1, a0, a1, gap = 1.5) {
  const g0 = gap / r0 * 57.3, g1 = gap / r1 * 57.3, C = [pol(r1, a0 + g1), pol(r1, a1 - g1), pol(r0, a1 - g0), pol(r0, a0 + g0)], P = [...C];
  for (let q = Math.ceil(a0 / 90) * 90; q < a1; q += 90) P.push(pol(r1, q));
  const x = Math.min(...P.map(p => p[0])), y = Math.min(...P.map(p => p[1])), w = Math.max(...P.map(p => p[0])) - x, h = Math.max(...P.map(p => p[1])) - y, f = p => `${(p[0] - x).toFixed(1)} ${(p[1] - y).toFixed(1)}`, big = a1 - a0 > 180 ? 1 : 0;
  Object.assign(b.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px', clipPath: `path("M${f(C[0])}A${r1} ${r1} 0 ${big} 1 ${f(C[1])}L${f(C[2])}A${r0} ${r0} 0 ${big} 0 ${f(C[3])}Z")` });
  const m = pol((r0 + r1) / 2, (a0 + a1) / 2); b.style.setProperty('--mx', m[0] - x + 'px'); b.style.setProperty('--my', m[1] - y + 'px');
}
const mk = (t, p = {}, html) => { const e = Object.assign(document.createElement(t), p); if (html) e.innerHTML = html; return e; };
const icon = i => `<svg><use href="#i-${i}"/></svg>`;
export const sizeOf = v => Math.round(1.2 * Math.pow(40, v) * 10) / 10, posOf = s => Math.log(s / 1.2) / Math.log(40);

export class Wheel {
  /** h: { cfg, pick(tool), undo, redo, changed(只是挪了工具环), opened() } */
  constructor(root, h) {
    Object.assign(this, { root, h }); this.k = 1; const c = h.cfg;
    this.disc = mk('div', { className: 'disc' }); root.append(this.disc); this.slots = [];
    for (const [kind, n, mid] of SLOTS) {
      const b = mk('button', { type: 'button', className: 'slot' }); b.dataset.mid = mid; b.dataset.kind = kind;
      if (kind === 'undo' || kind === 'redo') { b.id = kind === 'undo' ? 'bUndo' : 'bRedo'; b.innerHTML = `<span>${icon(kind)}</span>`; b.setAttribute('aria-label', kind === 'undo' ? '撤销' : '重做'); b.onclick = h[kind]; }
      else { b.dataset.tool = kind; b.dataset.n = n; b.onclick = () => this.choose(kind, n); if (kind === 'pen') b.innerHTML = '<span><svg viewBox="0 0 30 18"><path d="M3 13C7 2 10 3 12 9s6 6 15-5"/></svg><em></em></span>'; else { b.innerHTML = `<span>${icon(kind)}${kind === 'eraser' ? '<em></em>' : ''}</span>`; b.setAttribute('aria-label', kind === 'eraser' ? '橡皮' : '套选'); } }
      root.append(b); this.slots.push(b);
    }
    this.hub = mk('button', { type: 'button', className: 'hub' }, '<em></em><i></i>'); root.append(this.hub);
    this.fan = mk('div', { className: 'fan', hidden: true }); root.append(this.fan); this._drag();
    this.place(); this.sync();
  }
  get open() { return !this.fan.hidden; }
  choose(kind, n) {
    const c = this.h.cfg, same = c.tool === kind && (kind !== 'pen' || c.slot === n);
    if (kind === 'pen') { c.slot = n; Object.assign(c, { color: c.pens[n].color, size: c.pens[n].size }); }
    if (same) return kind === 'lasso' ? this.close() : this.toggle();
    const was = this.open; this.h.pick(kind); if (was) kind === 'lasso' ? this.close() : this._fan(); this.sync();
  }
  toggle() { this.open ? this.close() : (this.h.opened?.(), this._fan(), this.sync()); }
  close() { this.fan.hidden = true; this.root.classList.remove('wide'); }

  sync() {
    const c = this.h.cfg;
    for (const b of this.slots) {
      const t = b.dataset.tool, mid = +b.dataset.mid, on = t === c.tool && (t !== 'pen' || +b.dataset.n === c.slot), w = HALF[b.dataset.kind] || 26;
      sector(b, R0, on ? R1 + OUT : R1, mid - w, mid + w); if (!t) continue; b.setAttribute('aria-pressed', on);
      if (t === 'pen') { const p = c.pens[b.dataset.n]; b.style.setProperty('--c', tint(p.color)); b.querySelector('path').style.strokeWidth = Math.max(1.6, Math.min(9, 0.9 + p.size * 0.42)); b.querySelector('em').textContent = p.size; b.setAttribute('aria-label', `画笔 ${+b.dataset.n + 1}，${NAMES[p.color]}色，粗细 ${p.size}`); }
      if (t === 'eraser') b.querySelector('em').textContent = c.eraser;
    }
    const [num, dot] = this.hub.children, pen = c.tool === 'pen', er = c.tool === 'eraser'; num.textContent = pen ? c.size : er ? c.eraser : '';
    dot.className = c.tool; this.hub.classList.toggle('pen', pen); dot.style.background = pen ? tint(c.color) : ''; this.hub.setAttribute('aria-label', pen ? `颜色和粗细，现在是${NAMES[c.color]}色 ${c.size}` : er ? `橡皮大小，现在是 ${c.eraser}` : '套选'); this.hub.setAttribute('aria-expanded', this.open);
    if (this.open) { for (const b of this.fan.querySelectorAll('[role=radio]')) { const on = b._on(); b.setAttribute('aria-checked', on); sector(b, F0, on ? F1 + 5 : F1, b._a, b._b, 1); } this._knob(); }
  }

  /** 展开方向：在 24 个方向里挑一个最不容易出屏的，同样好时朝屏幕中间 */
  _aim() {
    const r = this.root.getBoundingClientRect(), W = innerWidth, H = innerHeight, k = this.k, to = Math.atan2(H / 2 - r.top, W / 2 - r.left); let best = 0, bs = -1e9;
    for (let d = 0; d < 360; d += 15) { let s = 0; for (let i = 0; i <= 10; i++) { const [x, y] = pol(S1 * k, d - SPAN / 2 + SPAN * i / 10); s -= Math.max(0, 8 - r.left - x) + Math.max(0, r.left + x - W + 8) + Math.max(0, 8 - r.top - y) + Math.max(0, r.top + y - H + 8); } s += Math.cos(rad(d) - to) * 4; if (s > bs) { bs = s; best = d; } }
    return best;
  }
  _fan() {
    const c = this.h.cfg, a0 = (this.a0 = this._aim() - SPAN / 2), pen = c.tool === 'pen'; if (c.tool === 'lasso') return this.close(); this.root.classList.add('wide');
    const L = pen ? Object.keys(NAMES).map(k => ({ label: NAMES[k], bg: tint(k), on: () => c.color === k, go: () => { c.color = c.pens[c.slot].color = k; } }))
      : [['擦局部', false], ['擦整笔', true]].map(([label, v]) => ({ label, text: label, on: () => c.eraseWhole === v, go: () => { c.eraseWhole = v; } }));
    const g = mk('div'); g.setAttribute('role', 'radiogroup'); g.setAttribute('aria-label', pen ? '颜色' : '橡皮方式');
    L.forEach((q, i) => {
      const b = mk('button', { type: 'button', className: 'petal' + (q.text ? ' txt' : '') }, q.text ? `<span>${q.text}</span>` : ''); b.setAttribute('role', 'radio'); b.setAttribute('aria-label', q.label); if (q.bg) b.style.background = q.bg;
      b._on = q.on; b._a = a0 + SPAN * i / L.length; b._b = a0 + SPAN * (i + 1) / L.length; b.style.setProperty('--i', i); b.onclick = () => { q.go(); this.h.changed(); this.sync(); }; g.append(b);
    });
    // 由细到粗的弧：沿着它拖就是调粗细
    const N = 40, m = (S0 + S1) / 2, th = t => 2 + 28 * t ** 1.3, pt = (s, t) => pol(m + s * th(t) / 2, a0 + 5 + (SPAN - 10) * t).map(v => v.toFixed(1)).join(' '), up = [], dn = []; for (let i = 0; i <= N; i++) { up.push(pt(1, i / N)); dn.unshift(pt(-1, i / N)); }
    const s = mk('div', { className: 'arc', tabIndex: 0 }, `<svg viewBox="${-S1} ${-S1} ${2 * S1} ${2 * S1}"><path class="w" d="M${up.join('L')}L${dn.join('L')}Z"/><circle r="15"/></svg>`); sector(s, S0, S1, a0, a0 + SPAN, 0);
    const v = s.firstElementChild.style; v.left = -S1 - parseFloat(s.style.left) + 'px'; v.top = -S1 - parseFloat(s.style.top) + 'px'; v.width = v.height = 2 * S1 + 'px';
    s.setAttribute('role', 'slider'); s.setAttribute('aria-label', pen ? '粗细' : '橡皮大小'); s.setAttribute('aria-valuemin', pen ? 1.2 : 8); s.setAttribute('aria-valuemax', pen ? 48 : 140);
    const at = e => { const r = this.root.getBoundingClientRect(); let d = Math.atan2(e.clientY - r.top, e.clientX - r.left) * 57.2958 - a0 - 5; d = ((d + 180 - SPAN / 2) % 360 + 360) % 360 - 180 + SPAN / 2; this.value = Math.max(0, Math.min(1, d / (SPAN - 10))); };
    s.onpointerdown = e => { e.preventDefault(); s.setPointerCapture(e.pointerId); s.on = 1; at(e); }; s.onpointermove = e => { if (s.on) at(e); }; s.onpointerup = s.onpointercancel = () => { s.on = 0; };
    s.onkeydown = e => { const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key]; if (d) { e.preventDefault(); e.stopPropagation(); this.value = Math.max(0, Math.min(1, this.value + d * 0.03)); } };
    this.arc = s; this.fan.replaceChildren(g, s); this.fan.hidden = false;
  }
  get value() { const c = this.h.cfg; return c.tool === 'pen' ? posOf(c.size) : (c.eraser - 8) / 132; }
  set value(v) { const c = this.h.cfg; if (c.tool === 'pen') c.size = c.pens[c.slot].size = sizeOf(v); else c.eraser = Math.round(8 + 132 * v); this.h.changed(); this.sync(); }
  _knob() { const [x, y] = pol((S0 + S1) / 2, this.a0 + 5 + (SPAN - 10) * this.value), q = this.arc.querySelector('circle'); q.setAttribute('cx', x); q.setAttribute('cy', y); this.arc.setAttribute('aria-valuenow', this.h.cfg.tool === 'pen' ? this.h.cfg.size : this.h.cfg.eraser); }

  /* ---------- 位置 ---------- */
  place(x, y) {
    const c = this.h.cfg, W = innerWidth, H = innerHeight, cs = getComputedStyle(document.documentElement), px = n => parseFloat(cs.getPropertyValue(n)) || 0; this.k = W < 600 ? 0.9 : 1; const m = (R1 + OUT) * this.k + 8;
    if (x === undefined) { const p = c.wheel; x = p ? p[0] * W : c.lefty ? W - m - 4 : m + 4; y = p ? p[1] * H : m + 60; }
    this.x = Math.max(m, Math.min(W - m, x)); this.y = Math.max(m, Math.min(H - m, y)); this.root.style.translate = `${this.x}px ${this.y}px`; this.root.style.scale = this.k; if (this.open) { this._fan(); this.sync(); }
  }
  /** 环占掉的屏幕宽度：“看全部”时避开它。停在边上才算 */
  get inset() { const r = (R1 + OUT) * this.k + 16; return innerWidth < 760 ? [0, 0] : this.x < innerWidth * 0.25 ? [this.x + r, 0] : this.x > innerWidth * 0.75 ? [0, innerWidth - this.x + r] : [0, 0]; }
  _drag() {
    const h = this.hub; let s = null;
    h.onpointerdown = e => { s = { x: e.clientX, y: e.clientY, ox: this.x, oy: this.y, mv: false }; h.setPointerCapture(e.pointerId); };
    h.onpointermove = e => { if (!s) return; const dx = e.clientX - s.x, dy = e.clientY - s.y; if (!s.mv && Math.hypot(dx, dy) < 10) return; if (!s.mv) { s.mv = true; this.close(); } this.place(s.ox + dx, s.oy + dy); };
    h.onpointerup = h.onpointercancel = () => { if (s?.mv) { this.h.cfg.wheel = [this.x / innerWidth, this.y / innerHeight]; this.h.changed(true); this.skip = true; setTimeout(() => { this.skip = false; }, 50); } s = null; };
    h.onclick = () => { if (this.skip) return; if (this.h.cfg.tool === 'lasso') this.choose('pen', this.h.cfg.slot); else this.toggle(); };
  }
}

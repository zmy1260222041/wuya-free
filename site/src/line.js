// 屏幕上那一行字。导师的每句话都从这里出来：问题、提示、征询、展示、回答、出错。没有底框，没有按钮，笔和手指直接穿过去。
// 从上到下：正在问的问题（一直留着）→ 他说的话（灰，一行）→ 跟在后面的一句 → 小字说明 → 打字的地方。
// 字尾的“AI 生成”是法规和模型服务商都要求的：有问题就跟着问题，没有就跟着那一句。程序自己说的（出错、还在想）不带。
// 放在屏幕下方或上方，出字之前先挑：不盖住它正在问的地方，不压工具环，也不压他刚写的字。

const HOLD = t => 4000 + [...t].length * 250;      // 读完要多久：和 watch.js 用同一个阅读速度
const CPS = 34;                                    // 每秒写出多少字；整句最多写 2.6 秒
const lane = () => (innerWidth > 560 ? 66 : 88);   // 问题下面留的空档：追加一句时问题不动。窄屏上征询要折成两行
const OFFER_W = 440;                               // 征询那一句的宽度
const HOP = 8000;                                  // 两次让位至少隔这么久，免得字跳来跳去
const hit = (a, b, g = 0) => a[0] < b[2] + g && a[2] > b[0] - g && a[1] < b[3] + g && a[3] > b[1] - g;
const box = r => [r.left, r.top, r.right, r.bottom];

class Slot {
  constructor(el, still) { Object.assign(this, { el, still, text: '', n: 0, names: [], t: 0, raf: 0 }); el.hidden = true; }
  /** 接着写：和已经写出来的开头相同，就从那里往下写，不重来 */
  set(text, { names = [], hold = 0, whole = false } = {}) {
    clearTimeout(this.t); cancelAnimationFrame(this.raf); const L = [...text], O = [...this.text]; let k = 0; while (k < this.n && k < L.length && O[k] === L[k]) k++;
    this.text = text; this.names = names; this.n = this.still || whole ? L.length : k < Math.min(this.n, L.length) * .6 ? 0 : k; if (!this.n) this.lit = false; this.el.classList.remove('off'); this.el.classList.toggle('long', L.length > 90); this.el.hidden = !text; this.paint();
    if (hold && text) this.t = setTimeout(() => this.fade(), hold);
  }
  fade(then) { this.el.classList.add('off'); clearTimeout(this.t); this.t = setTimeout(() => { this.set(''); this.gone?.(); }, this.still ? 0 : 500); }
  run() {
    cancelAnimationFrame(this.raf); const N = [...this.text].length; if (this.n >= N) return; const from = this.n, t0 = performance.now(), v = Math.max(CPS, (N - from) / 2.6);
    const step = () => { this.n = Math.min(N, from + Math.ceil((performance.now() - t0) / 1000 * v)); this.paint(); if (this.n < N) this.raf = requestAnimationFrame(step); }; this.raf = requestAnimationFrame(step);
  }
  /** 还没写到的字先占着位置，写的时候整行不会左右晃。图上的概念用和圈一样的青色 */
  paint() {
    const out = []; let left = this.n; for (const part of this.text.split(/(「[^」]*」)/)) {
      if (!part) continue; const L = [...part], a = L.slice(0, left).join(''), b = L.slice(Math.max(0, left)).join(''); left = Math.max(0, left - L.length);
      const e = document.createElement(this.names.includes(part.slice(1, -1)) ? 'em' : 'span'); e.append(a); if (b) { const g = document.createElement('span'); g.className = 'yet'; g.append(b); e.append(g); } out.push(e);
    }
    // 回答是一截一截来的：标签亮过一次就一直留着，不跟着一明一灭
    if (this.by && this.text) { this.lit ||= this.n >= [...this.text].length; const e = document.createElement('small'); e.className = this.lit ? 'by' : 'by yet'; e.textContent = 'AI 生成'; out.push(e); }
    this.el.replaceChildren(...out);
  }
}

export class Line {
  /** root: #line。say(text)：他打完一句，没办成返回 false。hooks: avoid() → { hard: 工具环和对话按钮, top: 顶栏, toast }；nodes() → 正在问的那几处；ink() → [[框, 是不是最近写的]]；idle()：没有字了；tap()：点了这一行；pen(事件)：笔从打字的地方起笔 */
  constructor(root, { say, avoid, nodes = () => [], ink = () => [], idle = () => { }, tap = () => { }, pen = () => { } }) {
    const q = s => root.querySelector(s), still = matchMedia('(prefers-reduced-motion:reduce)').matches; Object.assign(this, { root, avoid, nodes, ink, idle, still, slot: 'low', hopAt: -1e9, aside: false, kb: 0, offering: false });
    this.q = new Slot(q('.q'), still); this.q.by = true; this.u = new Slot(q('.u'), still); this.a = new Slot(q('.a'), still); this.tipEl = q('.tip'); this.voice = q('.sr'); this.form = q('form'); this.input = q('input'); this.tipEl.hidden = true;
    for (const s of [this.q, this.u, this.a]) s.gone = () => { this.seat(); if (this.empty) this.idle(); };
    this.q.el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); tap(); } };
    this.form.onsubmit = async e => { e.preventDefault(); const t = this.input.value.trim(); if (!t) return this.close(); this.input.value = ''; this.close(); const r = await say(t); if ((r === false || r === null) && !this.input.value) { this.input.value = t; if (r === false) this.open(false); } };      // 没发出去：把字还给他。null：对话已经关了，先留着，再打开时还在
    // 用笔点这一行永远是写字，打字的地方也一样：这一笔转交给画布，也不让系统的随手写接过去
    this.form.addEventListener('pointerdown', e => { if (e.pointerType === 'pen') pen(e); }); this.form.addEventListener('touchstart', e => { if (e.changedTouches[0]?.touchType === 'stylus') e.preventDefault(); }, { passive: false });
    this.input.onkeydown = e => { if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) this.close(); }; this.input.onblur = () => setTimeout(() => { if (document.activeElement !== this.input && !this.input.value) this.close(); }, 120);
  }
  /** 问题、提示、展示。一直留着，直到换成别的或了结；换的时候重新挑位置。pre：先回应他刚写的 */
  ask(text, { pre = '', names = [] } = {}) { const all = [pre, text].filter(Boolean).join('\n'); this.offering = false; this.a.set(''); this.u.set(''); this.q.set(all, { names }); this.q.el.setAttribute('aria-label', `重新圈出这一问：${all}（AI 生成）`); if (!all) { this.seat(); if (this.empty) this.idle(); return; } this.voice.textContent = all + '（AI 生成）'; this.choose(); this.q.run(); }
  /** 跟在问题后面的一句，留到下一句来；空串是收起。offer：在等他答复 */
  add(text, { offer = false } = {}) { this.offering = offer && !!text; this.a.el.classList.toggle('offer', this.offering); if (!text) { if (this.a.text && !this.a.el.classList.contains('off')) this.a.fade(); return; } this._say(text, {}); }
  /** 回答、闲聊：读完就淡掉。done 为 false 时后面还有字要来 */
  say(text, done = true, ai = true) { this.offering = false; this._say(text, { hold: done ? HOLD(text) : 20000 }, done, ai); }
  _say(text, o, done = true, ai = true) { const first = this.empty; this.a.by = ai && !this.q.text; this.u.set(''); this.a.set(text, o); if (done) this.voice.textContent = text + (ai ? '（AI 生成）' : ''); first ? this.choose() : this.seat(); this.a.run(); }
  /** 他说的话：只留一行，太长就留结尾 */
  user(text, done) { if (this.offering || this.a.el.classList.contains('off')) { this.offering = false; this.a.set(''); } const L = [...text], n = Math.max(12, Math.floor(this.width() / 17) - 1); this.u.set(L.length > n ? '…' + L.slice(-n).join('') : text, { whole: true, hold: done ? 3000 + n * 60 : 20000 }); this.empty ? this.choose() : this.seat(); }
  /** 小字说明。ms 为 0 就一直留着；keep 毫秒内不被别的说明顶掉；type：点它就能打字 */
  tip(text, { ms = 12000, keep = 0, type = false } = {}) {
    const now = performance.now(); if (text && now < (this.tipKeep || 0)) return false; clearTimeout(this.tipT); this.tipKeep = text ? now + keep : 0; const first = this.empty; this.tipEl.textContent = text; this.tipEl.hidden = !text; this.tipType = type;
    if (text && ms) this.tipT = setTimeout(() => { this.tip(''); if (this.empty) this.idle(); }, ms); text && first ? this.choose() : this.seat(); return true;
  }
  /** 全部收起。keep：正在打的半句话留着，不然他接着按的键会变成快捷键 */
  clear(keep) { for (const s of [this.u, this.q, this.a]) s.set(''); this.offering = false; this.tipKeep = 0; this.tip(''); this.voice.textContent = ''; this.dodge(false); if (keep && this.typing && this.input.value) return this.seat(); this.form.hidden = true; this.input.blur(); }
  get empty() { return !this.q.text && !this.a.text && !this.u.text && this.tipEl.hidden && this.form.hidden; }

  /* ---------- 打字：没有框，光标就在这一行下面 ---------- */
  open(focus = true) { if (this.tipType) this.tip(''); this.form.hidden = false; this.slot = this.q.text ? 'high' : this.slot; this.seat(); if (focus) this.input.focus({ preventScroll: true }); }      // 键盘要盖住下半屏：先把问题挪到上面
  close() { if (this.form.hidden) return; this.form.hidden = true; this.input.blur(); this.seat(); if (this.empty) this.idle(); }
  get typing() { return !this.form.hidden && (!!this.input.value || document.activeElement === this.input); }

  /* ---------- 摆在哪 ---------- */
  width() { const W = innerWidth; return Math.min(660, W - (W > 760 ? 220 : 32)); }
  /** 文字真正占的范围 [左,上,右,下]，不是整行；没有字就是 null */
  box() {
    let b = null; for (const e of [this.q.el, this.u.el, this.a.el, this.tipEl, this.form]) { if (e.hidden || e.classList.contains('off')) continue; let r = e.getBoundingClientRect(); if (e !== this.form) { const g = document.createRange(); g.selectNodeContents(e); r = g.getBoundingClientRect(); } if (r.width) b = b ? [Math.min(b[0], r.left), Math.min(b[1], r.top), Math.max(b[2], r.right), Math.max(b[3], r.bottom)] : box(r); } return b;
  }
  /** 某个位置能给多宽、放在哪 */
  place(which) {
    const W = innerWidth, H = innerHeight, R = this.root, { top, toast = 0, wheel: w } = this.avoid(), size = v => { R.style.width = v + 'px'; return R.offsetHeight; };
    if (which === 'low') { const width = this.width(), h = size(width), q = this.q.text ? this.q.el.offsetHeight + (this.kb ? 0 : lane()) : 0, all = Math.max(q, h); let base = Math.max(W > 760 ? 66 : 100, this.kb ? this.kb + 10 : 0) + toast;
      if (w && q && Math.abs((w[0] + w[2]) / 2 - W / 2) < (w[2] - w[0] + this.span(width)) / 2 && w[1] < H - base && w[3] > H - base - all) base = H - w[1] + 12;      // 工具环停在下方中间：写在它上面
      return { x: (W - width) / 2, y: Math.max(8, H - base - all), width }; }
    const fit = v => (this.kb ? Math.max(8, Math.min(v, H - this.kb - 10 - R.offsetHeight)) : v);      // 打字时宁可压到工具环，也要看得见自己打的字
    const y = Math.max(62, top + 6); let l = 14, r = W - 14; if (w && w[1] < y + 170 && w[3] > y) { if (w[0] + w[2] < W) l = w[2] + 22; else r = w[0] - 22; }
    if (r - l < 280) { size(W - 32); return { x: 16, y: fit(w[3] + 14), width: W - 32 }; } const width = Math.min(660, r - l); size(width); return { x: Math.max(l, Math.min(r - width, (W - width) / 2)), y: fit(y), width };
  }
  /** 正在问的这一问占多宽，连同之后可能追加的征询：从一开始就按这个宽度让开，追加时才不用挪 */
  span(width) { const g = document.createRange(); g.selectNodeContents(this.q.el); return Math.min(width, Math.max(OFFER_W, g.getBoundingClientRect().width)); }
  put(p) { this.root.style.width = p.width + 'px'; this.root.style.translate = `${Math.round(p.x)}px ${Math.round(p.y)}px`; }
  /** 字变了、窗口变了：还在原来那一处，只重新算大小 */
  seat() { if (!this.empty) this.put(this.place(this.slot)); }
  /** 放在这一处要压到什么。mine：只算他刚写的 */
  cost(which) { this.put(this.place(which)); const b = this.box(), A = this.avoid(); if (!b) return 0; if (this.q.text && !this.kb) { const w = this.span(this.root.offsetWidth) / 2, m = (b[0] + b[2]) / 2; b[0] = Math.min(b[0], m - w); b[2] = Math.max(b[2], m + w); b[3] = Math.max(b[3], this.q.el.getBoundingClientRect().bottom + lane()); } let c = which === 'high' ? 30 : 0; for (const r of A.hard) if (hit(b, r)) c += 1500; for (const n of this.nodes()) if (hit(b, n, 18)) c += 1000; for (const [r, mine] of this.ink()) if (hit(b, r)) c += mine ? 60 : 4; return c; }
  /** 出新话之前挑一处。返回压不压得到所指的地方 */
  choose() { this.seat(); const lo = this.cost('low'), hi = this.cost('high'); this.slot = hi < lo ? 'high' : 'low'; this.hopAt = -1e9; this.seat(); return Math.min(lo, hi) >= 1000; }

  /** 工具环被拖走了、“回去”的按钮后来才冒出来：压着了就换一处 */
  mind() { if (this.empty || this.typing) return; this.cost(this.slot) >= 1500 ? this.choose() : this.seat(); }

  /* ---------- 给笔让位 ---------- */
  near(x, y, m = 44) { const b = !this.empty && this.box(); return !!b && hit([x, y, x, y], b, m); }
  /** 笔落在字旁边：原地淡下去，不躲开。他对着这句话写的时候，字不能跑 */
  dodge(v) { if (v !== this.aside) { this.aside = v; this.root.classList.toggle('aside', v); } }
  /** 停笔以后：压在他刚写的字上了，就换到另一处。隐去、换位、再出现，不滑动 */
  rest() {
    const now = performance.now(), b = this.box(); if (!b || this.offering || this.typing || now - this.hopAt < HOP || !this.ink().some(([r, mine]) => mine && hit(b, r))) return this.dodge(false);
    const was = this.slot, to = was === 'low' ? 'high' : 'low', a = this.cost(was), c = this.cost(to); this.put(this.place(was)); if (c >= a) return this.dodge(false);
    this.hopAt = now; this.root.classList.add('gone'); setTimeout(() => { this.slot = to; this.seat(); this.dodge(false); this.root.classList.remove('gone'); }, this.still ? 0 : 170);
  }
}

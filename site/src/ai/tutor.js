// 导师的“教学脑”：漏洞只记在这里，决定问不问、问哪个、问到第几步、什么时候讲明。
// 纯逻辑，不碰界面、画布和网络，换平台可以原样搬走。依据见 docs/guiding.md。
//
// 阶梯：1 引（开放地问这一步）→ 2 指（换个角度，收窄）→ 3 展示（一两句说清）→ 用户自己写到图上。
// 答得有进展就接着问；换不出更窄的问法了，就问他要展示还是先放下。展示只在他点头之后，问过的每一处都要有结果。

export const KIND = { wrong: '关系', leap: '中间步骤', parts: '作用', apart: '两支的联系', missing: '关键概念', vague: '连线的含义' };
const RANK = { wrong: 6, leap: 5, parts: 4, apart: 3, missing: 3, vague: 1 };
const FALL = {   // 模型写的问题泄了底或带了指责时，改用这些中性问法。每行：[引, 指]
  leap: [(a, b) => `从「${a}」到「${b}」，中间一步一步发生了什么？讲给我听。`, (a, b) => `只看这一步：「${a}」变一点，最先跟着变的是什么？它又怎么影响「${b}」？`],
  wrong: [(a, b) => `照这条线走：要是没有「${a}」，「${b}」会怎样？`, a => `拿一个你见过的例子，照着「${a}」这条线走一遍，每步都对得上吗？`],
  parts: [a => `「${a}」在这里起什么作用？没有它会怎样？`, a => `假如把「${a}」换掉，图上哪一处最先跟着变？`],
  apart: [(a, b) => `「${a}」和「${b}」这两处，谁会影响谁？`, (a, b) => `「${a}」变了以后，「${b}」会不会跟着变？为什么？`],
  missing: [a => `只用图上现有的东西，能把「${a}」讲明白吗？讲到哪一步会停下来？`, a => `有没有一种情况，「${a}」在，结果却没出现？那时差在哪里？`],
  vague: [(a, b) => `「${a}」和「${b}」之间这条线，你会写哪个动词？`, (a, b) => `用一句话把「${a}」和「${b}」连起来念给我听，中间那个词是什么？`],
};
const BLAME = /漏了|遗漏|漏掉|缺了|缺少|少了|写错|画错|不对|错误|你确定|再想想|懂了吗/;
// 起始值，文献没有给出确切数字；调节奏就改这里
export const PACE = {
  quiet: { label: '只在我开口要的时候问', gap: Infinity }, normal: { label: '画完一块停下来时问我', gap: 360e3 }, more: { label: '多陪我想，问得勤一点', gap: 120e3 },
  first: 60e3, settle: 20e3, idle: 8e3, sure: 0.7, sureAsked: 0.5, minNodes: 3, ignored: 120e3, lulls: 3, misses: 2, tries: 5,
};
const clip = (s, n) => { s = String(s ?? '').trim(); return [...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s; };
const HAN = /^\p{Script=Han}$/u;
/** 关键词常被连成一串送来（“反向调整、误差”），拆开才查得出。英文词组里的空格不拆 */
const split = K => [K].flat().filter(Boolean).flatMap(k => String(k).replace(/[[\]"“”]/g, '').split(/[、，;；\n]+|,(?!\d)|(?<=\p{Script=Han})[\s/]+(?=\p{Script=Han})/u)).map(k => k.trim()).filter(Boolean).slice(0, 10);
export const norm = s => String(s ?? '').toLowerCase().replace(/[[\]\s，。、；：？！“”‘’「」『』（）()《》<>.,;:?!'"·\-—→]/g, '');

export class Tutor {
  constructor(now = () => Date.now()) { this.now = now; this.load(null); }
  load(d) { this.gaps = (d?.gaps || []).map(g => ({ ...g, keys: split(g.keys), ...(g.state === 'open' && g.rung >= 3 ? { state: 'closed', by: 'told' } : {}) })); this.n = this.gaps.reduce((m, g) => Math.max(m, +g.id.slice(1) || 0), 0); { const g = this.open; if (g) { g.ask = this._clean(g.ask, g, 0); this._hint(g); } } this.t0 = this.now(); this.lastAsk = 0; this.snub = this.lull = 0; }
  toJSON() { return { gaps: this.gaps.slice(-60) }; }
  get(id) { return this.gaps.find(g => g.id === String(id ?? '').trim().toUpperCase()); }
  /** 正在问的那一个；讲明之后等用户自己写，也算还没结束 */
  get open() { return this.gaps.find(g => g.state === 'open') || null; }
  get held() { return this.gaps.filter(g => g.state === 'held'); }

  /** 文字里有没有泄露还没解开的答案。heard：用户自己已经说过的话，不算泄露；已经弄清的那几处也不算。
   *  strict：单个字的关键词（酶、氧、光）也算。导师自己要说的话用它；闲聊不用，否则一个“光”字就把正常的回答全拦下 */
  leaks(text, g, heard = '', strict = false) {
    if (!g || g.rung >= 3 || g.state === 'closed') return false;
    const known = this.gaps.filter(o => o !== g && (o.state === 'closed' || o.rung >= 3)).map(o => o.answer), t = norm(text), pool = norm([...g.labels, heard, ...known].join('|'));
    const has = (s, short) => s && (!short || s.length > 1 || strict && HAN.test(s)) && t.includes(s) && !pool.includes(s); if (g.keys.some(k => has(norm(k), true))) return true;
    const a = norm(g.answer); if (a.length < 8) return !!has(a, true); for (let i = 0; i + 8 <= a.length; i++) if (has(a.slice(i, i + 8))) return true;
    return false;
  }
  leaksAny(text, heard, strict) { return this.gaps.find(g => (g.state === 'held' || g.state === 'open' || g.state === 'parked') && this.leaks(text, g, heard, strict)) || null; }
  _say(kind, i, labels) { return FALL[kind][i](labels[0], labels[1] || labels[0]); }
  /** 围着 g 说的话，有没有带出它或别处的答案。g 的节点上写的字本来就看得见，不算 */
  spills(text, g, heard = '') { return this.leaks(text, g, heard, true) || !!this.leaksAny(text, g.labels.join('|') + '|' + heard, true); }
  _fit(text, g, heard) { return !!text && !BLAME.test(text) && !this.spills(text, g, heard); }
  _clean(text, g, i) { text = clip(text, 64); return this._fit(text, g) ? text : this._say(g.kind, i, g.labels); }

  /** 记下一个漏洞。返回 {gap} 或 {err} */
  add(a, refs, labels) {
    const kind = RANK[a.kind] ? a.kind : null; if (!kind) return { err: 'kind 不对' };
    const answer = clip(a.answer, 160); if (!answer) return { err: 'answer 不能为空' };
    const at = (a, b) => a.objs.some(o => b.objs.includes(o)), same = this.gaps.find(g => g.state !== 'void' && g.kind === kind && g.nodes.length === refs.nodes.length && refs.nodes.every(n => g.nodes.some(m => at(n, m))));      // 认笔画，不认编号：重新打开后编号会重排
    if (same) { if (same.state === 'held') { same.seen++; same.stale = false; } return { err: `${same.id} 已经记过这一处了` }; }
    if (this.held.length >= 8) return { err: '记下的已经够多了' };
    const g = { id: 'G' + ++this.n, kind, nodes: refs.nodes, labels: labels.map(s => clip(s, 14) || '这里'), answer, keys: split(a.keys), ok: clip(a.ok, 80), derivable: a.derivable !== false, sure: Math.max(0, Math.min(1, +a.sure || 0.6)), at: this.now(), seen: 1, stale: false, state: 'held', rung: 0, tries: 0, miss: 0 };
    g.ask = this._clean(a.ask, g, 0); g.hint = this._clean(a.hint, g, 1); if (g.hint === g.ask) g.hint = this._say(kind, 1, g.labels);
    this.gaps.push(g); return { gap: g };
  }
  /** 图上这些节点改动过：相关的判断要等下一次分析确认后才能用 */
  touch(ids) { for (const g of this.held) if (g.nodes.some(r => r.objs.some(o => ids.has(o)))) g.stale = true; }
  /** 一次分析结束且没有撤掉的，算又确认了一次 */
  confirm(before) { for (const g of this.held) if (before.has(g.id)) { g.seen++; g.stale = false; } }

  /** 从记下的里面挑下一个。visible(g)：它在不在用户眼前；only(g)：只在这些里面挑 */
  pick({ asked = false, visible = () => true, only = () => true } = {}) {
    const min = asked ? PACE.sureAsked : PACE.sure;
    return this.held.filter(g => !g.stale && g.sure >= min && only(g) && (asked || visible(g) && !this.faded(g.kind))).sort((a, b) => (visible(b) - visible(a)) * 3 + RANK[b.kind] * b.sure - RANK[a.kind] * a.sure)[0] || null;
  }
  /** 这类问题最近三次都是一问就自己想通：不用再主动提醒 */
  faded(kind) { const L = this.gaps.filter(g => g.kind === kind && g.state === 'closed' && g.askedAt).slice(-3); return L.length === 3 && L.every(g => g.by === 'self' && g.rung === 1); }
  /** 能不能主动开口。这是单独的一道闸，不交给模型决定 */
  gate({ pace = 'normal', idle, nodes, busy, visible }) {
    const P = PACE[pace] || PACE.normal, now = this.now(); if (P.gap === Infinity || busy || this.open || this.snub >= 2 || this.lull >= PACE.lulls) return null;
    if (idle < PACE.idle || nodes < PACE.minNodes || now - this.t0 < PACE.first) return null;
    if (this.lastAsk && now - this.lastAsk < P.gap * (1 + this.lull)) return null;
    const g = this.pick({ visible }); return g && (now - g.at >= PACE.settle || g.seen > 1) ? g : null;
  }

  /** 开始问。asked：用户自己要求的。原来开着的那一问不能悄悄没了：算先放下，图上留着空心的小点。记下之后又多了别的记录，所以问之前再查一遍泄底 */
  start(g, asked = false) {
    const o = this.open; if (o && o !== g) this._leave(o); g.state = 'open'; g.rung = Math.max(1, g.rung); this.lastAsk = g.askedAt = this.now(); g.asked = asked; if (asked) this.engaged();
    if (g.rung === 1) g.ask = this._clean(g.ask, g, 0); if (g.rung === 2) this._hint(g); return g;
  }
  _hint(g) { g.hint = this._clean(g.hint, g, 1); if (g.hint === g.ask) g.hint = this._say(g.kind, 1, g.labels); }
  text(g) { return g.rung >= 3 ? g.answer : g.rung === 2 ? g.hint : g.ask; }
  /** 上一级台阶：'step' 换了个更窄的问法；'offer' 没有更窄的了（或图上推不出来，盘问没用），该问他要不要直接展示；'told' 已经展示过 */
  step(g) { this.engaged(); if (g.rung >= 3) return 'told'; if (g.rung >= 2 || !g.derivable) return 'offer'; g.rung = 2; this._hint(g); return 'step'; }
  tell(g, text) { this.engaged(); g.rung = 3; if (text) g.answer = clip(text, 120); return g; }
  /** 用户回答之后。partial：说对了一部分，不算没想到，换个更窄的问题接着问。heard：他自己说过的话。返回 'got' | 'step' | 'offer' */
  judge(g, verdict, next, heard) {
    this.engaged(); g.tries++; if (verdict === 'got') { this.lastAsk = this.now(); g.state = 'closed'; g.by = g.rung >= 3 ? 'told' : 'self'; g.done = this.now(); return 'got'; }
    if (g.rung >= 3) return 'told'; const old = this.text(g); g.miss = verdict === 'partial' ? 0 : g.miss + 1;
    if (g.miss >= PACE.misses || g.tries >= PACE.tries || !g.derivable) return 'offer';
    next = clip(next, 64); let q = this._fit(next, g, heard) ? next : ''; if (g.rung < 2) { g.rung = 2; if (q && q !== old) g.hint = q; else this._hint(g); return 'step'; }
    if (!q && next) q = this._say(g.kind, 1, g.labels); if (!q || q === old || q === g.ask) return 'offer'; g.hint = q; return 'step';      // 问过的不重复问；换不出新角度就征询。新的一问泄了底，不等于他没想到：改用中性的问法
  }
  /** 他有回应：之前没理会的都不计了 */
  engaged() { this.snub = this.lull = 0; }
  /** 不再开着：讲过的算结束，没讲的算先放下 */
  _leave(g) { this.lastAsk = this.now(); if (g.rung >= 3) { g.state = 'closed'; g.by = 'told'; g.done = this.now(); } else g.state = 'parked'; }
  /** 先放下。silent：他没说要放下，只是没回应（可能走开了，也可能还在想）：不当成拒绝，只是放慢；连着几次都这样才不再主动问 */
  park(g, silent = false) { this._leave(g); if (g.state === 'parked') { if (silent) this.lull++; else { this.snub++; this.lull = 0; } } }
  resume(g) { return this.start(g, true); }
  /** 误判，或已经补上 */
  drop(g, why = '') { const was = g.state; g.state = why === 'filled' ? 'closed' : 'void'; if (g.state === 'closed') { g.by = 'self'; g.done = this.now(); } return was; }
}

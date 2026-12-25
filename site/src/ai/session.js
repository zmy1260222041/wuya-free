// 编排：什么时候看、什么时候开口、谁来说。没有按钮：问出去以后，由 Watch 看他动不动笔、说不说话，决定读、征询、展示还是放下。
// “脑”负责看图诊断（只写私下记录）；Tutor 决定问什么、问到第几步；“嘴”（实时语音会话）负责听和说，它不知道答案。
// 没有实时会话时，用 听写 → 脑 → 朗读 的流式回路代替。
import { ProviderError, netError } from './errors.js';
import { encodeJpeg } from './image.js';
import { Actions, TOOLSET } from './actions.js';
import { PACE, norm } from './tutor.js';
import { TASK, brainMessage, brainSystem, voiceSystem } from './prompt.js';
import { ANSWER, ASIDE, GREET, WEI, WAIT, Watch, bare, hail, intent, sure, toMe } from './watch.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const LOOK_GAP = 20000;     // 两次后台诊断至少间隔
const PEN_IDLE = 4000;      // 停笔多久才去看
const CALM = 1200;          // 看完了要开口之前，笔至少停这么久
const WANT = /展示|演示|答案|揭晓|公布|直接(?:说|讲|告诉)|告诉我|讲(?:讲|给|一下|吧)|解释|没(?:有)?(?:学|听|见)过|放弃/;      // 他真的开口要讲了
export const OFFER = '需要我直接展示吗，还是先放下这个知识点？';
const READ_GAP = 6000;      // 两次读他的回答至少间隔
const THRIFT = { idle: [0, 0, 0, 8e3, 15e3], busy: [0, 0, 0, 8e3, 12e3], gap: 8000, reads: 4, replies: 6, talk: 8 };      // 用的是他自己额度的平台（claude.ai 页面）：同一问最多读几次；多出来的留给征询之后写的那一两个字
const SAID = { cmd: 500, open: 2600, idle: 1100 }, DONE = { cmd: 0, open: 1500, idle: 900 }, LONG = { open: 10e3, idle: 5000 };      // DONE：耳朵自己会断句的，用这一组，从他说完那一刻算起：听写花掉的时间已经在等了。LONG：旁边一直有响声，也最多攒这么久
const HOLD = 5e3, MISS = 3, BROKE = '刚才没连上，再说一次好吗？';      // HOLD：他一直在说话，导师要说的最多等这么久。MISS：连着几句都没听成，才当听写坏了       // 听写停多久算说完：整句就是一句口令的马上办；有一问开着时多半在边想边说，多等一会儿
const HEAR = 3500;          // 听到半句话之后，这么久内都当他还在说：听写最迟 2 秒多会给出定稿
const TWICE = 2000;         // 语音模型在这么短时间里连着要两次提示，算一次

export class Assistant {
  /**
   * @param h { board, cam, layer, perc, fly, saved(), penDown():bool, typing?():bool, away?():bool 注意力不在画布上, picked?():圈中的笔画 id, beside?(笔画 id):bool 写在屏幕上那行字旁边, sentencer, auto:bool, pace, lang,
   *            makeBrain():Promise<Brain>, makeLive(hooks):Promise<{live,mic}|null>, makeEars(brain):Promise<Ears>, makeMouth():Promise<Mouth|null> }
   * @param ui { state(s), caption(who,text,done,这句已经显示过), error(ProviderError), ask(gap, 问的话, 前一句；null 是收起), add(追加在问题后面的话；空串是收起) }
   */
  constructor(h, ui) {
    this.h = h; this.ui = ui;
    this.lines = []; const watch = this.watch = new Watch(), put = t => { this.first(); this.say('ai', t); this.lines = [...this.lines.slice(-3), norm(t)]; }, said = t => { this.act.acts++; put(t); ui.caption('ai', t, true); this.utter(t); };
    this.act = new Actions({ board: h.board, cam: h.cam, layer: h.layer, perc: h.perc, fly: h.fly, changed: () => {
        if (watch.id && this.tutor.open?.id !== watch.id) { const g = this.tutor.get(watch.id); this.late = g?.state === 'parked' ? { g, t: performance.now(), ids: new Set(), reads: watch.reads, offers: watch.offers, said: true } : null; watch.end(); ui.ask(null); }      // 刚放下的那一问先记着：他改口说“还是展示吧”，指的就是它
        h.saved();
      }, said,
      asked: (g, t, pre) => { this.inkFrom = 0; this.inked.clear(); this.begin(g); const a = [pre, t].filter(Boolean).join(' '); put(a); ui.ask(g, t, pre); this.utter(a); },
      // 听写在朗读时听不见他说话，念这一句会把他抢着答的“展示”吞掉：只写在屏幕上，不念
      offer: (g, pre) => { watch.offer(); const a = pre + OFFER; put(a); ui.add(a); if (!this.earsOn) this.utter(a, '他说要看，就调用 tell；说先放下，就调用 park；他接着想，就安静地等。'); else if (performance.now() - (this.toldAt || -1e9) < 12e3) this.utter([pre, '要我直接展示吗，还是先放下？'].filter(Boolean).join(' ')); return a; },      // 听着的时候：没动静才问的只写不念；他刚说了话、正等着听的，念一句短的
      solved: (g, t) => { ui.ask(null); said(t); }, nudge: t => { put(t); ui.add(t); this.utter(t); } });
    this.tutor = this.act.tutor;
    this.eyes = false; this.ears = false; this.voice = true;
    this.log = []; this.changed = new Set(); this.lastInk = 0; this.lastLook = -1e9; this.seen = new Map();
    this.inked = new Set(); this.inkFrom = this.inkedAt = 0;      // 问了以后新画的笔画；从什么时候起一直在画别的
    this.job = null; this.live = null; this.sink = null; this.st = 'off'; this.sent = 0; this.lastSig = ''; this.era = 0; this.hearing = 0;      // era：按一次停加一，之前没做完的都不再开口
    h.board.on(({ type, op }) => {
      if (type === 'load') { this.changed.clear(); this.seen.clear(); this.inked.clear(); this.inkFrom = 0; this.late = null; watch.end(); return; } if (this.act.wiping) { for (const o of op.del) this.changed.delete(o.id); return; }
      const S = new Set(), now = performance.now(); for (const o of op.add) S.add(o.id); for (const u of op.upd) S.add(u.id); for (const o of op.del) S.add(o.id);
      if (!this.inked.size) this.inkedAt = now; if (now - this.lastInk > PACE.ignored) this.inkFrom = 0;      // 中间停了很久是在想，不算一直在画别的
      this.tutor.touch(S); for (const id of S) { this.changed.add(id); this.inked.add(id); } this.lastInk = now; this.dirty = true;
      if (op.del.length || op.upd.length) this.cut = true; const pen = type === 'do' && op.add.length === 1 && !op.del.length && !op.upd.length && op.add[0].k === 'ink';      // 只有新写的一笔才算“写了东西”：撤销、移动、橡皮留下的半截都不是
      const was = watch.offered; if (pen) { watch.ink(op.add[0].id); h.layer.clear(m => m.kind === 'point'); if (this.late) this.late.ids.add(op.add[0].id); } else watch.edit(); if (was && !watch.offered) ui.add('');
    });
    this.timer = setInterval(() => this.tick(), 500);
  }
  set(s) { if (s === this.st) return; this.st = s; this.ui.state(s); }
  /** 手上没有要紧活时的状态；有就还是“在想” */
  idleState() { return this.job && this.job.type !== 'look' && !this.job.ctl.signal.aborted ? 'thinking' : this.live || this.earsOn ? 'listening' : this.eyes ? 'watching' : 'off'; }
  say(who, text) { text = text.trim(); if (!text) return; const l = this.log[this.log.length - 1]; if (l && l.who === who && performance.now() - l.t < 4000) { l.text = (l.text + ' ' + text).slice(-600); l.t = performance.now(); return l; } const n = { who, text: text.slice(0, 600), t: performance.now() }; this.log.push(n); if (this.log.length > 12) this.log.shift(); return n; }
  /** 刚才那几句不是跟它说的：从对话里拿掉，下一次不再发给模型 */
  unsay(q) { const M = this.mine || []; this.mine = M.filter(([, t]) => !q.includes(t)); for (const [l, t] of M) if (l && q.includes(t)) { l.text = l.text.replace(t, '').trim(); if (!l.text) this.log = this.log.filter(x => x !== l); } }
  fail(e) { e = netError(e); if (e.code === 'aborted') return; this.failAt = performance.now(); this.ui.error(e); }
  heard(x = '') { return this.log.filter(l => l.who === 'user').map(l => l.text).join(' ') + ' ' + x; }

  /** 把一句话说出来。语音助手自己发起的动作（sink）不在这里出声，由它自己说。how：告诉语音助手接下来怎么办 */
  utter(text, how = '') {
    if (this.sink) { this.sink.push(text); return; } const era = this.era, n = this.uttered = (this.uttered || 0) + 1, on = () => era === this.era && n === this.uttered;
    if (!this.voice) { if (how && this.live) this.live.context(`（系统）屏幕上刚问过他：“${text}”${this.live.caps.tools ? how : ''}`); return; }
    if (this.ears && !this.up && !this.earsOn) { this.opening.then(() => { if (on()) this.utter(text, how); }); return; }      // 语音正在连：等定了由谁说再说，免得朗读声又被刚打开的麦克风听进去
    if (this.live) { const t = `（系统）把这句话自然地说给用户，照原意，不要加别的：“${text}”${how && this.live.caps.tools ? how : ''}`; this.live.caps.textIn ? this.live.say(t) : this.live.context(t); return; }
    this.talker().then(m => { if (on() && this.voice && m) { this.cede(); this.due = []; this.aloud(text); } }).catch(() => { });
  }
  /** f 里要说的话收进 box，由调用的人带回去说。f 必须是同步的：跨过 await 的话，别处要说的也会被收走 */
  into(box, f) { const keep = this.sink; this.sink = box || keep; try { return f(); } finally { this.sink = keep; } }

  /* ---------- 开关 ---------- */
  setEyes(on) { this.eyes = on; this.owe = this.owed = this.unheard = false; this.stray = 0; if (on) { this.lastLook = performance.now(); this.dirty = true; this.lastSig = ''; this.limited = false; this.unseen = this.blank = 0; this.readAt = -1e9; this.tutor.engaged(); } else { this.watch.offered = 0; this.watch.reply = this.watch.was = false; if (this.job?.type === 'look') this.job.ctl.abort(); } this.set(this.idleState()); }      // 关掉以后，刚才那句征询就不作数了
  /** 关掉立刻没声音；已经在路上的回答只留字幕 */
  setVoice(on) { this.voice = on; if (!on) this.hushUp(); this.live?.setMuted?.(!on); }

  /** 打开耳朵：能用实时会话就用，否则走流式回路。返回听上了没有；没听上的原因交给 ui.error */
  openEars() { return this.ears ? this.opening : (this.opening = this._listen()); }
  async _listen() {
    this.ears = true; this.set('connecting'); const run = (this.earRun = (this.earRun || 0) + 1), mine = () => this.ears && run === this.earRun; let made = null, up = false, told = -1e9;
    const over = () => {      // 用了一阵自己断的，要说一声。没连上的不在这里说：适配器先收摊再抛错，原因在下面的 catch 里
      if (!up) return; const said = performance.now() - told < 1500; this.closeEars(); if (!said) this.fail(new ProviderError('closed', 'live session ended', '语音对话断开了，需要时再打开一次'));
    };
    try {
      made = await this.h.makeLive({
        onState: s => { if (!mine()) return; if (s === 'closed') return over(); this.liveSt = s; if (!this.job || this.job.type === 'look' || s === 'speaking') this.set(s); else if (this.st === 'speaking') this.set('thinking'); },      // 后台看图不占状态；别的活干完再补上
        onUser: (d, { done }) => { if (!mine()) return; if (bare(d)) this.spoke(); this.uBuf = (this.uBuf || '') + d; this.ui.caption('user', this.uBuf, done); if (done) { this.say('user', this.uBuf); this.missedCue(this.uBuf); this.uBuf = ''; } },
        onText: (d, { done }) => { if (!mine()) return; this.aBuf = (this.aBuf || '') + d; if (!this.watch.offered && !this.echoes(this.aBuf, done)) this.ui.caption('ai', this.aBuf, done); if (done) { this.say('ai', this.aBuf); this.aBuf = ''; } },      // 正在征询：他一开口、一动笔征询就作废，所以这时候助手说的只会是在念征询，怎么换说法都不写第二遍
        onTool: c => { this.toolAt = performance.now(); return mine() ? this.liveTool(c) : '会话已结束'; },
        onInterrupted: () => { if (this.aBuf) { this.say('ai', this.aBuf + '（被打断）'); this.aBuf = ''; } },
        onDelegate: t => (mine() ? this.delegate(t) : ''),
        onError: e => { if (mine()) { told = performance.now(); this.fail(e); } },
      });
      if (!mine()) { made?.live.close(); made?.mic?.close(); return false; }
      if (made) {
        this.live = made.live; this.mic = made.mic; made.mic?.track?.addEventListener('ended', () => { if (this.mic !== made.mic) return; this.closeEars(); this.fail(new ProviderError('mic', 'track ended', '麦克风断开了，请重新打开')); }); const tools = made.live.caps.tools ? TOOLSET.live : [];
        await made.live.connect({ system: voiceSystem({ tools: tools.length > 0, textIn: made.live.caps.textIn }), tools, mic: made.mic });
        if (!mine()) return false; up = this.up = true; this.live.setMuted?.(!this.voice); this.lastSig = ''; this.pushLive(true);
      } else await this.startLoop(mine);
      if (mine()) this.set(this.idleState());
    } catch (e) { if (mine()) { this.closeEars(); this.fail(e); } }
    return mine();
  }
  closeEars() {
    this.ears = this.earsOn = this.up = false; const l = this.live, m = this.mic; this.live = this.mic = null; this.liveSt = '';
    l?.close(); m?.close(); this.earImpl?.stop(); this.earImpl = null; this.hushUp(); this.uBuf = this.aBuf = this.pend = ''; this.hearing = 0; clearTimeout(this.utt);
    this.set(this.idleState());
  }
  stop() { this.era++; this.left = this.queue = ''; this.job?.ctl.abort(); this.live?.stop(); this.hushUp(); this.set(this.idleState()); }

  /* ---------- 流式回路：听写 → 脑 → 朗读 ---------- */
  async startLoop(mine) {
    const brain = await this.brain(), ears = await this.h.makeEars(brain); if (!mine()) { ears.stop(); return; } this.earImpl = ears; this.pend = ''; this.misses = this.hollow = 0; this.flow = this.lost = false; this.kept = [];
    const W = ears.ends ? DONE : SAID, send = ms => { clearTimeout(this.utt); if (this.pend) ms = Math.min(ms, Math.max(0, (this.pendAt || 0) + LONG[this.tutor.open ? 'open' : 'idle'] - performance.now(), this.slow())); this.utt = setTimeout(() => { const q = this.pend; this.pend = ''; this.flow = performance.now() < this.hearing; if (q) this.ask(q, q, true); }, ms); };
    await ears.start({
      lang: this.h.lang,
      onDeaf: () => { if (mine()) this.ui.deaf?.(); },
      onPartial: t => { const back = this.hollow > 1 ? [] : this.mouth?.take?.() || []; if (back.length) { this.due = [...back, ...(this.due || [])]; this.dueAt = performance.now(); this.quiet = 0; clearTimeout(this.dueT); this.dueT = setTimeout(() => this.aloud('')); }      // 要念的还没出声，他先开口了：收回来，等他说完
        if (!t && this.hollow) { if (this.hollow < 2) this.hearing = performance.now() + HOLD; return; } if (t && this.speaking()) return; if (t) { this.spoke(); this.flow = true; }      // hollow：上一段响声里没有话，这一段多半也没有，别为它一直等着
        const ms = t ? HEAR : 30000; this.hearing = performance.now() + ms; this.ui.caption('user', (this.pend + ' ' + t).trim(), false); send(ms); },      // 没有文字的是“有人在说话”，之后必有一次定稿
      onSent: () => { if (!this.hollow) this.ui.caption('user', this.pend || '听到了，正在转成字…', false); },
      onFinal: (t, more = false, at = {}) => {      // more：他已经在说下一句了。at：{ ago 说完多久了, ms 说了多长, by 谁听写的 }
        if (WEI.test(t.trim())) t = '喂喂喂';
        const lost = this.lost && !more; if (!more || t) this.lost = false;      // lost：前一句没听成，那时他正说着这一句。这一句有话就答它，没有话才请他再说
        this.misses = 0; this.hollow = t ? 0 : (this.hollow || 0) + 1; if (!t) this.flow = false; this.h.heard?.(t ? at.by || 'here' : 'none', at.ms, at.ago); if (t) { this.endAt = performance.now() - (at.ago || 0); this.bits = [...(this.bits || []), t].slice(-12); }
        this.hearing = more ? performance.now() + (t ? 30000 : HOLD) : 0; if (!this.pend) this.pendAt = performance.now();    // 导师说话时耳朵是关的，这时才回来的听写是他先说的，不能丢
        const off = !!this.watch.offered || this.watch.reply; if (t) this.spoke(); const k = intent(t, off); if (k === 'wait' && this.pend) { this.say('user', this.pend); this.pend = ''; } if (k && k !== 'wait' && this.pend && !this.stray && this.full() > 0 && (this.tutor.open ? k !== 'hint' || this.tutor.open.rung < 3 : k === 'next')) { this.pendTill = 0; this.ask(t, t, true); return; } this.pend = this.stray && k && k !== 'wait' ? t : (this.pend + ' ' + t).trim(); this.ui.caption('user', this.pend, true);
        const o = !!this.tutor.open; if (!bare(this.pend) && !off) { this.pend = ''; if (lost) this.again(); return; }      // 只有“嗯”“呃”：在想，不接话。刚征询过，“我要”也是一句答复
        this.chatty = (this.stray || 0) > 2 && !this.bitsOf(this.pend).some(x => this.toMe(x)); const ms = more && t ? 30000 : intent(this.pend, off) ? W.cmd : Math.max((o ? W.open : W.idle) - (at.ago || 0), 0, this.slow()); this.pendTill = performance.now() + Math.min(ms + 300, o ? THRIFT.gap : 1200); if (!more && ms > HOLD) { if (this.full() > HOLD && (!this.stray || this.sure(this.pend))) this.ui.rush?.(); this.ui.caption('user', this.pend, false); } send(ms);      // 额度有限的平台：接连几句攒在一起问；连着几次说的都和图无关（多半是旁人在聊天），隔得更久；有问题开着时他随时可能答，少隔一点
      },
      onMiss: (e, more = false) => {      // 一句没听成：耳朵还开着，请他再说一遍。连着几句都不成，或额度、key 有问题，才算听不了
        if (!mine()) return; this.h.heard?.('miss'); if (e.offline || e.spent || /^(quota|auth|config)$/.test(e.code) || (this.misses = (this.misses || 0) + 1) >= MISS) return this.earError(e); if (more) { this.lost = true; return; } this.lost = false; this.hearing = 0; if (this.pend) { this.unheard = true; send(0); } else this.again();      // 前面还压着一句：先送它。它要是旁人说的，没人接，就轮到请他重说
       
      },
      onError: e => { if (!mine()) return; this.earError(e); },
    });
    if (mine()) this.earsOn = true;
  }
  earError(e) { this.closeEars(); this.fail(/^(network|server|closed)$/.test(e.code) ? new ProviderError('mic', e.message, e.hint) : e); }      // 听写服务出的问题也归到“听不了”；key 和额度的问题照原样报
  /** 额度有限的平台：还要等多久才能再问一次。一分钟最多那么几句；连着几句都是旁人在聊天，就隔得更久，冲着导师说的除外 */
  toMe(t) { return toMe(t, !!this.tutor.open); }
  /** 肯定是跟它说的：模型说“不是跟我说的”，也要回 */
  sure(t) { return this.bitsOf(t).some(sure); }
  /** 几句连在一起送去的，拆回一句一句：旁人说完，他紧接着喊“喂喂喂”，那一声要单独认 */
  bitsOf(t) { return [t, ...(this.bits || []).filter(b => t.includes(b) && (t.endsWith(b) || !GREET.test(b)))]; }      // 单单一声“喂”“你好”，后面还有话的，招呼的是后面那个人：“喂”“妈，我晚点回去”
  /** 一分钟最多答那么几句：满了，还要等多久 */
  full() { if (this.h.auto) return 0; const now = performance.now(), L = this.asks = (this.asks || []).filter(t => now - t < 60e3); return L.length >= THRIFT.talk ? L[0] + 60e3 - now : 0; }
  slow() { if (this.h.auto) return 0; const now = performance.now(); return Math.max(this.full(), this.bitsOf(this.pend).some(x => this.toMe(x)) ? 0 : (this.tutor.open ? THRIFT.busy : THRIFT.idle)[Math.min(this.stray || 0, 4)] - now + (this.askAt || -1e9)); }
  /** 念出来。他正在说话，就等他说完再念；他说的是新的一句，ask 会把没念的丢掉。等多久：只是有响声、听不出话，等 HOLD；他真的在往下讲（flow：话还没断就先送去问了），等五倍 */
  aloud(text, at = performance.now()) { if (text) { if (!this.due?.length) this.dueAt = at; (this.due ||= []).push(text); } clearTimeout(this.dueT); if (!this.voice || !this.due?.length) { this.due = []; return; } if (this.talking() && performance.now() - this.dueAt < (this.stray ? 1 : this.pend || this.flow ? 5 : this.hollow ? 1 : 3) * HOLD) { this.dueT = setTimeout(() => this.aloud(''), 150); return; } for (const t of this.due.splice(0)) this.mouth?.speak(t); }
  /** 有一句没听成。前一句的回答还排着没念：念完它再请他重说，屏幕上也留着它 */
  again() { const t = '刚才那句我没听清，再说一次好吗？'; if (this.due?.length) this.aloud(t); else if (this.kept?.length && this.job?.type === 'reply') this.kept.push(t); else this.act.h.said(t); }
  /** 只念不写：屏幕上已经写着更细的（出了什么错） */
  murmur(t) { const era = this.era; this.lines = [...this.lines.slice(-3), norm(t)]; if (this.voice && !this.live) this.talker().then(m => { if (m && era === this.era && this.voice) this.aloud(t); }).catch(() => { }); }
  hushUp() { this.due = []; this.over = false; this.mouth?.stop(); }
  cede() { if (this.over) { this.over = false; this.mouth?.stop(); } }
  speaking() { return !!this.mouth?.speaking || performance.now() < (this.quiet || 0); }
  /** 他正在说话，或刚说完还没送出去。这时不出声，也不冒出新问题。攒着慢慢发的闲话不算 */
  talking() { return !!this.pend && performance.now() < this.pendTill || !!this.uBuf || performance.now() < this.hearing; }
  async talker() {
    if (!this.voice || this.live) return null;
    if (this.mouth === undefined) { this.mouth = await this.h.makeMouth(); if (this.mouth) this.mouth.onSaid = r => { this.h.voiced?.(r); if (!r.ok) this.ui.mute?.(); }; this.mouth?.onState(s => { if (s === 'speaking') this.set('speaking'); else { this.quiet = performance.now() + 350; if (this.st === 'speaking') this.set(this.idleState()); } }); }
    return this.mouth;
  }

  /* ---------- 脑 ---------- */
  async brain() { return (this._brain ||= await this.h.makeBrain()); }
  reset() { this._brain = null; this.limited = null; this.unseen = 0; this.readAt = -1e9; this.mouth?.stop(); this.mouth = undefined; if (this.ears) this.closeEars(); }

  /** 拍快照：当前屏幕 + 屏幕上看不清的其他视图 */
  async shots(limit, all, { shots = limit, bytes = 700_000 } = {}) {
    limit = Math.min(limit, shots);
    const P = this.h.perc.analyse(), v = P.view(), out = [], fresh = f => (this.seen.has(f.sig) ? 0 : 1);
    const add = async (f, caption) => { const im = await encodeJpeg(P.shoot(f), { maxEdge: 1280, maxBytes: bytes }); out.push({ ...im, caption }); };
    await add(v, '图：用户屏幕上现在看到的画面。');
    const rest = P.frames.filter(f => !P.covered(f)).sort((a, b) => (fresh(b) - fresh(a)) || a.band - b.band);
    for (const [i, f] of rest.entries()) { if (out.length >= limit) { this.skipped = rest.length - i; break; } if (!all && !fresh(f) && out.length > 2) break; await add(f, `图：视图 ${f.id}${f.parent ? `（在 ${f.parent} 里面放大后的内容）` : ''}。`); }
    return out;
  }
  changedNodes() { const P = this.h.perc.analyse(), S = new Set(); for (const id of this.changed) { const l = P.label.get(id); if (l) S.add(l); } return S; }
  /** 等他手停下、话说完。gone()：不用再等了，这时返回 false。asked：他自己要的，只等停笔：旁边一直有人说话，不能让他一直等 */
  async calm(gone, asked) { while (!gone() && (this.h.penDown() || performance.now() - this.lastInk < CALM || !asked && this.talking())) await sleep(200); return !gone(); }

  /**
   * 一次脑力活。type: look（后台诊断）| guide（用户要我问）| read（他写了一阵停下来，读一次）| check（语音助手转述他的回答）| reply（用户说话）| delegate（语音助手转交）
   * sink：要说的话收进去，由语音助手说。part：用户圈出的节点；read 时是他新写的节点。
   * 返回说了什么；被叫停的返回 null，和“看完了，没什么要说”不是一回事
   */
  async think(type, text = '', max = 4, { sink = null, part = null, cmd = null, beside = false, spoken = false, far = false } = {}) {
    if (this.job && type === 'look') return ''; const era = this.era; while (this.job) { this.job.ctl.abort(); await this.job.done; } if (era !== this.era) return null;
    const ctl = new AbortController(), gone = () => ctl.signal.aborted; let fin; const job = this.job = { ctl, type, far, at: performance.now(), done: new Promise(r => { fin = r; }) };
    this.missed = 0; const quiet = type === 'look', reading = type === 'read', chat = type === 'reply' || type === 'delegate', K = this.tutor, heard = this.heard(text), acts = this.act.acts, mark = this.uttered || 0; if (this.st !== 'speaking' && !quiet) this.set('thinking');
    const own = !sink || type === 'delegate' && !this.live?.caps.textIn;      // 正文由界面显示。交给语音助手说的就不显示；它中途收不到文字的话，还得界面来
    const open = !!K.open, tools = TOOLSET[type].filter(t => open || t.name !== 'judge'), cx = { left: max, heard, cmd, talk: spoken && !sink, want: !!this.watch.offered || this.watch.reply || WANT.test(text), spent: () => this.watch.offers >= WAIT.offers }, seen = new Set(), before = new Set(K.held.map(g => g.id)), asking = K.open?.id, rung = K.open?.rung, asked = !!this.watch.offered || this.watch.reply || reading && this.replied; if (chat) this.watch.reply = false; let out = '', raw = '', none = false, by = false, leak = null, moved = false, late = false;
    const exec = async c => {
      if (seen.has(c.id) || gone()) return; seen.add(c.id); if (chat && spoken && ASIDE.test(raw)) { by = true; return; }      // 已经说了是旁人的话，后面叫的工具一概不办：不能因为“我晚点回去”就把这一问放下
      const ink = this.lastInk; if ((quiet || reading) && !await this.calm(gone)) return;
      if (c.name === 'judge' && !moved && (K.open?.id !== asking || K.open?.rung !== rung)) { cx.quiet = late = true; return; }      // 等结果的时候这一问已经了结、换了，或换过问法：迟到的判断不作数
      if (reading && (this.watch.unread || ink !== this.lastInk) && !/^(got|show|skip)$/.test(c.args?.verdict)) { this.watch.redo(); return; }      // 读的时候他又接着写了：这个判断说的是刚才，等他停下再读一遍
      if (reading && this.watch.unread) cx.more = [...this.watch.ids].slice(-this.watch.unread);      // 读图时他又写的
      const step = c.name === 'judge', n = this.act.acts; if (!tools.some(t => t.name === c.name) || step && moved) return;      // 一次回应最多走一级：连着两个 hint 会直接走到答案
      if (cx.talk) this.toldAt = performance.now(); const r = this.into(sink, () => this.act.run(c, cx)) || ''; if (step) { moved = this.act.acts > n; this.watch.again = 0; if (!quiet && !(spoken && cx.verdict === 'other')) this.heed(cx); } if (c.name === 'gap' && !/^已私下记|已经|够多/.test(r)) this.missed++;
    };
    let chain = Promise.resolve(); const queue = c => (chain = chain.then(() => exec(c)));
    try {
      const brain = await this.brain(), mouth = chat && !sink ? await this.talker().catch(() => null) : null, changed = this.changedNodes(), sigs = this.h.perc.analyse().frames.map(f => f.sig), rev = this.h.board.rev; if (gone()) throw new ProviderError('aborted');
      const images = await this.shots(type === 'guide' ? 6 : 4, type === 'guide', brain); if (cmd) { const s = this.h.perc.snip(cmd); if (s) images.push({ ...await encodeJpeg(s, { maxEdge: 520, maxBytes: 120_000 }), caption: '图：他最后写的几笔，单独画出来。' }); } if (gone()) throw new ProviderError('aborted');
      const structure = this.h.perc.describe(changed) + (this.skipped ? `\n（还有 ${this.skipped} 个视图这次没有附图）` : ''); this.unshown = this.skipped || 0; this.skipped = 0;
      // 正文逐句过一遍泄底检查，再显示和朗读。连着前面的一起查：答案可能被逗号切成两句。朗读前再看一眼开关：他可能刚关掉声音，或正在说话
      const sp = chat ? this.h.sentencer((s, t = s) => {
        if (chat && !out) { s = s.replace(ANSWER, ''); t = t.replace(ANSWER, ''); } if (leak || by || !s.trim() || gone()) return; if (!out && /^[无無][。.]?$/.test(s.trim())) { none = true; return; } if (!out && ASIDE.test(s)) { by = true; return; }
        leak = K.leaksAny(out + s, heard); if (leak) return; out += t; this.first(); if (own) this.ui.caption('ai', out, false); if (this.voice && mouth) { this.cede(); this.aloud(s); }
      }) : null;
      const res = await brain.complete({
        system: brainSystem(), messages: brainMessage({ structure, images, gaps: this.act.forPrompt(), log: this.log, task: TASK[type]({ text, max, open, part, cmd, beside, picked: this.picked(), offered: asked, spoken }) }),
        tools, signal: ctl.signal, onCall: queue, onText: d => { raw += d; sp?.push(d); },
      });
      for (const c of res.calls) queue(c); await chain; if (gone()) throw new ProviderError('aborted'); sp?.end();
      for (const s of sigs) this.seen.set(s, 1);
      if (quiet || type === 'guide') { K.confirm(before); this.lastLook = performance.now(); if (this.h.board.rev === rev) { this.changed.clear(); this.dirty = false; } this.h.saved(); }      // 图没再动过：后台不用接着再看一遍
      if (type === 'guide') this.owe = false;      // 他自己要看过了，不用再补
      const talk = spoken && !sink, aside = talk && by && !leak && !cx.leak;      // aside：模型明说了是在跟旁边的人说话。只回“无”不算，那多半是没想好怎么接
      if (talk && !out && !aside && cx.nudge && mark === (this.uttered || 0)) { this.watch.nudge = ''; this.act.h.nudge(cx.nudge); }      // 他是说出来的，正等着听：不用留到他停住才说
      if (chat && !aside && (out || this.act.acts !== acts || cx.verdict)) { this.stray = 0; this.wasOffer = null; this.unheard = false; } else if (talk && aside && !this.sure(text)) { this.stray = (this.stray || 0) + 1; this.first('aside'); this.unsay(text); const o = this.wasOffer; if (o && o === K.open && !this.watch.offered) { this.watch.reply = false; this.watch.offered = Math.max(this.watch.c, 1); this.ui.add(OFFER); } }
      if (out && own) { this.ui.caption('ai', out, true); this.say('ai', out); }
      if (talk && out && !leak && !K.open && !cx.verdict && res.calls.some(c => c.name === 'gap')) { const g = this.pick(); g ? this.act.ask(g, { asked: true }) : this.act.h.said('这一遍没看出要问的。你挑一处，讲给我听？'); }
      else if (talk ? (!out || leak) && mark === (this.uttered || 0) : this.act.acts === acts && !cx.quiet && !reading) { this.canned = true; this.into(sink, () => this._echo(type, { leak: leak || cx.leak, noted: max - cx.left, out, none, spoken, aside, text })); this.canned = false; }
      this.unseen = this.blank = 0; this.limited = null; if (late && sink && !sink.length && !out) return '这一问已经结束了，不用再说'; return [out, ...(sink || [])].filter(Boolean).join('\n');
    } catch (e) {
      e = netError(e); if (gone() || e.code === 'aborted') { if (chat && !this.over && mark === (this.uttered || 0)) this.mouth?.stop(); return null; }
      if (quiet) { this.lastLook = performance.now() + 40000; this.blank = (this.blank || 0) + 1; this.dirty = this.blank < 3 && !/^(quota|auth|config)$/.test(e.code); }     // 后台诊断失败后放慢，不反复打扰；额度和 key 的问题，或连着三次不成，等他再动笔才试
      const own = reading && !this.h.auto && !/^(quota|auth|config)$/.test(e.code); if (own) e = new ProviderError(e.code, e.message, (e.hint || '').replace(/[。.]?$/, this.watch.reads < THRIFT.reads ? '。再写一笔，我就再看一遍' : ''));      // 用他自己额度的不自动重试，要告诉他怎么让我再看
      if (quiet ? this.blank === 1 : !reading || !this.unseen++ || own) this.fail(e); throw e;      // 停一次笔读一次，断网时别每次都报
    } finally { if (this.job === job) this.job = null; if (this.live && this.liveSt) this.set(this.liveSt); else if (this.st === 'thinking') this.set(this.idleState()); fin(); }
  }
  /** 他说了话、交了答案，却什么都没发生（话被拦下，或模型只记了一笔、叫错了工具）：总要有个回音。
   *  这里只会让问题走到“提示”，绝不走到答案：他没有要答案，也没有答错两次 */
  _echo(type, { leak, noted, out, none, spoken, aside, text }) {
    const K = this.tutor, cur = K.open, say = t => this.act.h.said(t), back = t => this.act.show(cur, { pre: t });
    if (leak && leak === cur) return cur.rung === 1 && cur.derivable ? this.act.hint(cur) : back('这个和正在问的这句连着，先想想它。');
    if (leak) return cur ? back('先把这一问想完，再说这个。') : this.act.ask(leak, { asked: true });
    if (type === 'check') return say('我还没看明白你的意思，能用一句话说给我听吗？');
    if (type !== 'reply' && type !== 'delegate' || out || none && type === 'delegate' && !noted) return;      // 和语音助手闲聊、自言自语，不用接话
    // 他在跟旁边的人说话：明明听清了，就不能说没听清；那是他的私事，也不该接。不出声、不写字，他那句话从屏幕上收走，也不留在对话里再发给模型。前一句的回答还没念的，照样念
    if (aside && !this.sure(text)) { if (!this.pend && !this.queue && performance.now() >= (this.hearing || 0)) this.ui.caption('user', '', true, true); this.kept?.splice(0).forEach(t => this.aloud(t, this.keptAt)); if (this.unheard) { this.unheard = false; this.again(); } return; }
    if (this.bitsOf(text).some(hail)) return cur ? this.act.h.nudge('我在，听得到。刚才那一问，你想到哪了？') : say('我在，听得到。你想弄懂什么？');
    if (cur) return noted ? back('有。先把这一问想完，再接着问你。') : spoken ? this.act.h.nudge(this.turnOf(['我在听。这一问，你先想到什么？', '说说看，只说一个词也行。', '不用一次说全。你最先想到的是什么？'])) : say('我没听明白，换句话再说一次。');
    const g = aside ? null : this.pick(); if (g) return this.act.ask(g, { asked: true }); if (!spoken) return say('我这边没看出要问的。换句话再说一次，或者圈出你没把握的地方。');
    say(this.turnOf(this.h.perc.analyse().nodes.size ? ['我在听。你说的是图上哪一处？说出那几个字就行。', '我没太听懂，换个说法再讲一遍好吗？'] : ['我在听。先把你最想弄懂的那个词写在图上，好吗？', '我在听。你现在最想弄懂什么？']));
  }

  /** 空画板上一打开就说一句：他马上知道在听，也马上知道有没有声音。浏览器自带的听写不说：iPadOS 27 上先出声，它就听不见了 */
  hello() { if (this.earsOn && this.earImpl?.ends) this.act.h.said('我在听。你想弄懂什么？'); }
  /** 记下这一句等了多久才有回应、是谁回的。只给日志用 */
  first(how = this.canned ? 'local' : 'said') { if (this.told && !this.told.at) Object.assign(this.told, { at: performance.now(), how }); }
  /** 同一种情形换着说，别像卡住了一样重复同一句 */
  turnOf(L) { return L[(this.turns = (this.turns ?? -1) + 1) % L.length]; }

  /** 挑下一个能问的。所指的内容已经擦掉的，顺手丢掉 */
  pick(only) { for (;;) { const g = this.tutor.pick({ asked: true, only }); if (!g || this.act.where(g).length === g.nodes.length) return g; this.forget(g); } }
  /** 所指的内容已经擦掉：丢掉这一问，图上的指向也撤掉 */
  forget(g) { this.act.forget(g); }

  /** 用户要我问他一个问题。先用已经记下的，没有再去看图。返回问的话。
   *  auto：刚打开实时对话时顺手看一遍。找到了照常问；已经有问题开着，不出声；没找到：后台还会接着看就不出声，省着用额度、不会再看的，说一声看过了；没看成要报错，不然按钮亮着却什么也没发生 */
  async guide({ auto = false, sink = null } = {}) {
    const K = this.tutor, era = this.era, t0 = performance.now(); let g = K.open; if (auto && !g && this.job && this.job.type !== 'look') return ''; if (g && !this.act.where(g).length) { this.forget(g); g = null; }
    if (g && auto && !await this.calm(() => era !== this.era || K.open !== g)) return '';      // 刚打开他就在画：等笔停
    if (g) return this.into(sink, () => this.act.show(g, { cam: auto && this.lastInk > t0 ? undefined : this.act.bring(g) }));      // 上次关掉时还开着的那一问：重新摆出来再开始等
    g = this.pick(); if (!g) { const miss = e => { if (auto && !this.h.auto && !this.owed && !/^(quota|auth|config|aborted)$/.test(e.code)) { this.owe = this.owed = true; this.dirty = false; } return null; };      // 没看成：等他再动笔、停下来，补看一次
      const r = await this.think('guide', '', 5, { sink }).catch(miss); if (r === null && auto && this.mumAt > t0) { this.owe = true; this.dirty = false; } if (r === null || K.open) return ''; }
    if (!await this.calm(() => era !== this.era || K.open || this.mumAt > t0 || auto && this.h.pace === 'quiet', !auto)) return ''; g = this.pick(auto && this.lastInk > t0 ? x => this.act.visible(x) : undefined);
    if (g) return this.into(sink, () => this.act.ask(g, { asked: !auto, go: !auto || this.lastInk <= t0 })); if (auto && (this.h.auto || this.job)) return '';
    // 没找到不等于没有：不替他打包票。找到了却没对准图上位置（被拦下）的，也照实说
    const t = this.missed ? '我有个疑问，但没对准图上的位置。用套选圈出你最没把握的地方，在圈里点一下，我就看那里。' : auto && this.unshown ? '先看了眼前这一块，没看出缺漏。别的地方，圈住一块点一下，我再看。' : auto ? '看过了，这一遍没看出缺漏。接着画，想让我问的时候，圈住一块点一下，或者跟我说一声。' : '这一遍我没看出缺漏，但我也会看漏。隔一天合上图，凭记忆重画一张，最能试出哪里没记牢。'; this.into(sink, () => this.act.h.said(t)); return t;
  }
  /** 用户圈了一块要我问。先用记着的、碰到这一块的，没有就点名这一块去看图；怎么样都有回音。ids：圈中的笔画 */
  async askAbout(ids) {
    ids = new Set(ids); const era = this.era, K = this.tutor, P = this.h.perc.analyse(), S = new Set(), said = t => { this.act.h.said(t); return t; };
    for (const id of ids) { const l = P.label.get(id); if (l) S.add(l); } for (const e of P.edges) if (ids.has(e.o.id)) S.add(e.from).add(e.to);      // 只圈到一条线，问的就是它两头
    const hit = g => this.act.where(g).some(n => S.has(n.id)); if (!S.size) return said('圈起来的地方我没认出内容，把字一起圈进来再试。');
    if (K.open && hit(K.open)) return this.guide(); let g = this.pick(hit);
    if (!g) { if ((await this.think('guide', '', 3, { part: [...S] }).catch(() => null)) === null) return ''; g = this.pick(hit) || K.gaps.filter(x => x.state === 'parked' && hit(x)).pop(); }
    if (g && !await this.calm(() => era !== this.era, true)) return '';
    return g ? this.act.ask(g, { asked: true }) : said(this.missed ? '我有个疑问，但没对准位置。圈小一点，再试一次。' : '圈起来的这部分，我没看出说不通的地方，但我也会看漏。试着不看图，把它从头讲一遍。');
  }
  /** 用户说这一问答好了 */
  async check(text = '') { if (!this.tutor.open) return ''; return (await this.think('check', text, 0).catch(() => '')) || ''; }

  /* ---------- 他的动静就是回答 ---------- */
  /** 新的一问：之前攒着的闲话不要了。同一问换个问法时不丢，那可能是他刚说的答案 */
  begin(g) { if (!this.watch.id) { this.stray = 0; if (this.pend && this.chatty && !this.talking()) { this.pend = ''; clearTimeout(this.utt); } } this.late = null; this.watch.begin(g.id, { len: [...this.tutor.text(g)].length, hard: !g.derivable, told: g.rung >= 3 }); }
  /** 他开口了，或者开始打字：在想，征询作废 */
  spoke() { const was = this.watch.offered; this.watch.speak(); if (was && !this.watch.offered) { this.wasOffer = this.tutor.open; this.ui.add(''); } }      // wasOffer：征询被这一句收走了。要是旁人说的，再摆回去
  /** 他在平移、缩放：多半在图上找线索 */
  looked() { this.watch.look(); }
  /** 他圈中的节点：说“这里”“这个”时指的就是它们 */
  picked() { const ids = this.h.picked?.() || [], P = ids.length && this.h.perc.analyse(); return [...new Set(ids.map(i => P.label.get(i)).filter(Boolean))].slice(0, 8); }
  /** 他写了一阵，停下来了：读一次他写的，看他想到哪了 */
  async read() {
    const g = this.tutor.open, W = this.watch, thrift = !this.h.auto; if (!g || !W.unread) return;
    const now = performance.now(); if (this.limited) { if (now > this.limited.till) this.limited = null; else { W.unread = 0; this.ui.error(this.limited.e); return; } }      // 看不了就每次都说，不装作看见了。key 的问题过一分钟再试；额度用完就不再自己去试，等他开口问，或重新打开
    if (now - (this.readAt || -1e9) < (thrift ? THRIFT.gap : W.reply ? 1500 : READ_GAP)) return; const cmd = W.cmd(this.h.board.map), beside = !!cmd && !!this.h.beside?.(cmd), near = W.reply || beside || this.act.near(g, W.ids);
    if (!near && W.others || thrift && W.reads >= (W.reply ? THRIFT.replies : THRIFT.reads)) { W.unread = 0; return; }      // 判过一次“在画别的”，之后只读写在这一问旁边的
    const P = this.h.perc.analyse(), part = [...new Set([...W.ids].map(i => P.label.get(i)).filter(Boolean))], how = W.describe(); this.readAt = now; this.replied = W.took(); const b = this._brain;
    await this.think('read', how, 0, { part, cmd, beside, far: !near }).then(r => { if (r === null && this.tutor.open === g) W.missed(); }, e => { if (b && b !== this._brain) return W.missed(); if (e.code === 'auth' || e.code === 'quota' && thrift) this.limited = { e, till: e.code === 'quota' ? Infinity : now + 60e3 }; else if (this.tutor.open === g && !thrift && this.unseen < 3) W.missed(); this.readAt = now + 20e3 * Math.min(3, this.unseen || 1); });
  }
  /** 判断回来了，但不用马上出声：还在写的，把那句回应留着，他再停一阵才说；连着两次在画别的，就先放下 */
  heed({ verdict, nudge }) { const W = this.watch, g = this.tutor.open; if (!g || W.id !== g.id) return; if (verdict === 'other') { if (++W.others >= 2) this.leave(g, true); return; } W.others = 0; this.tutor.engaged(); if (verdict === 'working') W.nudge = nudge || ''; }
  /** 他没说要放下，只是没回应：先收起来，过一会儿写到旁边来就自动接上 */
  leave(g, busy) {
    const told = g.rung >= 3, K = this.tutor; this.act.park(g, true); if (told) { this.late = null; return; } if (this.late) this.late.said = !!busy;      // busy：他在旁边画别的，不是在答，别又接上
    this.ui.add(this.limited ? '先放下了。现在看不了图，过一会儿再接着聊。' : !this.h.auto && this.late?.reads >= THRIFT.reads ? '先放下了。想接着聊，点一下图上的小问号。' : K.lull >= PACE.lulls ? '先放下了。我先不主动问，想聊的时候说一声。' : '先放下了。想到了就接着写，我看得见。');
  }
  /** 放下没多久，他又写到那一处旁边来了：接着这一问，不出声 */
  back() {
    const L = this.late; if (!L || this.tutor.open || L.g.state !== 'parked' || performance.now() - L.t > WAIT.late) { this.late = null; return; } if (L.said || !this.h.auto && L.reads >= THRIFT.reads || !L.ids.size || !this.act.near(L.g, L.ids) && !this.h.beside?.([...L.ids])) { L.ids.clear(); return; }
    this.tutor.start(L.g, true); this.act.spots(); this.begin(L.g); Object.assign(this.watch, { reads: L.reads, offers: L.offers }); for (const i of L.ids) this.watch.ink(i); this.ui.ask(L.g, this.tutor.text(L.g), ''); this.h.saved();
  }
  /** 一听就懂的短句，当场就办，不用再问模型。办了返回 true */
  command(text) {
    let g = this.tutor.open; const W = this.watch, l = this.late, L = !g && l?.g.state === 'parked' && performance.now() - l.t < WAIT.late ? l : null, k = intent(text, !!g && (!!W.offered || W.reply)) || (L && intent(text, true) === 'skip' ? 'skip' : null); if (!k) return false; W.reply = false; if (k === 'wait') this.mumAt = performance.now();
    if (L && k === 'skip') { L.said = true; this.act.h.said('好，先放下。'); return true; }      // 刚放下，他才说“不用了”：就此打住，不接着问别的
    if (L && /^(show|hint|wait)$/.test(k)) { g = this.tutor.start(L.g, true); this.begin(g); Object.assign(W, { reads: L.reads, offers: L.offers }); if (k === 'wait') { this.act.point(g); this.act.spots(); this.ui.ask(g, this.tutor.text(g), ''); this.h.saved(); } else if (k !== 'show') this.act.show(g); }      // 刚收起来他就开口了：还是刚才那一问
    if (k === 'next') { if (g) this.act.park(g); return this.guide(); } if (!g) { if (k !== 'wait' || /试/.test(text)) return false; this.tutor.lastAsk = this.tutor.now(); return true; }      // 没有问题开着，他说“我想想”：安静地等
    if (k === 'show') this.act.tell(g); else if (k === 'skip') this.act.skip(g); else if (k === 'hint' && g.rung >= 3) return false; else if (k === 'hint') this.act.hint(g); else if (k === 'wait') { this.watch.wait(); this.ui.add(''); } return true;
  }
  /** 用户打字或说完一句话。返回办成了没有：失败或被叫停是 false，界面好把字还给他 */
  async ask(text, shown = text, spoken = false) {
    text = text.trim(); if (!text) return true; if (spoken) this.toldAt = performance.now(); this.spoke(); this.ui.caption('user', shown, true, spoken); (this.mine ||= []).push([this.say('user', text), text]);
    const t0 = performance.now(), n = this.nth = (this.nth || 0) + 1, was = this.told, end = spoken && this.endAt, seen = this.told = {}, tell = how => { if (spoken && how) this.h.turned?.(how, Math.max(0, (seen.at || performance.now()) - end)); }, job = this.job, did = this.command(text);      // seen：第一个字、第一声是什么时候出来的
    if (did) { this.queue = ''; this.mine = []; this.bits = []; this.hushUp(); this.kept = []; if (job?.type === 'reply' || /^(guide|read)$/.test(job?.type) && intent(text) === 'wait') job.ctl.abort(); if (did !== true) did.catch(() => { }).then(() => { tell(seen.how); if (spoken && this.told === seen && !seen.at && this.failAt > t0) this.murmur(BROKE); }); return true; } this.askAt = performance.now();      // 办的是口令：之前没念完的、还在想的都不要了。“我想想”这种不出声的不记，和“嗯”一样
    const l = this.up && this.live; if (l && l.caps.textIn) { try { await this.pushLive(true); if (l !== this.live) return false; this.watch.reply = this.watch.was = false; this.mine = []; l.say(text); return true; } catch (e) { this.fail(e); return false; } }
    if (!spoken) this.queue = ''; else {      // 前一句等了 HOLD 还没答上：别再推倒重来，等它答完再问这一句。不然旁边的人一直聊，他就一直等不到
      if (!this.left) this.leftAt = performance.now(); this.queue = [this.queue, text].filter(Boolean).join(' ');
      if (job?.type === 'reply' && this.job === job && performance.now() - this.leftAt > HOLD) { const era = this.era; this.told = was; await Promise.race([job.done, sleep(job.at + 3 * HOLD - performance.now())]); await sleep(0); if (era !== this.era) return false; if (n !== this.nth) { tell('join'); return false; } this.told = seen; }
      text = this.queue; this.queue = '';
    }
    const over = spoken && !!this.mouth?.speaking && !this.toMe(text); if (!this.kept?.length) this.keptAt = this.dueAt; this.kept = spoken ? [...(this.kept || []), ...(this.due || [])] : []; if (!over) this.hushUp(); this.over = over; (this.asks ||= []).push(this.askAt);      // kept：前一句的回答还没来得及念。新的这句要是旁人说的，就接着念它
    const q = this.left = [spoken && this.left, text].filter(Boolean).join(' ');      // left：前一句还没答上，他又说了一句，两句一起答
    let bad = false; const r = await this.think('reply', q, 3, { spoken }).catch(e => { bad = e; this.over = false; const had = this.kept.splice(0); had.forEach(t => this.aloud(t, this.keptAt)); if (spoken && this.told === seen && (!had.length || this.toMe(text))) this.murmur(/^(server|network|closed)$/.test(netError(e).code) ? BROKE : '我这边出了点问题，写在屏幕上了。'); return null; }); if (this.left === q) { this.left = ''; this.mine = this.mine.filter(([, t]) => !q.includes(t)); this.bits = (this.bits || []).filter(t => !q.includes(t)); } if (r !== null) { this.kept = []; this.over = false; }
    tell(seen.at ? seen.how : this.told !== seen ? 'join' : bad ? 'fail' : r === null ? '' : 'none'); return r !== null;      // 他自己关掉、换了画板的不记
  }

  /* ---------- 实时语音会话 ---------- */
  /** 工具结果交回给它，由它自己说出来。它始终不知道答案：答得对不对由“脑”判断，只把该说的话给它 */
  async liveTool({ name, args }) {
    const g = this.tutor.open, box = [], none = '现在没有正在问的问题'; if (!TOOLSET.live.some(t => t.name === name)) return `没有名为 ${name} 的工具`;
    if (name === 'next') {
      const u = this.log.findLast(l => l.who === 'user'); if (g && u && performance.now() - u.t < 10e3 && /换|别的|下一|再(?:问我?|来)一/.test(u.text)) this.act.park(g);      // 他说的是换一个，不是把这一问再念一遍
      const t = await (this.nexting ||= this.guide({ sink: box }).finally(() => { this.nexting = null; })); const q = this.tutor.open?.id; return t ? `照原话问他${q ? `（题号 ${q}）` : ''}：${t}` : '没有看成，请他稍后再试';
    }      // 等的时候他又催了一遍：还是同一次
    if (name !== 'check' && name !== 'hint') return this.into(box, () => this.act.run({ name, args: name === 'tell' ? { q: args?.q } : args }, { left: 3, heard: this.heard() }));
    if (!g) return none; if (args?.q && String(args.q).trim().toUpperCase() !== g.id) return '这一问已经结束了，不用再说'; if (this.stepped?.g === g && performance.now() - this.stepped.at < TWICE) return this.act._told(this.tutor.text(g));
    const said = String(args?.said ?? '').trim(); if (name === 'check' && !said) return '他还没有回答，先安静等他说';
    const r = name === 'hint' ? this.into(box, () => this.act.run({ name })) : await this.think('check', `（语音助手转述，以对话里他的原话为准）${said}`, 0, { sink: box }).catch(() => null); this.stepped = { g, at: performance.now() };
    return name === 'hint' ? r : r === null ? '没有看成，请他再说一遍' : r ? `照原话说给他，不要加别的：${r}` : '他还在想，先不出声，安静地听';
  }
  async delegate(text) { const box = [], own = text.replace(/（语音助手说：[^）]*）/g, '').trim(); if (this.tutor.open && intent(own, !!this.watch.offered || this.watch.reply) !== 'next' && this.into(box, () => this.command(own))) return box.join(' ') || '好，不急。'; return (await this.think('delegate', text, 3, { sink: [] }).catch(() => '')) || ''; }
  /** 语音助手正在念的，就是屏幕上已经写着的那句：不用再写一遍 */
  echoes(t, done) { const s = norm(t), n = s.length - 1; if (n < 5 && !done) return true; return !!s && this.lines.some(l => l.includes(s) || n > 3 && [...Array(n).keys()].filter(i => l.includes(s.slice(i, i + 2))).length >= n * .6); }      // 它会换个说法念：相邻两字有六成对得上，就是同一句。刚开头的几个字先等等看
  /** 说出来的“展示”“先放下”归语音助手办，本地不抢着办第二遍。它要是没反应，过一会儿由本地补上 */
  missedCue(text) {
    if (!this.live?.caps.tools) return; const g = this.tutor.open, k = g && intent(text, !!this.watch.offered || this.watch.reply), r = g?.rung, at = performance.now(); if (bare(text) && !k) this.watch.reply = this.watch.was = false;      // 他说的是想法，不是答复：征询到此为止
    if (!/^(show|skip)$/.test(k) || k === 'show' && r >= 3) return;      // 转写常比工具调用晚到：已经展示过了
    setTimeout(() => { if (this.live && this.tutor.open === g && g.rung === r && !(this.toolAt > at)) this.command(text); }, 2500);
  }
  /** 把当前画面送进语音会话：内容或视野变了才送。只告诉它正在问什么，不告诉它答案 */
  async pushLive(force) {
    const l = this.live; if (!l || !this.eyes && !force) return; const g = this.tutor.open;
    const P = this.h.perc.analyse(), c = this.h.cam, sig = [this.h.board.rev, g?.id, g?.rung, c.x, c.y, c.z].join(); if (sig === this.lastSig && !force) return;
    const heavy = !this.lastSig || this.lastSig.split(',').slice(0, 3).join() !== sig.split(',').slice(0, 3).join(); this.lastSig = sig; this.sent = performance.now();
    if (l.caps.images) l.look({ canvas: P.shoot(P.view(), { max: 1280 }), caption: '用户屏幕现在的画面', id: 'view' });
    const S = heavy ? this.picked() : []; if (heavy) l.context('（背景信息，不用回应）\n' + P.describe(this.changedNodes()) + (S.length ? `\n他现在圈着：${S.join('、')}，说“这里”“这个”就是指它们。` : '') + (g ? `\n正在问的问题（题号 ${g.id}）：“${this.tutor.text(g)}”${g.rung >= 3 ? '（已经展示过，等他自己写）' : ''}` : '\n现在没有正在问的问题。'));
  }

  /* ---------- 自动观察 ---------- */
  /** 正在打字回答时不能把问题收走。界面没说，就看焦点在不在输入框里 */
  typing() { return this.h.typing ? this.h.typing() : /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName); }
  tick() {
    const now = performance.now(), idle = now - this.lastInk, K = this.tutor, g = K.open, W = this.watch; if (document.hidden) { this.gone = true; W.tick(true); return; } if (this.gone) { this.gone = false; W.tick(true); W.fresh(); }
    if (this.live && now - this.sent > 2500 && !this.h.penDown() && idle > 900) this.pushLive(false).catch(e => this.fail(e));
    const busy = this.st === 'speaking' || this.st === 'thinking' || this.st === 'connecting' || this.speaking() || this.talking() || !!this.due?.length || this.h.penDown(), held = busy || !!this.job && this.job.type !== 'look' || this.typing() || !!this.h.away?.(); W.tick(held || !this.eyes);
    if (!this.eyes || held) return; if (this.cut && idle > WAIT.read) { this.cut = false; if (g && this.act.where(g).length < g.nodes.length) { this.act.forget(g); this.ui.ask(null); this.act.h.said('这一问说的内容已经改了，先不问了。'); return; } this.act.spots(); }      // 擦了、挪了：小点跟着走；问题说的那块没了就不问了
    // 有一问开着：他写完停下就读；一直没动静就问他要展示还是先放下；问了也不理就放下，不追着问
    if (g && W.id === g.id) { const d = W.due(); if (d === 'read') { this.read(); if (this.job) return; } else if (d === 'nudge') { const t = W.nudge; W.nudge = ''; W.start = W.c; this.act.h.nudge(t); return; } else if (d === 'offer') { this.act.offer(g); return; } else if (d) { this.leave(g); return; } }
    else if (!g && this.late && idle > 900) this.back();
    if (this.h.pace === 'quiet' || this.job) return;
    // 问了没理会、又一直在画别的：悄悄收起来，不追着问。画在这一问旁边的多半是在回答，只要有就重新算
    // near 要重新分析整张图，大图上会卡一下：攒几秒再看一次，不用每半秒看
    if (g && this.inked.size && now - this.inkedAt > Math.min(5000, PACE.ignored / 10)) {
      this.inkFrom = this.act.near(g, this.inked) ? 0 : this.inkFrom || this.inkedAt; this.inked.clear();
      if (this.inkFrom && this.lastInk - this.inkFrom > PACE.ignored * (g.rung >= 3 ? .25 : g.asked ? 1.5 : 1)) { this.leave(g); return; }
    }
    if (idle < Math.min(PEN_IDLE, PACE.idle)) return; const P = this.h.perc.analyse();      // 手还在写：下面的事都轮不到，别为它把整张图重新分析一遍
    const q = K.gate({ pace: this.h.pace, idle, nodes: P.nodes.size, busy, visible: x => this.act.visible(x) }); if (q) { this.act.ask(q); return; }
    if (this.owe && !g && this.dirty && P.nodes.size >= (this.owed ? 1 : 3) && idle > WAIT.owe) { this.owe = false; this.guide({ auto: true }); return; }
    if (g || !this.h.auto || !this.dirty || idle < PEN_IDLE || now - this.lastLook < LOOK_GAP || P.nodes.size < 2) return;
    const n = this.changedNodes().size + P.edges.filter(e => this.changed.has(e.o.id)).length;
    if (!(n >= 2 || idle > 11000)) return;       // 改动够多，或停得够久，才值得看一次
    this.dirty = false; this.think('look', '', 3).catch(() => { });
  }
}

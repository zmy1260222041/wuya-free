// 操作日志：让作者看到来体验的人怎么用、卡在哪。只记动作的名字、次数、用时和出错的种类。
// 画面、写的字、说的话、画板名、key 都不经过这里；中转那头还有一张固定的单子（worker/free/rules.js 的 ACTS），单子以外的存不进去。
const RUN = new Set(['draw', 'erase', 'move', 'copy', 'remove', 'undo', 'redo', 'view', 'style']);      // 连着做的同一种动作合成一条
const SAME = 30e3, BATCH = 150, FULL = 600, AWAY = 30 * 60e3, FIRST = 6e3, EVERY = 30e3;
const rid = () => [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, '0')).join('');

export class Log {
  /** url：中转地址，空着就什么都不做。id()：这台设备的随机编号。info()：哪种设备、从哪里打开。off()：他是不是关掉了记录；每次要送之前都问，因为可能是在另一个标签页里关的 */
  constructor({ url, id, info, off = () => false }) { this.url = url && url + '/v1/log'; this.id = id; this.info = info; this.off = off; this.lost = 0; this.live = !!url; this.told = false; this.fresh('new'); }
  /** 算一次新的来访 */
  fresh(how) { this.sid = rid(); this.k = 0; this.t0 = Date.now(); this.q = []; this.out = null; this.tries = 0; this.add('open', 0, how); }
  /** 记一个动作。画画、缩放时每秒来上百次，所以这里只改数字。n：个数；x：单子上的字眼；d：用了几毫秒；t：什么时候开始的 */
  add(name, n = 0, x = '', d = 0, t = Date.now() - this.t0) {
    if (!this.live) return; if (name === 'say' || name === 'type') this.asked = [this.t0 + t, this.now()]; const l = this.q[this.q.length - 1];
    if (RUN.has(name) && l && l[1] === name && l[4] === x && t - l[0] - l[3] < SAME) { l[2] = name === 'view' ? n : l[2] + n; l[3] = t - l[0]; return; }
    if (this.q.length < FULL) this.q.push([t, name, n, d, x]); this.arm();
  }
  /** 页面打开好了，可以开始送。在那之前只攒着。记什么、怎么关，写在设置的开关下面 */
  start() { this.told = true; this.arm(FIRST); }
  arm(ms = this.k ? EVERY : FIRST) { if (this.told && this.live && !this.timer && (this.q.length || this.out)) this.timer = setTimeout(() => { this.timer = 0; this.send(); }, ms); }
  /** 手上正连着做的那一条先不送，等它做完；都要走了就一起送 */
  pack(all) { const l = this.q[this.q.length - 1], n = !all && l && RUN.has(l[1]) && Date.now() - this.t0 - l[0] - l[3] < 3000 ? this.q.length - 1 : this.q.length; return n && (this.out = { k: this.k++, ev: this.q.splice(0, Math.min(n, BATCH)) }); }
  body(o) { return JSON.stringify({ id: this.id(), sid: this.sid, k: o.k, t0: this.t0, now: Date.now(), info: this.info(), ev: o.ev }); }
  async send() {
    if (!this.live || !this.told || this.busy) return; if (this.off()) return this.stop(); if (globalThis.navigator?.onLine === false) return this.arm(EVERY);      // 断网时不算试过，攒着
    const o = this.out || this.pack(); if (!o) return this.arm(EVERY); const sid = this.sid; let on = null;
    this.busy = fetch(this.url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: this.body(o) }).then(async r => { on = r.ok ? (await r.json().catch(() => ({}))).on !== false : r.status < 500 ? false : null; }, () => { }); await this.busy; this.busy = null;
    if (on === false) return this.pause();      // 站主没开、今天记满了，或这个网址不收：这次来访就不再送
    if (sid === this.sid) { if (on) { if (this.out === o) this.out = null; this.tries = 0; } else if (++this.tries > 6) return this.pause(); }
    this.arm(this.q.length > BATCH ? 1000 : EVERY * 2 ** Math.min(this.tries, 3));
  }
  /** 页面要走了：剩下的交给浏览器去送。正在路上的也再送一遍，中转按批号去重 */
  bye() { if (!this.live || !this.told || globalThis.navigator?.onLine === false) return; if (this.off()) return this.stop(); for (let n = 0; n < 5; n++) { const o = this.out || this.pack(true); if (!o || !navigator.sendBeacon?.(this.url, this.body(o))) return; this.out = null; } }
  hide() { this.gone ||= Date.now(); this.add('hide'); this.bye(); }
  /** 隔了半小时再回来，算另一次，返回 true。上次停送的，这次再试 */
  show() { if (!this.gone) return false; const ms = Date.now() - this.gone, long = ms > AWAY; this.lost += ms; this.gone = 0; if (long) { if (this.rest) { this.rest = false; this.live = true; } this.fresh('back'); this.arm(FIRST); } else this.add('show'); return long; }
  /** 只在页面看得见的时候走的钟：锁屏、切走的时间不算进“用了多久” */
  now() { return (this.gone || Date.now()) - this.lost; }
  pause() { this.stop(); this.rest = true; }
  stop() { this.live = this.rest = false; this.q = []; this.out = null; clearTimeout(this.timer); this.timer = 0; }
  /** 他关掉了：停下，把中转上他以前的也删掉。返回删成了没有 */
  async forget() { this.stop(); await this.busy; return !this.url || fetch(this.url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ id: this.id(), off: 1 }) }).then(r => r.ok, () => false); }
  /** 又打开了 */
  again() { if (!this.url || this.live) return; this.live = true; this.fresh('new'); this.start(); }
  /** 给模型套一层：问了一次、等了多久、成没成。内容不碰 */
  watch(brain, what) {
    const tap = (k, name) => { const f = brain[k]?.bind(brain); if (f) brain[k] = async (...a) => { const x = name(), a0 = x === 'reply' && this.asked, [t, at] = a0 && this.now() - a0[1] < 15e3 ? a0 : [Date.now(), this.now()], end = n => this.add('call', n, x, this.now() - at, Math.max(0, t - this.t0)); if (x === 'reply') this.asked = null; try { const r = await f(...a); if (r) end(1); return r; } catch (e) { if (e?.code !== 'aborted' && e?.name !== 'AbortError') end(0); throw e; } }; };      // 听写回来是空的：没人说话，不记
    tap('complete', () => what() || 'none'); tap('transcribe', () => 'hear'); return brain;
  }
  /** 程序自己的错：只记种类和在哪个文件哪一行。错误的原文可能带着用户的内容，不要 */
  bug(e, at) { const m = /([\w-]+\.js)(?:\?[^:\s)]*)?:(\d+)/.exec(at || e?.stack || ''); if ((this.bugs = (this.bugs || 0) + 1) <= 20) this.add('bug', 0, m ? `${/^[A-Za-z]{1,30}$/.test(e?.name) ? e.name : 'Error'}@${m[1]}:${m[2]}` : ''); }
}
/** 哪种浏览器：只分几家。iPad 上的 Chrome、Edge 用的也是苹果的内核，但自带的听写和朗读不一样，照名字分 */
export function browser(u = navigator.userAgent) { return /MicroMessenger/.test(u) ? 'wechat' : /Edg(?:e|A|iOS)?\//.test(u) ? 'edge' : /Firefox|FxiOS/.test(u) ? 'firefox' : /(?:Chrome|CriOS)\//.test(u) ? (/OPR|QQBrowser|UCBrowser|MetaSr|Quark|MiuiBrowser|HuaweiBrowser|VivoBrowser|HeyTapBrowser|SamsungBrowser/.test(u) ? 'other' : 'chrome') : /Version\/[\d.]+.*Safari\//.test(u) ? 'safari' : 'other'; }
/** 哪种设备：只分大类 */
export function device(nav = navigator) { const u = nav.userAgent; return /iPhone/.test(u) ? 'iphone' : /iPad/.test(u) || nav.platform === 'MacIntel' && nav.maxTouchPoints > 1 ? 'ipad' : /Android/.test(u) ? 'android' : /Windows/.test(u) ? 'win' : /Mac/.test(u) ? 'mac' : /Linux|CrOS/.test(u) ? 'linux' : ''; }

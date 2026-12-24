import { plain } from './board.js';
import { pack, unpack } from './store.js';
import { ProviderError } from './ai/errors.js';

/* claude.ai 页面内的存储（页面 db 能力）。写法是“只追加的日志”，所以两台设备同时画也不会互相覆盖：
 *
 *   data/users/<id>/wuya/boards/<板>              {id, f:{字段: JSON 串}}  有它就算画板还在
 *   data/users/<id>/wuya/boards/~<板>             {id, gone:板}  画板已删、内容还没清完
 *   data/users/<id>/wuya/boards/<板>/big/<片>     {k, p}  放不进画板文档的长字段（导师的批注），文档里只留指针 '@版本/片数'
 *   data/users/<id>/wuya/boards/<板>/chunks/<块>  {k, t, n, s:[{id,v,g,o}], g:[{id,g,i,n,p}], d:{id:v}}
 *     s 状态（位置、颜色等）  g 内容（笔迹 base64 或文字，可分片；移动物体时不重写）  d 墓碑
 *
 * - 每次打开页面是一个会话，只写自己的块，且只重写还没写满的“尾块”。块按顺序确认，云端始终是操作序列的一个前缀。
 * - v 是单调逻辑时钟 + 会话号。读取时每个物体取最大的 v；墓碑记的是删除者当时看到的版本，删不掉它没见过的修改。
 * - 块出生 12 小时后不再被改写，48 小时后才允许整理，两者之间的余量用来容忍设备时钟误差。
 */
const DEBOUNCE = 1500, MAX_WAIT = 6000, READ_MS = 45_000, WRITE_MS = 150_000; // 断开的连接约两分钟才报 unavailable
const OWN = 12 * 3600e3, OLD = 48 * 3600e3;
const FULL = 200_000, GROW = 64_000;   // 文档上限 256 KiB；已写过的尾块超过 GROW 就换新块，免得每笔都重传一大块
const BIG = 40_000, PAGE = 12;
const FATAL = new Set(['invalid_argument', 'quota_exceeded', 'revoked', 'not_granted', 'capability_disabled', 'capability_removed', 'transform_error']);

/** boards() 给出的画板带着它：{f: 这份信息读到或上次存下时的样子}。存的时候只写相对它改过的字段。展开复制时会跟着走 */
const SEEN = Symbol('seen');

const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const within = (p, ms) => new Promise((ok, no) => { const t = setTimeout(() => no({ code: 'unavailable', message: 'timeout' }), ms); p.then(ok, no).finally(() => clearTimeout(t)); });
/** 序列化后的最坏字节数（非 ASCII 按 \uXXXX 算） */
const weigh = r => JSON.stringify(r).replace(/[^\x00-\x7f]/g, '\\uffff').length + 1;
/** 对半切到每片都放得进一个文档，不切断代理对 */
const cut = s => { if (weigh(s) < 185_000) return [s]; let m = s.length >> 1; if ((s.charCodeAt(m - 1) & 0xfc00) === 0xd800) m--; return [...cut(s.slice(0, m)), ...cut(s.slice(m))]; };

function fail(e, reading) {
  const c = e?.code, [code, hint] =
    c === 'quota_exceeded' ? ['quota', '云端空间已满，新内容没有保存：请删除不用的画板，或先导出备份'] :
    c === 'invalid_argument' ? ['auth', reading ? '云端拒绝了读取请求' : '云端拒绝保存（可能没有编辑权限），请先导出备份'] :
    FATAL.has(c) ? ['closed', '与云端的连接已断开，请先导出备份，再刷新页面'] :
    reading ? ['network', '暂时读不到云端的画板，已保存的内容不受影响，请稍后重试'] :
    c === 'resource_exhausted' ? ['quota', '保存被限流，新内容还没存上，正在自动重试'] :
    ['network', '连不上云端，新内容还没存上，正在自动重试'];
  return Object.assign(new ProviderError(code, `${c || e?.name || 'error'}: ${e?.message || ''}`, hint), { cause: e });
}

const ptrs = f => Object.values(f).filter(v => v?.[0] === '@');
const pieces = p => { const [g, n] = p.slice(1).split('/'); return Array.from({ length: +n }, (_, i) => `${g}-${i}`); };
const encode = ({ id, ...b }) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, JSON.stringify(v) ?? '']));
const decode = (id, f) => ({ id, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '').map(([k, v]) => [k, JSON.parse(v)])) });

/** 内存中的块 → 文档 */
function body(c) {
  const b = { k: c.k, t: c.t, n: c.n, s: [], g: [], d: {}, ...(c.z ? { z: 1 } : {}) };
  for (const { kind, r } of c.m.values()) if (kind === 'd') b.d[r.id] = r.v; else b[kind].push(r);
  return b;
}
/** 合并若干块：每个物体的最新状态、墓碑，以及取内容分片的函数 */
function merge(docs) {
  const st = new Map(), dead = new Map(), all = new Map();
  for (const c of docs) {
    for (const r of c.s) if (!(st.get(r.id)?.v >= r.v)) st.set(r.id, r);
    for (const [id, v] of Object.entries(c.d)) if (!(dead.get(id) >= v)) dead.set(id, v);
    for (const p of c.g) { let m = all.get(p.id); if (!m) all.set(p.id, m = new Map()); if (!m.has(p.g)) m.set(p.g, []); m.get(p.g)[p.i] = p; }
  }
  const whole = L => L?.[0] && L.length === L[0].n && !L.includes(undefined);
  /** 指定版本的内容不在时（两台设备同时改），用最新的一份 */
  const geo = r => { const m = all.get(r.id); if (!m) return null; const g = [r.g, ...[...m.keys()].sort().reverse()].find(g => whole(m.get(g))); return g ? m.get(g) : null; };
  return { st, dead, geo };
}

export class CloudStore {
  /** claude 即 window.claude。db 不可用、没有用户身份、或只能看不能存（别人分享来的页面）时返回 null，改存在本机（平台无应答时可能要等 60 秒以上） */
  static async open(claude) {
    const [db, user] = await Promise.all(['db', 'user'].map(async n => { try { return await claude.use(n); } catch { return null; } }));
    const id = db && await user?.id(); if (!id || await Promise.resolve(user.can?.('data.write')).catch(() => null) === false) return null;      // null 是平台没说：照常存，真存不上会提示
    const s = new CloudStore();
    s.root = db.collection(`data/users/${id}/wuya/boards`);
    s.sid = Math.random().toString(36).slice(2, 8).padEnd(6, '0'); s.clock = 0;
    s.metas = new Map(); s.base = new Map(); s.raw = new Map(); s.spilt = new Map(); s.wrote = 0;   // 待存的画板信息；不带 SEEN 的画板上次存下的字段；云端原文（可能是指针）；没存完的长字段；写入计数
    s.bs = new Map(); s.dead = new Set(); s.swept = new Set();
    s.run = s.bg = Promise.resolve(); s.timer = s.since = s.retryAt = s.fails = s.stuck = s.told = 0;
    s.durable = true; s.onError = () => {}; s.onSaved = () => {};
    return s;
  }
  /** 还有没存到云端的内容 */
  get pending() { return this.metas.size > 0 || [...this.bs.values()].some(B => B.net.size || B.out.length); }

  /** 画板列表。读不到就抛错：调用方不能把它当成“没有画板” */
  async boards() {
    const out = new Map();
    try {
      const L = await this.#settled(this, async () => { const L = []; for (const d of await this.#all(this.root, 'id')) L.push(d.gone ? d : { id: d.id, ...await this.#gather(d.id, d.f || {}) }); return L; });
      for (const { id, raw, f, gone } of L) {
        if (gone === 1) this.remove(id).catch(() => { });      // 旧版的删除标记写在画板文档自己身上：换成现在的，再接着清
        else if (gone) this.#sweep(gone);
        else if (!this.dead.has(id)) { this.raw.set(id, raw); out.set(id, { ...decode(id, f), [SEEN]: { f } }); }
      }
    } catch (e) { throw fail(e, true); }
    for (const [id, { f, seen }] of this.metas) out.set(id, { ...decode(id, f), [SEEN]: seen });
    return [...out.values()].sort((a, b) => b.updated - a.updated);
  }
  /** 只登记，随下一次写入一起存 */
  async saveBoard(b) { if (this.dead.has(b.id)) return; this.metas.set(b.id, { f: encode(b), seen: b[SEEN] }); this.#arm(); }

  /** 读出并合并一块画板。读不到就抛错：调用方不能把它当成空画板 */
  async objs(b) {
    const B = this.#board(b); let docs, out, bad;
    for (let i = 0; i < 2; i++) {
      try { docs = await this.#settled(B, () => this.#all(B.col, 'k')); } catch (e) { throw fail(e, true); }
      const { st, dead, geo } = merge([...docs, ...[...new Set([...B.out, B.tail])].filter(Boolean).map(body)]), known = new Map(), t = Date.now();
      out = new Map(); bad = 0;
      for (const c of docs) this.#see(c.k);
      for (const r of st.values()) {
        this.#see(r.v); if (dead.get(r.id) >= r.v) continue;
        const G = geo(r), o = G && unpack({ ...r.o, id: r.id, [r.o.k === 'text' ? 'text' : 'pts']: G.map(p => p.p).join('') });
        if (!o) { bad++; continue; }
        out.set(o.id, o); known.set(o.id, { v: r.v, g: G[0].g, p: o.pts ?? o.text, o: r.o, t });
      }
      B.known = known; if (!bad) break;
    }
    for (const [id, o] of B.net) if (o) out.set(id, { ...o }); else out.delete(id);
    if (bad) this.onError(new ProviderError('server', `${bad} unreadable`, `有 ${bad} 个物体读不完整，已跳过（云端原件还在）`));
    else this.#compact(B, docs);
    return [...out.values()];
  }

  /** 先记下“待清理”再删画板文档（列表立即不再出现），内容在后台逐块清理；中断了下次 boards() 会接着清。
   *  别的设备要是还在画，它存画板信息时会发现文档没了，由 #revive 补回来 */
  async remove(b) {
    try {
      await this.#serial(async () => {
        const id = '~' + b, mark = () => this.#call(() => this.root.doc(id).set({ id, gone: b }), WRITE_MS); let full = false;
        try { await mark(); } catch (e) { if (e?.code !== 'quota_exceeded') throw e; full = true; }
        await this.#call(() => this.root.doc(b).delete(), WRITE_MS);
        if (full) await mark().catch(() => {});  // 空间满：删掉文档腾出一点再记
        this.dead.add(b); this.metas.delete(b); this.bs.delete(b);
      });
    } catch (e) { throw fail(e); }
    this.#sweep(b);
  }

  /** 增量写入：同一物体的多次改动只留最后结果，约 1.5 秒后一起存 */
  write(b, put, del) {
    if (this.dead.has(b)) return;
    const B = this.#board(b);
    for (const id of del) if (B.net.get(id) && !B.known.has(id)) B.net.delete(id); else B.net.set(id, null); // 没存过就又删了的（橡皮中间产物）不留痕迹
    for (const o of put) B.net.set(o.id, plain(o));
    B.drawn++; this.#arm();
  }
  /** 立刻存。存完或本次尝试失败后 resolve，结果看 pending */
  flush() { clearTimeout(this.timer); return this.#serial(() => this.#pass()); }

  /* ---------- 写 ---------- */
  #board(b) {
    let B = this.bs.get(b);
    // known: id → 已写出/读到的版本 {v, g, p 内容, o 状态, t 见到的时间}；net: 未编码的改动；tail: 还能追加的块；out: 等待确认的块（有序）；drawn/shown: 改动次数 / 其中已随画板信息报过的
    if (!B) this.bs.set(b, B = { col: this.root.doc(b).collection('chunks'), known: new Map(), net: new Map(), tail: null, out: [], wrote: 0, drawn: 0, shown: 0 });
    return B;
  }
  #tick() { this.clock = Math.max(Date.now(), this.clock + 1); return this.clock.toString(36).padStart(9, '0') + this.sid; }
  #see(v) { this.clock = Math.max(this.clock, parseInt(v.slice(0, 9), 36) || 0); }
  /** 块的键与出生时间。t 取逻辑时钟：本机时间偏慢时，别的设备也不会误以为这块很旧；at 只在本机计时 */
  #birth() { return { k: this.#tick(), t: this.clock, at: Date.now() }; }
  #serial(f) { const p = this.run.then(f); this.run = p.catch(() => {}); return p; }
  #arm() {
    const now = Date.now(); this.since ||= now; clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), Math.max(0, this.retryAt - now, Math.min(DEBOUNCE, this.since + MAX_WAIT - now)));
  }
  /** 把此刻积累的改动存一遍 */
  async #pass() {
    const dirty = this.since; this.since = 0;
    if (!this.pending) { if (dirty) this.onSaved(); return; }  // 改动互相抵消，没有东西要存
    let bad = null;
    for (const [id, m] of [...this.metas]) {
      try { await this.#saveMeta(id, m); if (this.metas.get(id) === m) this.metas.delete(id); } catch (e) { bad = e; }
    }
    this.stuck = bad ? this.stuck + 1 : 0;   // 笔迹存得上、画板信息一直存不上，也算故障
    for (const B of [...this.bs.values()]) {
      try { await this.#push(B); if (B.net.size) { this.#absorb(B); await this.#push(B); } } catch (e) { bad = e; }
    }
    if (!bad) this.fails = this.retryAt = this.told = 0;
    else {
      const fatal = FATAL.has(bad.code);
      this.retryAt = Date.now() + (fatal ? 60_000 : Math.min(60_000, 1500 * 2 ** this.fails) * (0.7 + 0.6 * Math.random()));
      const level = fatal ? 2 : ++this.fails >= 3 || this.stuck >= 3 ? 1 : 0;      // 短暂失败不打扰；一次故障只报一回，变严重时再报
      if (level > this.told) { this.told = level; this.onError(fail(bad)); }
    }
    if (this.pending) this.#arm(); else this.onSaved();
  }
  /** 画板信息只更新变了的字段，免得一台设备存视角时盖掉另一台刚改的名字 */
  async #saveMeta(id, { f, seen }) {
    const ref = this.root.doc(id), big = ref.collection('big'), B = this.bs.get(id), drawn = B?.drawn, drew = !!B && drawn > B.shown;
    let base = seen?.f ?? this.base.get(id), raw = this.raw.get(id) ?? {}, memo = this.spilt.get(id), d = f, w;
    if (!memo) this.spilt.set(id, memo = { now: {}, old: [] });   // now: 字段 → {v 内容, p 指针, n 已存片数, sent}；old: 换了内容、但云端可能正指着的
    if (!base) { const s = await this.#fresh(ref); if (s.exists) base = raw = { ...s.data().f }; }
    const scrub = L => { this.bg = this.bg.then(async () => { for (const p of L) for (const k of pieces(p)) await this.#call(() => big.doc(k).delete(), WRITE_MS); }).catch(() => {}); };
    /** 长字段先存好分片，再让画板文档指过去。内容没变就接着上次没存完的存，不留孤儿 */
    const spill = async d => {
      const out = { ...d };
      for (const [k, v] of Object.entries(d)) if (weigh(v) > BIG) {
        const L = cut(v); let m = memo.now[k];
        if (m?.v !== v) {
          if (m?.sent) memo.old.push(m.p); else if (m) scrub([m.p]);
          m = memo.now[k] = { v, p: `@${this.#tick()}/${L.length}`, n: 0 };
        }
        for (const K = pieces(m.p); m.n < K.length; m.n++) await within(big.doc(K[m.n]).set({ k: K[m.n], p: L[m.n] }), WRITE_MS);
        out[k] = m.p;
      }
      for (const m of Object.values(memo.now)) m.sent = true;
      return out;
    };
    if (base) {
      d = {}; for (const k of Object.keys({ ...base, ...f })) if (base[k] !== (f[k] ?? '')) d[k] = f[k] ?? '';
      if (!Object.keys(d).length) return;
      w = await spill(d);
      try { await within(ref.update({ f: w }), WRITE_MS); }
      catch (e) {
        for (const k of Object.keys(d)) base[k] = null;                 // 报错也可能已经写进去了：这些字段下次都重发
        if (e?.code !== 'invalid_argument' || (await this.#fresh(ref)).exists) throw e;
        if (!drew) return scrub(ptrs(w));    // 已在别处删除，这边之后也没再画：不复活
        await this.#revive(B); base = null; d = f;
        memo.old.push(...Object.values(memo.now).map(m => m.p)); memo.now = {};   // 刚存的分片可能也被一起清掉了，重存
      }
    }
    if (!base) { raw = {}; w = await spill(f); await within(ref.set({ id, f: w }), WRITE_MS); }
    const used = ptrs(w);
    scrub(ptrs([...Object.keys(d).map(k => raw[k]), ...memo.old, ...Object.values(memo.now).map(m => m.p)]).filter(p => !used.includes(p))); this.spilt.delete(id);
    if (seen) seen.f = f; else this.base.set(id, f);
    this.raw.set(id, { ...raw, ...w }); this.wrote++; if (B) B.shown = drawn;
  }
  /** 画板在别处删掉了，这边却还在画：云端缺的，拿手里的补齐，免得只剩新画的、或只剩状态没有笔迹 */
  async #revive(B) {
    const { st, dead, geo } = merge(await this.#all(B.col, 'k')); B.tail = null;   // 旧尾块可能正被清理，新内容另起一块
    for (const [id, k] of B.known) {
      k.t = 0; if (B.net.has(id) || dead.get(id) >= k.v || (st.get(id)?.v >= k.v && geo(st.get(id)))) continue;
      B.net.set(id, { ...k.o, id, [k.o.k === 'text' ? 'text' : 'pts']: k.p });
    }
  }
  /** 放进 q 的尾块，放不下就开新块 */
  #add(q, key, kind, r) {
    const size = weigh(r); let c = q.tail, was = c?.m.get(key)?.size || 0;
    if (!c || c.size - was + size > (c.n ? GROW : FULL)) { c = q.tail = { ...this.#birth(), n: 0, size: 0, m: new Map() }; was = 0; }
    c.m.set(key, { kind, r, size }); c.size += size - was; q.touched.add(c);
  }
  /** 改动 → 块。先放物体后放墓碑：断在任何一步都不会出现“旧的删了、新的没存” */
  #absorb(B) {
    const v = this.#tick(), now = Date.now(), net = B.net, dels = []; B.net = new Map(); B.touched = new Set();
    for (const [id, o] of net) {
      const kn = B.known.get(id);
      if (!o) { dels.push({ id, v: kn?.v ?? v }); B.known.delete(id); continue; }
      const { id: _, pts, text = '', ...st } = o, p = pts ?? text; let { g, t } = kn || {};
      if (kn?.p !== p || now - t > OWN) {   // 内容变了；或太久以前见过，可能已被别的设备删除并整理掉
        g = v; t = now;
        cut(pts ? pack({ pts }).pts : text.toWellFormed()).forEach((p, i, L) => this.#add(B, `g${id}/${i}`, 'g', { id, g, i, n: L.length, p }));
      }
      if (pts) delete st.bb;                // 读取时由笔迹重算
      const s = JSON.parse(JSON.stringify(st)); this.#add(B, 's' + id, 's', { id, v, g, o: s });
      B.known.set(id, { v, g, p, o: s, t });
    }
    for (const r of dels) {
      this.#add(B, 'd' + r.id, 'd', r);
      const c = B.tail, s = c.m.get('s' + r.id); if (s) { c.m.delete('s' + r.id); c.size -= s.size; } // 内容留着：别的设备可能正引用它
    }
    B.out = [...B.touched]; for (const c of B.out) c.n++;
  }
  /** 按顺序写出，前一块确认了才写下一块 */
  async #push(B) {
    for (let c; (c = B.out[0]);) {
      if (Date.now() - c.at > OWN) Object.assign(c, this.#birth()); // 过了自己的写入期，换个文档写
      try { await within(B.col.doc(c.k).set(body(c)), WRITE_MS); }
      catch (e) { if (B.tail === c) B.tail = null; throw e; }               // 失败的写入仍可能迟到：冻结这块原样重试，新内容另起一块，迟到也盖不掉东西
      B.out.shift(); B.wrote++; this.fails = 0;
    }
  }

  /* ---------- 读 ---------- */
  /** 重试几次。完全没有回音的只再试一次，免得让人干等 */
  async #call(f, ms = READ_MS) {
    for (let i = 0; ; i++) {
      try { return await within(f(), ms); }
      catch (e) { if (i >= (e?.message === 'timeout' ? 1 : 3) || FATAL.has(e?.code)) throw e; await sleep(800 * 2 ** i * (0.6 + 0.8 * Math.random())); }
    }
  }
  /** 只认服务端确认过的快照；fromCache 的可能旧、可能缺，继续等权威结果 */
  async #fresh(ref) {
    const s = await this.#call(() => ref.get()); if (!s.metadata.fromCache) return s;
    let off; return within(new Promise((ok, no) => { off = ref.onSnapshot(s => { if (!s.metadata.fromCache) ok(s); }, no); }), READ_MS).finally(() => off?.());
  }
  /** 按 field 升序翻页读完整个集合。新块的键总在最后，所以别的设备边整理边读也不会漏 */
  async #all(col, field) {
    const out = [];
    for (let q = col; ;) {
      const { docs } = await this.#fresh(q.orderBy(field).limit(PAGE));
      if (!docs.length) return out;         // 多问一页：短页不等于读完
      for (const d of docs) out.push(d.data());
      q = col.where(field, '>', out.at(-1)[field]);
    }
  }
  /** 取回画板的长字段。分片刚被别的设备换掉时重读一次文档；仍缺就当没有这个字段，不连累整个列表 */
  async #gather(id, raw, again = true) {
    const ref = this.root.doc(id), f = { ...raw };
    for (const [k, v] of Object.entries(raw)) if (v[0] === '@') {
      const L = []; for (const p of pieces(v)) L.push(await this.#fresh(ref.collection('big').doc(p)));
      if (L.every(s => s.exists)) f[k] = L.map(s => s.data().p).join('');
      else if (again) { const s = await this.#fresh(ref); return this.#gather(id, s.data()?.f || {}, false); }
      else f[k] = '';
    }
    return { raw, f };
  }
  /** 先存完再读；读的途中又有写入落盘就重读 */
  async #settled(o, read) { for (;;) { await this.flush(); const n = o.wrote, r = await read(); if (n === o.wrote) return r; } }

  /* ---------- 后台 ---------- */
  #sweep(b) {
    if (this.swept.has(b)) return; this.swept.add(b);
    this.bg = this.bg.then(async () => {
      const ref = this.root.doc(b), ink = ref.collection('chunks'), done = () => this.#call(() => this.root.doc('~' + b).delete(), WRITE_MS), cut = [];
      /** 画板文档又有了（别的设备还在画，或当初没删成）：停手，已删的放回去。笔迹块换个键放，免得盖掉人家的 */
      const kept = async () => {
        if (!(await this.#fresh(ref)).exists) return false;
        for (const [col, c] of cut) { const d = col === ink ? { ...c, k: this.#tick() } : c; await this.#call(() => col.doc(d.k).set(d), WRITE_MS); }
        await done(); return this.swept.delete(b);
      };
      for (const col of [ink, ref.collection('big')]) for (const [i, c] of (await this.#all(col, 'k')).entries()) {
        if (i % 8 === 0 && await kept()) return;
        cut.push([col, c]); await this.#call(() => col.doc(c.k).delete(), WRITE_MS);
      }
      if (await kept()) return;
      await done();
      this.retryAt = 0; if (this.pending) this.#arm();   // 腾出空间后，之前存不下的马上再试
    }).catch(() => this.swept.delete(b));
  }
  /** 整理：把没人会再写的零碎旧块并成大块。先写新块、读回核对，再逐个删旧块；中断只会留下重复，不会丢 */
  #compact(B, docs) {
    const now = Date.now(), old = docs.filter(c => now - c.t > OLD);
    if (B.tidied || old.length < 8 || docs.some(c => c.z && now - c.t <= OLD)) return;
    const M = merge(docs), gone = merge(old).dead, live = new Set();
    for (const [id, r] of M.st) if (!(gone.get(id) >= r.v)) { live.add(r); for (const p of M.geo(r) || []) live.add(p); } // 新墓碑还不算数：删除者没见过的修改可能在路上
    for (const c of old) for (const p of c.g) if (!M.st.has(p.id) && M.dead.has(p.id) && !gone.has(p.id)) live.add(p);
    const src = old.filter(c => [...c.s, ...c.g].reduce((n, r) => n + (live.has(r) ? weigh(r) : 0), 0) < FULL * 0.55);
    if (src.length < 8) return;
    const q = { tail: null, touched: new Set() }; let i = 0;
    for (const c of src) for (const kind of ['g', 's']) for (const r of c[kind]) if (live.has(r)) this.#add(q, i++, kind, r);
    for (const [id, v] of merge(src).dead) if (M.st.get(id)?.v <= v) this.#add(q, i++, 'd', { id, v }); // 它管着的旧状态全部消失后（下一轮整理）才回收，这样删旧块中断也不会诈尸
    const out = [...q.touched]; if (out.length > src.length * 0.7) return;
    B.tidied = true;
    this.bg = this.bg.then(async () => {
      const step = async f => { await sleep(400); if (Date.now() - now > 3600e3) throw 0; return f(); }; // 放慢，不和正常保存抢限额；页面冻结过则计划作废
      await sleep(5000);
      for (const c of out) { c.n = 1; c.z = 1; await step(() => this.#call(() => B.col.doc(c.k).set(body(c)), WRITE_MS)); }
      for (const c of out) { const s = await step(() => this.#fresh(B.col.doc(c.k))); if (!s.exists || JSON.stringify(s.data()).length !== JSON.stringify(body(c)).length) return; }
      for (const c of src) { const ref = B.col.doc(c.k), s = await step(() => this.#fresh(ref)); if (s.exists && s.data().n === c.n) await this.#call(() => ref.delete(), WRITE_MS); }
    }).catch(() => {});  // 旧块还在，两天后再整理
  }
}

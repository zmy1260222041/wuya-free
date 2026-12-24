import { plain, uid } from './board.js';
import { inkBox } from './ink.js';

const DB = 'wuya', V = 1, STUCK = 8000;
const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const done = t => new Promise((ok, no) => { t.oncomplete = () => ok(); t.onabort = () => no(t.error || new Error('aborted')); });   // 出错必然跟着 abort，那时 t.error 才有值
/** 兜底：数据库一直没有回音也算失败，免得后面的保存永远排队 */
const within = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('timeout')), ms); })]).finally(() => clearTimeout(t)); };
const replay = (M, e) => { for (const id of e.del) M.delete(id); for (const o of e.put) M.set(o.id, o); };
const lost = e => Object.assign(new Error('暂时读不到存在这台设备上的画板。先别关页面，过一会儿再试'), { cause: e });

/**
 * IndexedDB 存储；不可用时（隐私模式/受限 iframe）退回内存并如实报告。
 * iOS 会把后台页面的数据库连接断掉，断了就重连；存不上的留在队里一直重试，写成功之前绝不丢。
 */
export class Store {
  static async open() {
    const s = new Store();
    s.metas = new Map(); s.dirty = new Set(); s.q = [];   // 画板信息（也用来在读不到库时给出列表）；其中还没存上的；没存上的笔迹，按先后
    s.run = Promise.resolve(); s.timer = s.bad = 0; s.told = false; s.db = s.mem = null;   // bad：从什么时候起一直存不上
    s.onError = () => {}; s.onSaved = () => {};           // onError(原因, stuck)：每次没存上都报；一次故障拖久了，stuck 为 true 只报一回，该劝用户去备份了
    try { await s.#connect(); navigator.storage?.persist?.().catch(() => {}); } catch { s.mem = new Map(); }
    s.durable = !s.mem;
    return s;
  }
  /** 还有没存上的内容 */
  get pending() { return this.q.length > 0 || this.dirty.size > 0; }

  async #connect() {
    const r = indexedDB.open(DB, V);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('boards', { keyPath: 'id' });
      d.createObjectStore('objs', { keyPath: ['b', 'id'] }).createIndex('b', 'b');
    };
    const d = await req(r); if (this.db) return d.close();   // 两处同时在重连：留先到的
    d.onclose = d.onversionchange = () => this.#drop(d); this.db = d;
  }
  #drop(d) { if (this.db === d) this.db = null; d.close(); }
  /** 跑一个事务，返回 f 给出的那个请求的结果。连接可能早就断了，要用时才知道：换个新连接再跑一次 */
  async #tx(names, mode, f) {
    for (let again = true; ; again = false) {
      let d, t;
      try {
        if (!this.db) await within(this.#connect(), 10_000);
        d = this.db; t = d.transaction(names, mode); const r = f(t); await within(done(t), 60_000); return r?.result;
      } catch (e) {
        try { t?.abort(); } catch { /* 已经结束了 */ }
        if (!d || !again || e?.name === 'QuotaExceededError') throw e;
        this.#drop(d);
      }
    }
  }
  /** 一次只写一批：失败的那批重试时，不会盖掉后来已经写好的 */
  #serial(f) { const p = this.run.then(f); this.run = p.catch(() => {}); return p; }

  async boards() {
    if (!this.mem) try {
      const L = await this.#tx('boards', 'readonly', t => t.objectStore('boards').getAll()), M = new Map(L.map(b => [b.id, b]));
      for (const id of this.dirty) M.set(id, this.metas.get(id)); this.metas = M;
    } catch (e) { if (!this.metas.size) throw lost(e); }   // 给上次的列表：库坏了的时候，更要能从列表里备份
    return [...this.metas.values()].sort((a, b) => b.updated - a.updated);
  }
  /** 存不上不抛错，和笔迹一样留着重试 */
  async saveBoard(b) { this.metas.set(b.id, { ...b }); this.dirty.add(b.id); return this.flush(); }
  async objs(b) {
    let M = this.mem?.get(b);
    if (!this.mem) try { M = new Map((await this.#tx('objs', 'readonly', t => t.objectStore('objs').index('b').getAll(b))).map(({ b: _, ...o }) => [o.id, o])); } catch (e) { throw lost(e); }
    M = new Map(M); for (const e of this.q) if (e.b === b) replay(M, e);   // 还没存上的也要算进来
    return [...M.values()];
  }
  remove(b) {
    return this.#serial(async () => {
      if (!this.mem) await this.#tx(['boards', 'objs'], 'readwrite', t => {
        t.objectStore('boards').delete(b);
        const c = t.objectStore('objs').index('b').openKeyCursor(b);
        c.onsuccess = () => { const k = c.result; if (k) { t.objectStore('objs').delete(k.primaryKey); k.continue(); } };
      });
      this.mem?.delete(b); this.metas.delete(b); this.dirty.delete(b); this.q = this.q.filter(e => e.b !== b);
    });
  }
  /** 增量写入：合并 120ms 内的改动，一个事务落盘 */
  write(b, put, del) { this.q.push({ b, put: put.map(plain), del }); this.#arm(120); }
  #arm(ms) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), ms); }
  /** 立刻存。存完或本次尝试失败后 resolve，结果看 pending */
  flush() { clearTimeout(this.timer); return this.#serial(() => this.#pass()); }
  async #pass() {
    const q = this.q.slice(), metas = [...this.dirty].map(id => this.metas.get(id)); if (!q.length && !metas.length) return;
    try {
      if (this.mem) for (const e of q) { let M = this.mem.get(e.b); if (!M) this.mem.set(e.b, M = new Map()); replay(M, e); }
      else await this.#tx(['boards', 'objs'], 'readwrite', t => {
        const B = t.objectStore('boards'), O = t.objectStore('objs'); for (const m of metas) B.put(m);
        for (const e of q) { for (const id of e.del) O.delete([e.b, id]); for (const o of e.put) O.put({ ...o, b: e.b }); }
      });
    } catch (e) {
      const now = Date.now(), T = now - (this.bad ||= now), stuck = !this.told && T >= STUCK; if (stuck) this.told = true;
      this.#arm(Math.min(15_000, Math.max(1000, T / 2)));  // 间隔看故障持续了多久，不看试过几次：一直在画的人，接上后也能马上存好
      return this.onError(e, stuck);
    }
    this.q.splice(0, q.length); for (const m of metas) if (this.metas.get(m.id) === m) this.dirty.delete(m.id);   // 存的途中又改了的，留给下一批
    this.bad = 0; this.told = false; if (!this.pending) this.onSaved();
  }
}

/* ---------- 备份文件 ---------- */
const b64 = f => { const u = new Uint8Array(f.buffer, f.byteOffset, f.byteLength); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Float32Array(u.buffer); };

/** 物体 ↔ 可 JSON 化的形式 */
export function pack(o) { const q = plain(o); if (q.pts) q.pts = b64(q.pts); return q; }
const num = (v, f = 0) => (Number.isFinite(v) ? v : f), clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// 自己画出来的远远到不了这些界限（一笔最长几千像素）；超出的多半是坏文件，照收会把整个应用卡死
const FAR = 1e6, WORLD = 1e30, DEEP = 1e14, LONG = 5000;
const near = v => Math.abs(v) <= FAR;
/** 不可信输入 → 物体；不合法返回 null。云端读回自己的数据也走这里，所以只拒绝不可能的数值，不截短内容 */
export function unpack(o) {
  try {
    const q = { id: String(o.id || uid()), k: o.k === 'text' ? 'text' : 'ink', x: num(o.x), xl: num(o.xl), y: num(o.y), yl: num(o.yl), s: num(o.s, 1), r: num(o.r), z: num(o.z), c: String(o.c || 'ink') };
    if (!(q.s > 1 / DEEP && q.s < DEEP) || ![q.x, q.xl, q.y, q.yl].every(v => Math.abs(v) < WORLD)) return null;
    if (o.ai) q.ai = 1;
    if (q.k === 'ink') { q.pts = unb64(o.pts); if (q.pts.length < 3 || q.pts.length % 3 || !q.pts.every((v, i) => near(v) && (i % 3 < 2 || v >= 0))) return null; q.bb = inkBox(q.pts); }
    else { q.text = String(o.text || ''); q.w = clamp(num(o.w, 240), 20, 4000); q.fs = clamp(num(o.fs, 18), 4, 200); const b = o.bb; q.bb = Array.isArray(b) && b.length === 4 && b.every(v => Number.isFinite(v) && near(v)) && b[0] < b[2] && b[1] < b[3] ? b.slice() : [0, 0, q.w, q.fs * 1.5]; }
    return q;
  } catch { return null; }
}
export function exportJSON(meta, objs) { return JSON.stringify({ app: 'wuya', v: 1, name: meta.name, cam: meta.cam, objs: objs.map(pack) }); }
/** skipped：读不出来、没有导入的物体数 */
export function importJSON(text) {
  let d; try { d = JSON.parse(text); } catch { d = null; }
  if (d?.app !== 'wuya' || !Array.isArray(d.objs)) throw new Error('这不是无涯的备份文件');
  const objs = d.objs.map(o => unpack({ ...o, id: '', text: String(o?.text || '').slice(0, LONG) })).filter(Boolean), { x, xl = 0, y, yl = 0, z } = d.cam || {};
  return { name: String(d.name || '导入的画板').slice(0, 60), cam: z > 0 && [x, xl, y, yl, z].every(Number.isFinite) ? { x, xl, y, yl, z } : null, objs, skipped: d.objs.length - objs.length };
}

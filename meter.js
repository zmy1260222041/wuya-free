// 中转记在 Cloudflare 里的东西，一共两本：Meter 管次数和花的钱；Log 是操作日志，留 30 天。
import { DurableObject } from 'cloudflare:workers';
import { looks, nets, tally } from './rules.js';
export const today = () => new Date().toISOString().slice(0, 10);
const dawn = () => Math.floor(Date.now() / 864e5 + 1) * 864e5 + 1000, hex = (b, n) => [...new Uint8Array(b, 0, n)].map(x => x.toString(16).padStart(2, '0')).join(''), hash = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)), 9);      // dawn：世界时下一个零点

/** 当天的数，第二天就删。网络地址不存原样：用当天随机的一串字打乱，那串字也只留一天 */
class Count extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; this.sql.exec('CREATE TABLE IF NOT EXISTS used (day TEXT, what TEXT, n, PRIMARY KEY (day, what))'); }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  /** 没人来十秒，Cloudflare 就把它从内存里请出去，下一个人来时重新醒：那时只看一眼今天开过张没有。每次醒来都翻一遍全表，几天就把每天能读的行数用完 */
  day() { const d = today(); if (d !== this.today) { this.today = d; if (!this.one('SELECT n FROM used WHERE day = ? LIMIT 1', d)) { this.turn(d); this.sql.exec("INSERT OR IGNORE INTO used VALUES (?, 'open', 1)", d); this.ctx.storage.setAlarm(dawn()); } } return d; }
  /** 换了一天 */
  turn(d) { this.sql.exec('DELETE FROM used WHERE day <> ?', d); }
  /** 过了零点就删，不等下一个人来 */
  alarm() { this.today = undefined; this.turn(today()); }
  n(what) { return this.one('SELECT n FROM used WHERE day = ? AND what = ?', this.day(), what)?.n || 0; }
  /** list：[[名目, 上限, 超了算谁的]]。都没超才一起记上，返回 ''；有超的一个都不记，返回算谁的 */
  take(list, n) { const d = this.day(); for (const [w, cap, who] of list) if (this.n(w) + n > cap) return who; for (const [w] of list) this.sql.exec('INSERT INTO used VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n', d, w, n); return ''; }
  /** 多退少补：n 为负是补记。day：占的那天；过了零点就不用退了 */
  give(names, n, day) { const d = this.day(); if (day !== d) return; for (const w of names) this.sql.exec('UPDATE used SET n = MAX(0, n - ?) WHERE day = ? AND what = ?', n, d, w); }
  /** 网络地址 → [同一户, 同一大片] 打乱后的编号 */
  async net(ip) { const d = this.day(); if (!this.n('salt')) this.sql.exec("INSERT INTO used VALUES (?, 'salt', ?)", d, crypto.randomUUID()); const s = this.n('salt'); return Promise.all(nets(ip).map(x => hash(s + x))); }
}

const FAILS = 20, MARK = 30, IDLE = 180, PAST = 60;      // FAILS：没答成的退还次数，每人每天最多退这么多回，不然故意发必被拒的内容就能一直占着模型；全站最多退十倍。后三个是留几天：设备记号、不再来的人、每天的合计
/** 次数、钱、通行证。
 *  通行证是中转发的一串随机编号，网页自己编不出来；次数记在它名下，一共就那么多，不按天恢复。
 *  开无痕窗口、清掉数据、换浏览器，通行证就没了：来领新的时，先看这个网络里有没有样子相同的设备领过，有就接着用那张，次数不重新算 */
export class Meter extends Count {
  constructor(ctx, env) {
    super(ctx, env); for (const q of ['pass (id TEXT PRIMARY KEY, used INTEGER, seen INTEGER) WITHOUT ROWID', 'mark (m TEXT, id TEXT, net TEXT, seen INTEGER, PRIMARY KEY (m, id)) WITHOUT ROWID', 'month (home TEXT PRIMARY KEY, since INTEGER, n INTEGER) WITHOUT ROWID', 'keep (k TEXT PRIMARY KEY, v)', 'past (day TEXT, what TEXT, n, PRIMARY KEY (day, what)) WITHOUT ROWID']) this.sql.exec('CREATE TABLE IF NOT EXISTS ' + q); this.sql.exec('CREATE INDEX IF NOT EXISTS mark_net ON mark (net)');
    this.sql.exec("INSERT OR IGNORE INTO keep VALUES ('salt', ?)", crypto.randomUUID()); this.salt = this.one("SELECT v FROM keep WHERE k = 'salt'").v;
  }
  /** 每天的合计留下来给站主看，别的删掉 */
  turn(d) {
    this.sql.exec("INSERT OR REPLACE INTO past SELECT day, what, n FROM used WHERE day <> ? AND what IN ('yuan', 'all', 'paid', 'new', 'stop')", d); super.turn(d); const now = Date.now(), ago = n => new Date(now - n * 864e5).toISOString().slice(0, 10);
    this.sql.exec('DELETE FROM past WHERE day < ?', ago(PAST)); this.sql.exec('DELETE FROM mark WHERE seen < ?', now - MARK * 864e5); this.sql.exec('DELETE FROM month WHERE since < ?', now - MARK * 864e5); this.sql.exec('DELETE FROM pass WHERE seen < ?', now - IDLE * 864e5);
  }
  alarm() { super.alarm(); if (this.one('SELECT id FROM pass LIMIT 1')) this.ctx.storage.setAlarm(dawn()); }      // 没人来也照样到期就删。通行证留得最久，它删完了别的也早没了
  /** 一分钟里太密：只记在内存里，不占每天能写的行数 */
  fast(k, cap) { const m = Math.floor(Date.now() / 6e4); if (m !== this.min) { this.min = m; this.hot = new Map(); } const n = (this.hot.get(k) || 0) + 1; this.hot.set(k, n); return n > cap; }
  /** 拦下的也数一数，站主看得到。每个网络一天只记前 50 次，全站 5000 次，免得被人刷满能写的行数 */
  stop(net, no) { this.take([['s:' + net, 50, 'x'], ['stop', 5000, 'x']], 1); return { no }; }

  /** 网络地址 → [同一户, 同一大片]，隔天也对得上的编号 */
  homes(ip) { return Promise.all(nets(ip).map(x => hash(this.salt + x))); }
  /** 这个网络 30 天里用了几次。从第一次用算起，满 30 天清零 */
  spent(home) { const r = this.one('SELECT since, n FROM month WHERE home = ?', home); return r && Date.now() - r.since < MARK * 864e5 ? r.n : 0; }
  spend(home) { this.spent(home) ? this.sql.exec('UPDATE month SET n = n + 1 WHERE home = ?', home) : this.sql.exec('INSERT OR REPLACE INTO month VALUES (?, ?, 1)', home, Date.now()); }

  /** 领通行证，或者拿着旧的来报到。返回 {id, left, same}；same：没带旧的，是按样子认出来的 */
  async pass(ip, id, dev, C) {
    const [net, wide] = await this.net(ip), [home] = await this.homes(ip), M = await Promise.all(looks(dev).map(x => hash(home + x))), now = Date.now(); if (this.fast('g' + net, 120)) return this.stop(net, 'fast');
    let p = id && this.one('SELECT id, used, seen FROM pass WHERE id = ?', id), same = false;
    if (!p) {
      const kin = this.sql.exec(`SELECT DISTINCT p.id, p.used, p.seen FROM mark m JOIN pass p ON p.id = m.id WHERE m.m IN (${M.map(() => '?')}) ORDER BY p.used`, ...M).toArray(), around = this.one('SELECT COUNT(*) AS n FROM (SELECT DISTINCT id FROM mark WHERE net = ? LIMIT 400)', home).n;
      // 样子相同就当是同一台。这个网络里出现过八张以上不同的通行证，才慢慢放宽：每多四张，同一种样子就多认一台。全班同一款 iPad 的，分不出是几个人还是一个人反复开无痕，合用一份。
      // 乱编设备样子能多领几张，但一个网络 30 天里一共就那么多次（month），多领也没用。不能为了防这个让陌生人合用一张：有人用完，别人的也跟着没了
      if (kin.length && kin.length >= Math.floor(around / 4)) { p = kin[0]; same = true; }
      else { const no = this.take([['w:' + net, C.fresh, 'net'], ...(wide === net ? [] : [['w:' + wide, C.fresh * 3, 'net']]), ['new', C.news, 'all']], 1); if (no) return this.stop(net, no); p = { id: hex(crypto.getRandomValues(new Uint8Array(16)).buffer, 16), used: 0, seen: now }; this.sql.exec('INSERT INTO pass VALUES (?, 0, ?)', p.id, now); }
    }
    if (now - p.seen > 864e5) this.sql.exec('UPDATE pass SET seen = ? WHERE id = ?', now, p.id);
    for (const m of M) { const old = this.one('SELECT seen FROM mark WHERE m = ? AND id = ?', m, p.id)?.seen; if (old > now - 864e5 || this.take([['m:' + p.id, 20, 'x']], 1)) continue; this.sql.exec('INSERT OR REPLACE INTO mark VALUES (?, ?, ?, ?)', m, p.id, home, now); }
    return { id: p.id, left: Math.max(0, C.person - p.used), of: C.person, same };
  }
  /** 要看一次图：查通行证、查有没有太密，占一次。est：估计花多少钱，0 是没配付费的。返回 {no} 或 {net, wide, home, far, day, left, paid}，paid 是记在哪几处的账上，没走付费的是空 */
  async begin(ip, id, C, est) {
    const [net, wide] = await this.net(ip), [home, far] = await this.homes(ip), one = home === far, day = this.day(), p = this.one('SELECT used FROM pass WHERE id = ?', id); if (!p) return { no: 'pass' };
    if (this.fast('p' + id, C.minute) || this.fast('n' + net, C.minute * 5)) return this.stop(net, 'fast'); if (p.used >= C.person) return this.stop(net, 'you'); if (this.spent(home) >= C.month || !one && this.spent(far) >= C.month * 3) return this.stop(net, 'month');
    const no = this.take([['n:' + net, C.net, 'net'], ...(wide === net ? [] : [['n:' + wide, Math.max(C.net, Math.min(C.net * 3, C.all / 4)), 'net']]), ['all', C.all, 'all']], 1); if (no) return this.stop(net, no);
    this.sql.exec('UPDATE pass SET used = used + 1 WHERE id = ?', id); this.spend(home); if (!one) this.spend(far); const bill = est > 0 ? [['y:' + net, C.yuan / 3, 'x'], ...(wide === net ? [] : [['y:' + wide, C.yuan / 2, 'x']]), ['yuan', C.yuan, 'x']] : [], paid = est > 0 && !this.take(bill, est) ? bill.map(b => b[0]) : null; if (paid) this.take([['paid', Infinity, 'x']], 1);      // 一个网络最多花掉当天的三分之一，一大片最多一半
    return { net, wide, home, far, day, paid, left: C.person - p.used - 1 };
  }
  /** 付费的答完了：按真正花的结。more：多占的退回，少占的（负数）补上。ok：没答成 */
  settle(paid, more, day, ok = true) { this.give(paid, more, day); if (!ok) this.give(['paid'], 1, day); }
  /** 没答成：退还次数。退得太多的不再退。go：begin 返回的 */
  undo(id, { net, wide, home, far, day }) { if (this.take([['f:' + id, FAILS, 'x'], ['f:' + net, FAILS * 5, 'x'], ['fa', FAILS * 10, 'x']], 1)) return; this.sql.exec('UPDATE pass SET used = MAX(0, used - 1) WHERE id = ?', id); for (const h of new Set([home, far])) this.sql.exec('UPDATE month SET n = MAX(0, n - 1) WHERE home = ?', h); this.give([...new Set(['n:' + net, 'n:' + wide]), 'all'], 1, day); }
  /** 要听写：只查通行证。返回 {no} 或 {net, wide} */
  async enter(ip, id, C) { const [net, wide] = await this.net(ip); if (!this.one('SELECT id FROM pass WHERE id = ?', id)) return { no: 'pass' }; return this.fast('t' + id, C.minute * 2) ? this.stop(net, 'fast') : { net, wide }; }
  /** 给站主看的账：今天和以前每天 */
  bill() { const d = this.day(), L = this.sql.exec("SELECT day, what, n FROM past UNION ALL SELECT day, what, n FROM used WHERE day = ? AND what IN ('yuan', 'all', 'paid', 'new', 'stop') ORDER BY day DESC", d).toArray(), by = {}; for (const { day, what, n } of L) (by[day] ||= {})[what] = n; return { today: by[d] || {}, month: Object.entries(by).filter(([k]) => k.slice(0, 7) === d.slice(0, 7)).reduce((s, [, v]) => s + (v.yuan || 0), 0) }; }
}

const KEEP = 30, WRONG = 30;      // 日志留几天；同一个网络一天最多试错几次密码
/** 操作日志。只存“第几位访客、什么时候、做了什么”，动作都在 rules.js 的单子上，没有画面、文字和网络地址。
 *  一批动作存成一行：免费计划每天只能写十万行，写满了连看图都会停，所以每天收多少批也有上限 */
export class Log extends Count {
  constructor(ctx, env) { super(ctx, env); for (const q of ['who (n INTEGER PRIMARY KEY, id TEXT UNIQUE, times INTEGER)', 'visit (sid TEXT PRIMARY KEY, who INTEGER, nth INTEGER, start INTEGER, last INTEGER, info TEXT, sum TEXT) WITHOUT ROWID', 'part (sid TEXT, k INTEGER, data TEXT, PRIMARY KEY (sid, k)) WITHOUT ROWID']) this.sql.exec('CREATE TABLE IF NOT EXISTS ' + q); this.sql.exec('CREATE INDEX IF NOT EXISTS visit_start ON visit (start)'); this.sql.exec('CREATE INDEX IF NOT EXISTS visit_who ON visit (who)'); }
  /** 收一批。同一批送来两次（关页面时会补送）只记一次。返回 '' 或超了算谁的 */
  async add(ip, b, cap) {
    const [net] = await this.net(ip), v = this.one('SELECT who, last, sum FROM visit WHERE sid = ?', b.sid), w = this.one('SELECT n, times FROM who WHERE id = ?', b.id); if (v && v.who !== w?.n || v && this.one('SELECT k FROM part WHERE sid = ? AND k = ?', b.sid, b.k)) return '';
    const no = this.take([['p:' + b.id, cap.person, 'you'], ['n:' + net, cap.net, 'you'], ['all', cap.all, 'all']], 1); if (no) return no;
    const sum = JSON.stringify(tally(b.ev, v && JSON.parse(v.sum)));
    if (v) this.sql.exec('UPDATE visit SET last = ?, sum = ? WHERE sid = ?', Math.max(v.last, b.now), sum, b.sid);
    else { this.sql.exec('INSERT INTO who (id, times) VALUES (?, 1) ON CONFLICT (id) DO UPDATE SET times = times + 1', b.id); const p = this.one('SELECT n, times FROM who WHERE id = ?', b.id); this.sql.exec('INSERT INTO visit VALUES (?, ?, ?, ?, ?, ?, ?)', b.sid, p.n, p.times, b.start, b.now, JSON.stringify(b.info), sum); }
    this.sql.exec('INSERT INTO part VALUES (?, ?, ?)', b.sid, b.k, JSON.stringify(b.ev)); return '';
  }
  /** 他关掉了记录：把他的全删掉 */
  forget(id) { const w = this.one('SELECT n FROM who WHERE id = ?', id); if (!w) return; this.sql.exec('DELETE FROM part WHERE sid IN (SELECT sid FROM visit WHERE who = ?)', w.n); this.sql.exec('DELETE FROM visit WHERE who = ?', w.n); this.sql.exec('DELETE FROM who WHERE n = ?', w.n); }
  /** 站主来看。right：密码对不对。q.days：要不要最近 30 天的柱子，那得把所有来访读一遍，免费计划每天能读的行数有限，所以网页只在刚打开时要。试错太多次的那个网络，当天对的也不给看，不然等于没有上限 */
  async look(ip, right, q) {
    const [net, wide] = await this.net(ip), L = [['bad:' + net, WRONG, 'you'], ...(wide === net ? [] : [['bad:' + wide, WRONG * 3, 'you']])]; if (L.some(([w, cap]) => this.n(w) >= cap)) return { no: 'wait' }; if (!right) { this.take(L, 1); return { no: 'key' }; }
    if (q.sid) return { parts: this.sql.exec('SELECT data FROM part WHERE sid = ? ORDER BY k', q.sid).toArray().flatMap(r => JSON.parse(r.data)) };
    const days = q.days && this.sql.exec('SELECT CAST((start + ?) / 86400000 AS INTEGER) AS day, COUNT(DISTINCT who) AS people, COUNT(*) AS times FROM visit GROUP BY day ORDER BY day', q.tz).toArray();
    return { days, keep: KEEP, used: this.n('all'), visits: this.sql.exec('SELECT sid, who, nth, start, last, info, sum FROM visit WHERE start >= ? AND start < ? ORDER BY start DESC LIMIT 600', q.from, q.to).toArray().map(v => ({ ...v, info: JSON.parse(v.info), sum: JSON.parse(v.sum) })) };
  }
  /** 每天零点：次数清零，过了 30 天的删掉。没人来也照样删 */
  alarm() { super.alarm(); this.sweep(Date.now()); }
  sweep(now) {
    const old = now - KEEP * 864e5; this.sql.exec('DELETE FROM part WHERE sid IN (SELECT sid FROM visit WHERE last < ?)', old); this.sql.exec('DELETE FROM visit WHERE last < ?', old); this.sql.exec('DELETE FROM who WHERE n NOT IN (SELECT who FROM visit)');
    if (this.one('SELECT n FROM who LIMIT 1')) this.ctx.storage.setAlarm(dawn());
  }
}

// 中转记在 Cloudflare 里的东西，一共两本：Meter 数次数，当天就删；Log 是操作日志，留 30 天。
import { DurableObject } from 'cloudflare:workers';
import { tally } from './rules.js';
export const today = () => new Date().toISOString().slice(0, 10);
const dawn = () => Math.floor(Date.now() / 864e5 + 1) * 864e5 + 1000;      // 世界时下一个零点

/** 数次数。只存“今天谁用了几次”，第二天就删。网络地址不存原样：用当天随机的一串字打乱，那串字也只留一天 */
export class Meter extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; this.sql.exec('CREATE TABLE IF NOT EXISTS used (day TEXT, what TEXT, n, PRIMARY KEY (day, what))'); }
  day() { const d = today(); if (d !== this.today) { this.today = d; this.sql.exec('DELETE FROM used WHERE day <> ?', d); this.ctx.storage.setAlarm(dawn()); } return d; }
  /** 过了零点就删，不等下一个人来 */
  alarm() { this.today = undefined; this.sql.exec('DELETE FROM used WHERE day <> ?', today()); }
  /** list：[[名目, 上限, 超了算谁的]]。都没超才一起记上，返回 ''；有超的一个都不记，返回算谁的 */
  take(list, n) { const d = this.day(); for (const [w, cap, who] of list) if ((this.sql.exec('SELECT n FROM used WHERE day = ? AND what = ?', d, w).toArray()[0]?.n || 0) + n > cap) return who; for (const [w] of list) this.sql.exec('INSERT INTO used VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n', d, w, n); return ''; }
  /** 网络地址 → 打乱后的编号。同一户的 IPv6 只算一个 */
  async net(ip) {
    const d = this.day(), s = () => this.sql.exec("SELECT n FROM used WHERE day = ? AND what = 'salt'", d).toArray()[0]?.n; if (!s()) this.sql.exec("INSERT INTO used VALUES (?, 'salt', ?)", d, crypto.randomUUID());
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s() + (ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip))); return [...new Uint8Array(h, 0, 9)].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  /** 多退少补：n 为负是补记。day：占的那天；过了零点就不用退了 */
  give(names, n, day) { const d = this.day(); if (day !== d) return; for (const w of names) this.sql.exec('UPDATE used SET n = MAX(0, n - ?) WHERE day = ? AND what = ?', n, d, w); }
}

const KEEP = 30, WRONG = 30;      // 日志留几天；同一个网络一天最多试错几次密码
/** 操作日志。只存“第几位访客、什么时候、做了什么”，动作都在 rules.js 的单子上，没有画面、文字和网络地址。
 *  一批动作存成一行：免费计划每天只能写十万行，写满了连看图都会停，所以每天收多少批也有上限 */
export class Log extends Meter {
  constructor(ctx, env) { super(ctx, env); for (const q of ['who (n INTEGER PRIMARY KEY, id TEXT UNIQUE, times INTEGER)', 'visit (sid TEXT PRIMARY KEY, who INTEGER, nth INTEGER, start INTEGER, last INTEGER, info TEXT, sum TEXT) WITHOUT ROWID', 'part (sid TEXT, k INTEGER, data TEXT, PRIMARY KEY (sid, k)) WITHOUT ROWID']) this.sql.exec('CREATE TABLE IF NOT EXISTS ' + q); this.sql.exec('CREATE INDEX IF NOT EXISTS visit_start ON visit (start)'); this.sql.exec('CREATE INDEX IF NOT EXISTS visit_who ON visit (who)'); }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  /** 收一批。同一批送来两次（关页面时会补送）只记一次。返回 '' 或超了算谁的 */
  async add(ip, b, cap) {
    const net = await this.net(ip), v = this.one('SELECT who, last, sum FROM visit WHERE sid = ?', b.sid), w = this.one('SELECT n, times FROM who WHERE id = ?', b.id); if (v && v.who !== w?.n || v && this.one('SELECT k FROM part WHERE sid = ? AND k = ?', b.sid, b.k)) return '';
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
    const bad = 'bad:' + await this.net(ip), d = this.day(), n = w => this.one('SELECT n FROM used WHERE day = ? AND what = ?', d, w)?.n || 0; if (n(bad) >= WRONG) return { no: 'wait' }; if (!right) { this.take([[bad, WRONG, 'you']], 1); return { no: 'key' }; }
    if (q.sid) return { parts: this.sql.exec('SELECT data FROM part WHERE sid = ? ORDER BY k', q.sid).toArray().flatMap(r => JSON.parse(r.data)) };
    const days = q.days && this.sql.exec('SELECT CAST((start + ?) / 86400000 AS INTEGER) AS day, COUNT(DISTINCT who) AS people, COUNT(*) AS times FROM visit GROUP BY day ORDER BY day', q.tz).toArray();
    return { days, keep: KEEP, used: n('all'), visits: this.sql.exec('SELECT sid, who, nth, start, last, info, sum FROM visit WHERE start >= ? AND start < ? ORDER BY start DESC LIMIT 600', q.from, q.to).toArray().map(v => ({ ...v, info: JSON.parse(v.info), sum: JSON.parse(v.sum) })) };
  }
  /** 每天零点：次数清零，过了 30 天的删掉。没人来也照样删 */
  alarm() { super.alarm(); this.sweep(Date.now()); }
  sweep(now) {
    const old = now - KEEP * 864e5; this.sql.exec('DELETE FROM part WHERE sid IN (SELECT sid FROM visit WHERE last < ?)', old); this.sql.exec('DELETE FROM visit WHERE last < ?', old); this.sql.exec('DELETE FROM who WHERE n NOT IN (SELECT who FROM visit)');
    if (this.one('SELECT n FROM who LIMIT 1')) this.ctx.storage.setAlarm(dawn());
  }
}

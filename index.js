// 免费试用的中转：别人打开网页、不填 key 就能用 AI。部署见同目录的 README.md。
// key 只存在 Cloudflare 的加密变量里，绝不下发给网页。看图先用智谱的免费模型，它忙不过来或没配 key 时改用 Cloudflare 自带的；听写用 Cloudflare 自带的。
// 不能当通用代理用：模型、长度、图片张数都由这里定死，前面再加一句“只做学习导师”。次数按人、按网络、全站三层封顶。
import { DurableObject } from 'cloudflare:workers';
import { Bad, LIMIT, caf, cost, heard, hearCost, num, origins, tidy, wav16, zkey } from './rules.js';

const BASE = 'https://open.bigmodel.cn/api/paas/v4', SIGHT = 'glm-4.6v-flash', SPARE = '@cf/google/gemma-4-26b-a4b-it', EAR = '@cf/openai/whisper-large-v3-turbo';
const FIRST = 20_000, AGAIN = 1200;      // 多久还没开始回答就换一家；忙的时候等一下再试一次

/** 每天的上限，可以在 Worker 的变量里改。neurons：Cloudflare 每天免费 10000，留一点余量，这样付费账号也不会因此扣钱 */
const caps = env => ({ person: num(env.PER_PERSON, zkey(env) ? 60 : 30), net: num(env.PER_NETWORK, 300), all: num(env.PER_DAY, 2000), neurons: num(env.NEURONS, 9000), talk: num(env.TALK_SECONDS, 900) });
const FAILS = 20;      // 没答成的退还次数，每人每天最多退这么多回：不然故意发必被拒的内容，就能一直占着智谱。全站最多退十倍
const today = () => new Date().toISOString().slice(0, 10);
const nap = ms => new Promise(r => setTimeout(r, ms));

const daily = who => new Bad(429, who === 'you' ? 'free_you' : 'free_all', '今天的免费次数用完了');

/** 智谱。null：忙、超时或连不上，换一家 */
async function sight(q, env) {
  const body = JSON.stringify({ model: env.ZHIPU_MODEL || SIGHT, messages: q.messages, ...(q.tools.length && { tools: q.tools }), stream: true, max_tokens: LIMIT.out, thinking: { type: 'disabled' } });
  for (let i = 0; i < 2; i++) {
    if (i) await nap(AGAIN); const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), FIRST);
    try {
      const r = await fetch((env.ZHIPU_BASE || BASE).replace(/\/+$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + zkey(env) }, body, redirect: 'manual', signal: ctl.signal });
      if (r.ok && r.headers.get('content-type')?.includes('event-stream')) return await begun(r.body);
      const why = (await r.text()).slice(0, 200).replaceAll(zkey(env), '***'); console.log('智谱', r.status, why); if (r.status !== 429 && r.status < 500) return null;      // key 不对、内容被拒：再试也一样
    } catch (e) { console.log('智谱', e.name); if (e.name === 'AbortError') return null; } finally { clearTimeout(t); }
  }
  return null;
}
/** 等到第一段真的来了才算开始回答：先回 200 再卡住、在流里报错的，返回 null，换一家。之后照样边收边发 */
async function begun(body) {
  const [a, b] = body.tee(), rd = a.getReader(), d = new TextDecoder(); let s = '', x; do { x = await rd.read(); s += d.decode(x.value, { stream: true }); } while (!x.done && !/\n\r?\n/.test(s)); rd.cancel();
  if (s.trim() && !/"error"\s*:|"finish_reason"\s*:\s*"network_error"/.test(s)) return b; console.log('智谱', '流里出错'); b.cancel(); return null;
}
/** Cloudflare 自带的模型。一次拿到整段回答，再包成同样的流。返回 [流, 真正花的 neurons] */
async function spare(q, env) {
  const r = await env.AI.run(env.SPARE_MODEL || SPARE, { messages: q.messages, ...(q.tools.length && { tools: q.tools }), max_completion_tokens: LIMIT.out, chat_template_kwargs: { enable_thinking: false } });
  const k = r?.choices?.[0], m = k?.message || { content: r?.response, tool_calls: r?.tool_calls }, calls = (m.tool_calls || []).map((c, index) => { const f = c.function || c; return { index, id: c.id || 'c' + index, type: 'function', function: { name: f.name, arguments: typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments || {}) } }; });
  const u = r?.usage, spent = u?.prompt_tokens > 0 ? Math.ceil(u.prompt_tokens * .009091 + (u.completion_tokens || 0) * .027273) : Infinity;
  return [`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: m.content || '', ...(calls.length && { tool_calls: calls }) }, finish_reason: k?.finish_reason === 'length' ? 'length' : calls.length ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`, spent];
}
/** 说了多大的整段收，省不少 CPU（免费计划每次只有 10 毫秒）；没说的边收边数，超了就停 */
async function read(req, max) { const len = +req.headers.get('content-length'); if (len > max) throw new Bad(413, 'free_bad', '内容太长'); if (len) return req.text(); let n = 0, s = ''; const d = new TextDecoder(); for await (const c of req.body || []) { if ((n += c.length) > max) throw new Bad(413, 'free_bad', '内容太长'); s += d.decode(c, { stream: true }); } return s + d.decode(); }
/** 没答成：退还次数。退得太多的不再退 */
const refund = async (meter, who, names, n, day) => { if (!await meter.take([['f:' + who.id, FAILS, 'you'], ['fn:' + who.net, FAILS * 5, 'you'], ['fa', FAILS * 10, 'all']], 1)) await meter.give(names, n, day); };

async function chat(req, env, meter, who, C) {
  const day = today(), text = await read(req, LIMIT.bytes); let b; try { b = JSON.parse(text); } catch { throw new Bad(400, 'free_bad', '不是 JSON'); }
  const q = tidy(b), mine = [['p:' + who.id, C.person, 'you'], ['n:' + who.net, C.net, 'you'], ['all', C.all, 'all']], no = await meter.take(mine, 1); if (no) throw daily(no);
  try {
    let out = zkey(env) ? await sight(q, env) : null;
    if (!out) {
      const n = cost(q), full = await meter.take([['neurons', C.neurons, 'all']], n); if (full && !zkey(env)) throw daily('all'); if (full) throw new Bad(503, 'free_busy', '免费模型现在太忙');
      try { const [text, spent] = await spare(q, env); out = text; if (Number.isFinite(spent)) await meter.give(['neurons'], n - spent, day); } catch (e) { await meter.give(['neurons'], n, day); console.log('Cloudflare', String(e?.message).slice(0, 200)); throw /\b(3036|4006)\b|daily free allocation/.test(e?.message) && !zkey(env) ? daily('all') : new Bad(503, 'free_busy', '免费模型现在太忙'); }
    }
    return new Response(out, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  } catch (e) { await refund(meter, who, mine.map(m => m[0]), 1, day); throw e; }      // 没答成的不算次数
}
/** 听写模型收不收 CAF 只有真的跑起来才知道。收过一次就只用它，之后出错就是真的出错；从没收过、换成 WAV 才行的，记住用 WAV */
let head = '';
async function listen(env, audio, o) {
  if (head !== 'wav') try { const r = await env.AI.run(EAR, { audio: caf(audio), ...o }); head = 'caf'; return r; } catch (e) { if (head || /\b(3007|3008|3036|3040|4006)\b|daily free allocation|capacity/i.test(e?.message)) throw e; console.log('听写', String(e?.message).slice(0, 200)); }
  const r = await env.AI.run(EAR, { audio, ...o }); head ||= 'wav'; return r;
}
/** 听写。收 base64 的 16k 单声道 WAV，回 {text} */
async function hear(req, env, meter, who, C) {
  if (!C.all) throw new Bad(429, 'free_voice', '今天的免费语音用完了');      // PER_DAY 填 0：整个停掉
  const day = today(), audio = await read(req, LIMIT.speech); if (!wav16(audio)) throw new Bad(400, 'free_bad', '录音格式不对');
  const s = Math.max(1, Math.round(audio.length * .75 / 32000)), n = hearCost(s), L = [['t:' + who.id, C.talk, 'you'], ['tn:' + who.net, C.talk * 5, 'you']], no = await meter.take(L, s) || await meter.take([['neurons', C.neurons, 'all']], n); if (no) throw new Bad(429, 'free_voice', '今天的免费语音用完了');
  const lang = new URL(req.url).searchParams.get('lang') || 'zh';
  try { const r = await listen(env, audio, { task: 'transcribe', language: /^[a-z]{2}$/.test(lang) ? lang : 'zh', vad_filter: true, condition_on_previous_text: false, ...(lang === 'zh' && { initial_prompt: '以下是普通话，用简体字和标点。' }) }), more = Math.ceil(r?.transcription_info?.duration || 0) - s;
    if (more > 1) { await meter.give(['neurons'], n - hearCost(s + more), day); await meter.give(L.map(m => m[0]), -more, day); }      // 真正听了多久由它说了算，多的补记
    return Response.json({ text: heard(r?.text) }); }
  catch (e) { await meter.give(['neurons'], n, day); await refund(meter, who, L.map(m => m[0]), s, day); console.log('听写', String(e?.message).slice(0, 200)); throw new Bad(503, 'free_voice', '免费语音现在用不了'); }
}
/** 数次数。只存“今天谁用了几次”，第二天就删。网络地址不存原样：用当天随机的一串字打乱，那串字也只留一天 */
export class Meter extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; this.sql.exec('CREATE TABLE IF NOT EXISTS used (day TEXT, what TEXT, n, PRIMARY KEY (day, what))'); }
  day() { const d = today(); if (d !== this.today) { this.today = d; this.sql.exec('DELETE FROM used WHERE day <> ?', d); this.ctx.storage.setAlarm(Math.floor(Date.now() / 864e5 + 1) * 864e5 + 1000); } return d; }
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

export default {
  async fetch(req, env) {
    const url = new URL(req.url), from = req.headers.get('origin'), ok = origins(env.ALLOW_ORIGIN), cors = { vary: 'Origin', 'cache-control': 'no-store' };
    if (url.pathname === '/' && req.method === 'GET') return Response.json({ 无涯免费中转: '在运行', 智谱: zkey(env) ? '已配置' : '没有配置，只用 Cloudflare 自带的模型', 允许的网页: ok }, { headers: cors });      // 部署完打开看一眼
    const fail = e => Response.json({ error: { code: e.code, message: e.message } }, { status: e.status, headers: { ...cors, 'x-should-retry': 'false', 'retry-after': String(e.status === 429 ? Math.ceil((86400e3 - Date.now() % 86400e3) / 1000) : 60) } });
    if (!from || !ok.includes(from)) return fail(new Bad(403, 'free_origin', '这个中转只给指定的网页用'));
    cors['access-control-allow-origin'] = from; cors['access-control-expose-headers'] = 'retry-after, x-should-retry';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, x-wuya-id', 'access-control-max-age': '7200' } });
    const act = req.method === 'POST' && { '/v1/chat/completions': chat, '/v1/transcribe': hear }[url.pathname]; if (!act) return fail(new Bad(404, 'free_bad', '没有这个接口'));
    const id = req.headers.get('x-wuya-id') || ''; if (!/^[\w-]{8,64}$/.test(id)) return fail(new Bad(400, 'free_bad', '缺少编号')); if (+req.headers.get('content-length') > LIMIT.speech) return fail(new Bad(413, 'free_bad', '内容太长'));
    const meter = env.METER.get(env.METER.idFromName('all'));
    try { const r = await act(req, env, meter, { id, net: await meter.net(req.headers.get('cf-connecting-ip') || '') }, caps(env)); for (const k in cors) r.headers.set(k, cors[k]); return r; }
    catch (e) { if (!(e instanceof Bad)) console.log('出错', String(e?.message).slice(0, 200)); return fail(e instanceof Bad ? e : new Bad(503, 'free_busy', '免费模型现在用不了')); }
  },
};

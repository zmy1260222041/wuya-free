// 免费试用的中转：别人打开网页、不填 key 就能用 AI。部署见同目录的 README.md。
// key 只存在 Cloudflare 的加密变量里，绝不下发给网页。看图先用 DeepSeek（花钱的），当天的钱用完、它出错或没配 key 时换智谱的免费模型，再不行换 Cloudflare 自带的；听写用 Cloudflare 自带的。
// 不能当通用代理用：模型、长度、图片张数由这里定死，导师的说明和工具只认网页自带的那几份。每人一共就那么多次，再按网络、全站、当天花的钱封顶。
import { Bad, LIMIT, acts, caf, cost, dkey, fee, guess, heard, hearCost, info, logKey, num, origins, ours, print, tidy, wav16, zkey, sooner } from './rules.js';
import { Log, Meter, today } from './meter.js';
import PAGE from './log.html';
export { Log, Meter };

const SPARE = '@cf/google/gemma-4-26b-a4b-it', EAR = '@cf/openai/whisper-large-v3-turbo', AGAIN = 1200, SLOW = 30_000;      // AGAIN：忙的时候等一下再试一次。SLOW：换到最后那家最多等多久。测试时用同名变量调小。几家的 wait 加上 SLOW 不能超过网页肯等的一分钟
/** 两家说同一种话的。wait：一共等多久，还没开始回答就换一家 */
const SHOPS = {
  ds: { name: 'DeepSeek', key: dkey, base: env => env.DEEPSEEK_BASE || 'https://api.deepseek.com', wait: env => +env.FIRST || 14_000,
    // user：打乱的编号，DeepSeek 用它把访客分开：有人乱来时不会算到所有人头上。他在答题时只给了判断的工具：必须用它回话；看图找漏洞时不强制，没有就该说没有
    // 它还有个更严的内容检查（safety_check），和“不思考 + 自带的工具”不能一起用，会回 400；默认的那一道一直开着
    more: (q, env, user) => ({ model: env.DEEPSEEK_MODEL || 'deepseek-flash', stream_options: { include_usage: true }, user_id: user, ...(q.tools.length && !q.tools.some(t => t.function.name === 'gap') && { tool_choice: 'required' }) }) },
  zp: { name: '智谱', key: zkey, base: env => env.ZHIPU_BASE || 'https://open.bigmodel.cn/api/paas/v4', wait: env => +env.FIRST || (dkey(env) ? 8_000 : 13_000), more: (q, env) => ({ model: env.ZHIPU_MODEL || 'glm-4.6v-flash' }) },
};

/** 上限，可以在 Worker 的变量里改。person 是一共，month 是一个网络 30 天里一共几次，别的是每天。neurons：Cloudflare 每天免费 10000，留一点余量，这样付费账号也不会因此扣钱。yuan：每天最多在 DeepSeek 花多少 */
const caps = env => ({ person: num(env.PER_PERSON, 200), net: num(env.PER_NETWORK, 400), all: num(env.PER_DAY, 2000), yuan: num(env.YUAN_PER_DAY, 10) * 1e6, neurons: num(env.NEURONS, 9000), talk: num(env.TALK_SECONDS, 900), minute: num(env.PER_MINUTE, 12), month: num(env.PER_NETWORK_MONTH, 2000), fresh: 60, news: 2000 });
const nap = ms => new Promise(r => setTimeout(r, ms));

/** 不给用的几种原因，网页按 code 说话（src/ai/providers/llm.js 的 freeFault） */
const NO = { pass: [401, 'free_pass', '没有通行证'], you: [429, 'free_you', '免费的次数用完了'], fast: [429, 'free_fast', '太快了，等一分钟'], net: [429, 'free_net', '这个网络今天用得太多'], month: [429, 'free_month', '这个网络 30 天里的次数用完了'], all: [429, 'free_all', '今天的免费次数用完了'] };
const deny = no => new Bad(...NO[no]), RISK = /Content Exists Risk|"1301"/;      // 服务商说内容不能答：不再换一家去问

let broke = 0;      // DeepSeek 说 key 不对、余额不足或到了限额：五分钟内不再去问，直接用免费的
/** 问一家。null：忙、超时、连不上或被拒，换一家。owe()：没等到回答，但它可能已经收了钱 */
async function shop(k, q, env, user, owe = () => { }) {
  const S = SHOPS[k], key = S.key(env), body = JSON.stringify({ messages: q.messages, ...(q.tools.length && { tools: q.tools }), stream: true, max_tokens: LIMIT.out, thinking: { type: 'disabled' }, ...S.more(q, env, user) });
  const end = Date.now() + S.wait(env);
  for (let i = 0; i < 2; i++) {
    if (i) await nap(AGAIN); let hot = false; const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), Math.max(0, end - Date.now()));
    try {
      const r = await fetch(S.base(env).replace(/\/+$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body, redirect: 'manual', signal: ctl.signal });
      if (r.ok && r.headers.get('content-type')?.includes('event-stream')) { hot = true; const out = await begun(r.body, S.name); if (!out) owe(); return out; }
      const why = (await r.text()).slice(0, 200).replaceAll(key, '***'); console.log(S.name, r.status, why); if (r.status === 400 && RISK.test(why)) throw new Bad(422, 'free_risk', '这次的内容，模型不能回答'); if (k === 'ds' && r.status < 500 && ![400, 408, 413, 422, 429].includes(r.status)) broke = Date.now() + 3e5;
      if (r.status !== 429 && r.status < 500) return null;      // key 不对、内容被拒：再试也一样
    } catch (e) { if (e instanceof Bad) throw e; console.log(S.name, e.name); if (hot || e.name === 'AbortError') { owe(); return null; } } finally { clearTimeout(t); }      // hot：它已经收下了才断的，可能已经收了钱，不再问它第二遍
  }
  return null;
}
/** 等到真有字、有工具或收尾了，才算开始回答：先回 200 再卡住、在流里报错的，返回 null，换一家。排队时发来的空行、“: keep-alive”和开头那段空的都不算。之后照样边收边发 */
const GO = /^data:.*("content"\s*:\s*"[^"]|"tool_calls"\s*:\s*\[|"finish_reason"\s*:\s*"|"error"\s*:).*\r?\n/m;
async function begun(body, name) {
  const [a, b] = body.tee(), rd = a.getReader(), d = new TextDecoder(); let s = '', x; do { x = await rd.read(); s += d.decode(x.value, { stream: true }); } while (!x.done && !GO.test(s)); rd.cancel();
  if (/^data:/m.test(s) && !/"error"\s*:|"finish_reason"\s*:\s*"(aborted|network_error|insufficient_system_resource)"/.test(s)) return b; console.log(name, '流里出错'); b.cancel(); return null;
}
/** 边收边发，只留下回答本身。它一个字一个字地来，攒够 2 KB 才叫醒一次：免费计划每次只给 10 毫秒算力。收尾那一段等用量到了再发：网页一见到收尾就断开，早发就不知道花了多少。done(用量)：正常答完才叫，中途断开、答到一半出错的不叫，按占住的算 */
function clean(body, done) {
  const r0 = body.getReader({ mode: 'byob' }), rd = { read: () => r0.readAtLeast(2048, new Uint8Array(16384)), cancel: e => r0.cancel(e) }, D = new TextDecoder(), E = new TextEncoder(); let s = '', use = null, last = '';
  const eat = () => { let out = '', i; while ((i = s.indexOf('\n')) >= 0) { const l = s.slice(0, i).trim(); s = s.slice(i + 1); if (!/^data:\s*\{/.test(l)) continue; const e = JSON.parse(l.slice(5)), k = e.choices?.[0]; use = e.usage || use; if (e.error || /^(aborted|insufficient_system_resource|network_error)$/.test(k?.finish_reason)) throw new Error('答到一半断了'); if (!k) continue; const d = k.delta || {}, t = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { ...(d.content && { content: d.content }), ...(d.tool_calls && { tool_calls: d.tool_calls }) }, finish_reason: k.finish_reason || null }] })}\n\n`; if (k.finish_reason) last += t; else if (d.content || d.tool_calls) out += t; } return out; };
  return new ReadableStream({
    async pull(c) { try { for (;;) { const x = await rd.read(); s += D.decode(x.value, { stream: !x.done }) + (x.done ? '\n' : ''); const out = eat(); if (out) c.enqueue(E.encode(out)); if (x.done) { if (last) { done(use); c.enqueue(E.encode(last + 'data: [DONE]\n\n')); } return c.close(); } if (out) return; } } catch (e) { console.log(e.message); rd.cancel().catch(() => { }); throw e; } },
    cancel(e) { return rd.cancel(e); },
  });
}
/** Cloudflare 自带的模型。一次拿到整段回答，再包成同样的流。返回 [流, 真正花的 neurons] */
async function spare(q, env) {
  let t; const r = await Promise.race([env.AI.run(env.SPARE_MODEL || SPARE, { messages: q.messages, ...(q.tools.length && { tools: q.tools }), max_completion_tokens: LIMIT.out, chat_template_kwargs: { enable_thinking: false } }), new Promise((_, no) => { t = setTimeout(() => no(Object.assign(new Error('等太久'), { slow: true })), +env.SLOW || SLOW); })]).finally(() => clearTimeout(t));
  const k = r?.choices?.[0], m = k?.message || { content: r?.response, tool_calls: r?.tool_calls }, calls = (m.tool_calls || []).map((c, index) => { const f = c.function || c; return { index, id: c.id || 'c' + index, type: 'function', function: { name: f.name, arguments: typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments || {}) } }; });
  const u = r?.usage, spent = u?.prompt_tokens > 0 ? Math.ceil(u.prompt_tokens * .009091 + (u.completion_tokens || 0) * .027273) : Infinity;
  return [`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: m.content || '', ...(calls.length && { tool_calls: calls }) }, finish_reason: k?.finish_reason === 'length' ? 'length' : calls.length ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`, spent];
}
/** 说了多大的整段收，省不少 CPU（免费计划每次只有 10 毫秒）；没说的边收边数，超了就停 */
async function read(req, max) { const len = +req.headers.get('content-length'); if (len > max) throw new Bad(413, 'free_bad', '内容太长'); if (len) return req.text(); let n = 0, s = ''; const d = new TextDecoder(); for await (const c of req.body || []) { if ((n += c.length) > max) throw new Bad(413, 'free_bad', '内容太长'); s += d.decode(c, { stream: true }); } return s + d.decode(); }

/** Cloudflare 自带模型的额度全站合用，一个网络最多用掉四分之一，一大片最多一半 */
const share = (net, wide, C) => [['a:' + net, C.neurons / 4, 'net'], ...(wide === net ? [] : [['a:' + wide, C.neurons / 2, 'net']]), ['neurons', C.neurons, 'all']];
async function chat(req, env, meter, who, C, ctx) {
  let by = 'cf';
  const text = await read(req, LIMIT.bytes); let b; try { b = JSON.parse(text); } catch { throw new Bad(400, 'free_bad', '不是 JSON'); }
  const q = tidy(b); if (!await ours(b)) throw new Bad(400, 'free_old', '不是这个网页发来的，或者网页是旧的');
  const at = new Date(), est = dkey(env) && Date.now() > broke ? guess(q) : 0, go = await meter.begin(who.ip, who.id, C, est); if (go.no) throw deny(go.no); const { net, wide, day } = go;
  try {
    let out = null;
    if (go.paid) { let owe = false; try { out = await shop('ds', q, env, await print('ds' + who.id), () => { owe = true; }); } finally { if (!out) await meter.settle(go.paid, owe ? 0 : est, day, false); } if (out) by = 'ds'; if (out) out = clean(out, u => { const f = fee(u, new Date(), at); if (f !== null) ctx.waitUntil(meter.settle(go.paid, est - f, day)); }); }
    if (!out && zkey(env)) { out = await shop('zp', q, env); if (out) by = 'zp'; }
    if (!out) {
      const n = cost(q), A = share(net, wide, C), full = await meter.take(A, n); if (full) throw dkey(env) || zkey(env) ? new Bad(503, 'free_busy', '免费模型现在太忙') : deny(full);
      try { const [text, spent] = await spare(q, env); out = text; if (Number.isFinite(spent)) await meter.give(A.map(a => a[0]), n - spent, day); } catch (e) { if (!e?.slow) await meter.give(A.map(a => a[0]), n, day); console.log('Cloudflare', String(e?.message).slice(0, 200)); throw /\b(3036|4006)\b|daily free allocation/.test(e?.message) && !zkey(env) && !dkey(env) ? deny('all') : new Bad(503, 'free_busy', '免费模型现在太忙'); }
    }
    return new Response(out, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-wuya-left': String(go.left), 'x-wuya-by': by } });
  } catch (e) { await meter.undo(who.id, go); throw e; }      // 没答成的不算次数
}
/** 领通行证。网页第一次要用之前来一趟，之后每次打开来报到一次 */
async function pass(req, env, meter, who, C) {
  const text = await read(req, 1000); let b; try { b = JSON.parse(text); } catch { throw new Bad(400, 'free_bad', '不是 JSON'); }
  const r = await meter.pass(who.ip, passId(b?.id), b?.dev, C); if (r.no) throw deny(r.no); return Response.json(r);
}
const passId = v => (/^[0-9a-f]{32}$/.test(v) ? v : '');
/** 听写模型收不收 CAF 只有真的跑起来才知道。收过一次就只用它，之后出错就是真的出错；从没收过、换成 WAV 才行的，记住用 WAV */
let head = '';
async function listen(env, audio, o) {
  if (head !== 'wav') try { const r = await env.AI.run(EAR, { audio: caf(audio), ...o }); head = 'caf'; return r; } catch (e) { if (head || /\b(3007|3008|3036|3040|4006)\b|daily free allocation|capacity/i.test(e?.message)) throw e; console.log('听写', String(e?.message).slice(0, 200)); }
  const r = await env.AI.run(EAR, { audio, ...o }); head ||= 'wav'; return r;
}
/** 听写。收 base64 的 16k 单声道 WAV，回 {text} */
async function hear(req, env, meter, who, C) {
  if (!C.all) throw new Bad(429, 'free_voice', '今天的免费语音用完了');      // PER_DAY 填 0：整个停掉
  const day = today(), audio = await read(req, LIMIT.speech); if (!wav16(audio)) throw new Bad(400, 'free_bad', '录音格式不对'); const { no: bad, net, wide } = await meter.enter(who.ip, who.id, C); if (bad) throw deny(bad);
  const s = Math.max(1, Math.round(audio.length * .75 / 32000)), n = hearCost(s), L = [['t:' + who.id, C.talk, 'you'], ['tn:' + net, C.talk * 5, 'net']], A = share(net, wide, C), back = A.map(a => a[0]), no = await meter.take(L, s), full = no || await meter.take(A, n); if (full && !no) await meter.give(L.map(m => m[0]), s, day); if (full) throw new Bad(429, 'free_voice', '今天的免费语音用完了');
  // 等得久了再问一遍：多花一份，所以只在今天的量还没用到一半时才问
  const lang = new URL(req.url).searchParams.get('lang') || 'zh'; let spent = n;
  try { const r = await sooner(() => listen(env, audio, { task: 'transcribe', language: /^[a-z]{2}$/.test(lang) ? lang : 'zh', vad_filter: true, condition_on_previous_text: false, ...(lang === 'zh' && { initial_prompt: '以下是普通话，用简体字和标点。' }) }), async () => { if (await meter.take(A.map(([k, max, why]) => [k, max / 2, why]), n)) return false; spent += n; return true; }, +env.HEAR_AGAIN || 2500), more = Math.ceil(r?.transcription_info?.duration || 0) - s;
    if (more > 1) { await meter.give(back, n - hearCost(s + more), day); await meter.give(L.map(m => m[0]), -more, day); }      // 真正听了多久由它说了算，多的补记
    return Response.json({ text: heard(r?.text) }); }
  catch (e) { await meter.give(back, spent, day); if (!await meter.take([['ft:' + who.id, 20, 'x'], ['ft:' + net, 100, 'x']], 1)) await meter.give(L.map(m => m[0]), s, day); console.log('听写', String(e?.message).slice(0, 200)); throw new Bad(503, 'free_voice', '免费语音现在用不了'); }
}
/** 操作日志：网页一批批送来做过的动作。只留下单子上有的（rules.js 的 ACTS）。没设密码就没人看得到，那就不记 */
async function note(req, env, ip) {
  const text = await read(req, LIMIT.log); let b; try { b = JSON.parse(text); } catch { throw new Bad(400, 'log_bad', '不是 JSON'); } if (!named(b?.id)) throw new Bad(400, 'log_bad', '缺少编号');
  const log = env.LOG.get(env.LOG.idFromName('log')); if (b.off) { await log.forget(b.id); return new Response(null, { status: 204 }); }      // 他关掉了记录：以前的也删
  const all = num(env.LOG_PER_DAY, 4000); if (!logKey(env) || !all) return Response.json({ on: false });
  const now = Date.now(), ago = num(b.now, 0) - num(b.t0, 0), ev = acts(b.ev); if (!named(b.sid) || !Number.isInteger(b.k) || b.k < 0 || !(ago >= 0 && ago < 3 * 864e5)) throw new Bad(400, 'log_bad', '内容不对'); if (!ev.length) return Response.json({ on: true });
  if (await log.add(ip, { id: b.id, sid: b.sid, k: b.k, start: now - ago, now, info: info(b.info), ev }, { all, net: Math.ceil(all / 3), person: Math.ceil(all / 10) })) throw new Bad(429, 'log_full', '今天记满了');
  return Response.json({ on: true });
}
const same = async (a, b) => { const [x, y] = await Promise.all([a, b].map(async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))))); return x.reduce((d, v, i) => d | v ^ y[i], 0) === 0; };      // 比的是摘要，从快慢上猜不出对了几个字
/** 站主看日志。密码是他在 Cloudflare 后台自己设的 LOG_KEY */
async function look(req, env, ip) {
  const key = logKey(env); if (!key) throw new Bad(404, 'log_off', '还没有设密码');
  const text = await read(req, 2000); let q; try { q = JSON.parse(text); } catch { throw new Bad(400, 'log_bad', '不是 JSON'); }
  const said = decodeURIComponent((req.headers.get('authorization') || '').replace(/^Bearer ?/, '')); if (!said) throw new Bad(401, 'log_key', '要密码');      // 刚打开、还没填，不算试错
  const right = await same(said, key), r = await env.LOG.get(env.LOG.idFromName('log')).look(ip, right, { sid: String(q?.sid || ''), from: num(q?.from, 0), to: num(q?.to, 0), tz: Math.max(-864e5, Math.min(864e5, +q?.tz || 0)), days: !!q?.days });
  if (r.no) throw r.no === 'wait' ? new Bad(429, 'log_wait', '试错太多次') : new Bad(401, 'log_key', '密码不对'); const C = caps(env);
  return Response.json({ ...r, ...(!q?.sid && { bill: { ...await meterOf(env).bill(), cap: C.yuan, on: !!dkey(env) } }), now: Date.now(), cap: num(env.LOG_PER_DAY, 4000) });
}
const meterOf = env => env.METER.get(env.METER.idFromName('all'));
const named = v => typeof v === 'string' && /^[\w-]{8,64}$/.test(v);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), from = req.headers.get('origin'), ok = [url.origin, ...origins(env.ALLOW_ORIGIN)], cors = { vary: 'Origin', 'cache-control': 'no-store' };
    if (url.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) return req.method === 'GET' ? Response.redirect('https:' + url.href.slice(5), 301) : new Response(null, { status: 403 });      // 自己的域名上 http 也通：通行证、画面、看日志的密码都不能明着传
    if (/^\/(status)?$/.test(url.pathname) && req.method === 'GET') return Response.json({ 无涯免费中转: '在运行', DeepSeek: dkey(env) ? '已配置' : '没有配置 DEEPSEEK_KEY', 智谱: zkey(env) ? '已配置' : '没有配置', 操作日志: logKey(env) ? `在记，打开 ${url.origin}/log 看` : '没有设密码 LOG_KEY，不记', 允许的网页: ok.slice(1) }, { headers: cors });      // 部署完打开看一眼
    const fail = e => Response.json({ error: { code: e.code, message: e.message } }, { status: e.status, headers: { ...cors, 'x-should-retry': 'false', 'retry-after': String(e.status === 429 && e.code !== 'free_fast' ? Math.ceil((86400e3 - Date.now() % 86400e3) / 1000) : 60) } });
    const ip = req.headers.get('cf-connecting-ip') || '', safe = async f => { try { return await f(); } catch (e) { if (!(e instanceof Bad)) console.log('出错', String(e?.message).slice(0, 200)); return fail(e instanceof Bad ? e : new Bad(503, 'free_busy', '免费模型现在用不了')); } };
    if (url.pathname === '/log' && req.method === 'GET') { const n = crypto.randomUUID(); return new Response(PAGE.replaceAll('NONCE', n), { headers: { ...cors, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${n}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff' } }); }
    if (url.pathname === '/log/read' && req.method === 'POST') { const r = await (from === url.origin ? safe(() => look(req, env, ip)) : fail(new Bad(403, 'free_origin', '只能在日志页里看'))); r.headers.set('cache-control', 'no-store'); return r; }
    if (!from || !ok.includes(from)) return fail(new Bad(403, 'free_origin', '这个中转只给指定的网页用'));
    cors['access-control-allow-origin'] = from; cors['access-control-expose-headers'] = 'retry-after, x-should-retry, x-wuya-left';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, x-wuya-pass, x-wuya-id', 'access-control-max-age': '7200' } });
    if (req.method === 'POST' && url.pathname === '/v1/log') { const r = await safe(() => note(req, env, ip)); for (const k in cors) r.headers.set(k, cors[k]); return r; }      // 编号写在内容里，不用自定义的头：浏览器不必先问一遍，关掉页面的那一刻也送得出来
    const act = req.method === 'POST' && { '/v1/pass': pass, '/v1/chat/completions': chat, '/v1/transcribe': hear }[url.pathname]; if (!act) return fail(new Bad(404, 'free_bad', '没有这个接口'));
    if (req.headers.has('x-wuya-id')) return fail(new Bad(400, 'page_old', '网页更新了，把它关掉再打开'));      // 通行证之前的旧网页。2027 年 2 月以后，这一行和上面放行的 x-wuya-id 可以删
    if (+req.headers.get('content-length') > LIMIT.speech) return fail(new Bad(413, 'free_bad', '内容太长'));
    const r = await safe(() => act(req, env, meterOf(env), { ip, id: passId(req.headers.get('x-wuya-pass')) }, caps(env), ctx)); for (const k in cors) r.headers.set(k, cors[k]); return r;
  },
};

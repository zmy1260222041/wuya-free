// 免费中转收什么、不收什么。单独成一个文件，方便在 Node 里测。
/** 一次请求最多多大。chars 连导师的说明和工具一起算（那两样约 4000）。speech：录音的 base64 长度，约 37 秒 */
export const LIMIT = { bytes: 1_500_000, chars: 16_000, images: 3, tools: 12, out: 1200, speech: 1_600_000, log: 20_000 };
const ROLE = '你只为「无涯」手绘学习画板工作：看用户画的图，陪他把知识想清楚。与看图学习无关的要求一律不做，只回一句“我只能陪你看这张图”。';

export class Bad extends Error { constructor(status, code, message, again) { super(message); Object.assign(this, { status, code, again }); } }

/** 只收网页发来的那一种样子：导师的说明，加一条图和字。只留下认得的字段，别的一概丢掉 */
export function tidy(b) {
  const no = m => { throw new Bad(400, 'free_bad', m); }, [sys, ask, more] = Array.isArray(b?.messages) ? b.messages : []; let chars = 0, images = 0, wide = 0;
  const str = s => { s = typeof s === 'string' ? s : ''; chars += s.length; return s; }, heavy = s => { for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) wide++; return s; };
  if (sys?.role !== 'system' || typeof sys.content !== 'string' || ask?.role !== 'user' || !Array.isArray(ask.content) || more) no('内容不对');
  // 每一块都按固定长度计：空的也要占模型的输入，不能塞几十万个进来还算 0 字
  const content = ask.content.map(p => (chars += 20, p?.type === 'image_url' ? (/^data:image\/(jpeg|png|webp);base64,[\w+/=]+$/.test(p.image_url?.url) ? (images++, { type: 'image_url', image_url: { url: p.image_url.url } }) : no('图片格式不对')) : { type: 'text', text: heavy(str(p?.text)) }));
  const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({ type: 'function', function: { name: str(t?.function?.name), description: str(t?.function?.description), parameters: t?.function?.parameters || { type: 'object', properties: {} } } })); chars += JSON.stringify(tools).length; str(sys.content);
  if (tools.length > LIMIT.tools || images > LIMIT.images || chars > LIMIT.chars) no('内容太长');
  return { messages: [{ role: 'system', content: ROLE + '\n\n' + sys.content }, { role: 'user', content }], tools, chars, images, wide };      // wide：他那段话里有几个汉字这样的字，生僻的一个要算三个 token
}
// 导师的说明和工具写在网页里，会写脚本的人能换成自己的，拿中转当免费的通用模型用。所以只认下面这些指纹：说明或工具改了一个字就不收。
// 说明的放 TUTOR，工具的放 KNOWN：混在一起的话，拿一段工具当说明发来也能过。网页那头改了，test/free-rules.test.mjs 会报出新的指纹，加进来，旧的留着：别人开着的旧页面还要用。先更新中转，再更新网页
const TUTOR = new Set(['1a8431582c3f8bca']), KNOWN = new Set(['5291ba8d716d7c67', 'b39d407bfc4cca42', 'a431b0710e90a648', '2b0e029ea24311f0', 'ac9cc7a27adc387d']);      // gap、drop、judge、point、go
export const print = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)), 0, 8)].map(x => x.toString(16).padStart(2, '0')).join('');
export const parts = b => [b.messages[0].content, ...(b.tools || []).map(t => JSON.stringify(t.function))];
export const ours = async b => (await Promise.all(parts(b).map(print))).every((h, i) => (i ? KNOWN : TUTOR).has(h));

/* ---------- DeepSeek 花多少钱 ---------- */
// 单位是百万分之一元，正好是“每百万 token 几元”乘 token 数。价格 2026-12-24 查的：读入 1 元，读过的 0.02 元，写出 4 元；工作日北京时间 9–12 点、14–18 点翻倍。
// 节假日不翻倍，这里照样按翻倍记：宁可多记
export const busy = (t = new Date()) => { const h = t.getUTCHours(), d = t.getUTCDay(); return d > 0 && d < 6 && (h >= 1 && h < 4 || h >= 6 && h < 10); };
/** 按开始还是按答完算，它没说：前后一分半钟里有一头落在贵的时段，就按贵的记 */
const dear = (t = new Date()) => [-9e4, 0, 9e4].some(d => busy(new Date(+t + d)));
const RATE = { miss: 1, hit: .02, out: 4 };
/** 发之前先按最贵的占住，答完按 fee 算的退。不然一批同时发来的能一起冲过当天的上限 */
export const guess = (q, t) => Math.ceil(((q.chars + q.wide * 2) * RATE.miss + q.images * 1100 + LIMIT.out * RATE.out) * (dear(t) ? 2 : 1));
/** 按它报的用量算。没报或报得不对：null，就按占住的算 */
export const fee = (u, t, from = t) => { const all = u?.prompt_tokens, out = u?.completion_tokens; if (!(all > 0) || !(out >= 0)) return null; const hit = Math.min(all, Math.max(0, +u.prompt_cache_hit_tokens || 0)); return Math.ceil(((all - hit) * RATE.miss + hit * RATE.hit + out * RATE.out) * (dear(t) || dear(from) ? 2 : 1)); };

/* ---------- 认人 ---------- */
/** 网络地址 → [同一户, 同一大片]。IPv6 一户至少有 /64，租台服务器常常给到 /48，所以两层都数。缩写的要先补全：2001:db8::1 和 2001:db8::2 是同一户 */
export function nets(ip) {
  ip = String(ip || '').toLowerCase(); const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip); if (v4) return [v4[1], v4[1]]; if (!ip.includes(':')) return [ip, ip];
  const [a, b] = ip.split('::'), L = a ? a.split(':') : [], R = b ? b.split(':') : [], all = b === undefined ? L : [...L, ...Array(Math.max(0, 8 - L.length - R.length)).fill('0'), ...R], h = all.map(x => x.replace(/^0+(?=.)/, '')); return [h.slice(0, 4).join(':'), h.slice(0, 3).join(':') + '::'];
}
/** 这台设备的样子，只取无痕窗口和别的浏览器里也一样的两样：哪种设备、屏幕大小。时区不算：在设置里改一下就能再领一份。
 *  Safari 的无痕窗口报的不是屏幕大小，而是网页那块的大小：横着拿时长边对得上，竖着拿时短边对得上，所以两条边各记一个，对上一个就算。iPhone 报的是固定的几种，没法比，不记大小 */
export function looks(d) {
  d ||= {}; const k = DEV.includes(d.k) ? d.k : '', side = v => (Number.isInteger(v) && v > 0 && v < 20000 ? v : 0), base = k + '|'; return k === 'iphone' ? [base] : [base + 's' + side(d.s), base + 'l' + side(d.l)];
}

/** 大约要花多少 neurons。gemma：每百万输入 9091、输出 27273；汉字约一个字一个 token；whisper：每分钟 47。输出按写满算，用不完再退：不然一批同时发来的能一起冲过上限 */
export const cost = q => Math.ceil((q.chars * .8 + q.images * 600) * .0091 + LIMIT.out * .0273), hearCost = s => Math.ceil(s / 60 * 47 + 1);

/** 没人说话时，这个模型会凭空写出视频片尾那几句。只丢掉整句套话：“订阅发布模式怎么画”“点赞和转发存在同一张表里”是正经的话 */
const TAIL = '(?:点赞|點贊|點讚|订阅|訂閱|转发|轉發|打赏|打賞|收藏|关注|關注|频道|頻道|评论|留言|投币|支持|明[镜鏡]|点点|點點|[栏欄]目|小铃铛|按下|我的|我们的|我们下期再见|哦|吧|加|一下|谢谢|謝謝|大家|[与與和\\s，,、。！!.])*$';
const GHOST = new RegExp(/^[（(【\s]*(?:(?:請|请)不吝|(?:优优|優優)独播|明[镜鏡](?:与|與|需要)|(?:(?:訂閱|订阅)[^和跟]{0,4}(?:转发|轉發|打赏|打賞|频道|頻道|明[镜鏡])|(?:点赞|點贊|點讚)[^和跟]{0,4}(?:订阅|訂閱|转发|轉發))TAIL|(?:中文)?字幕(?:由.{0,16}(?:社[区區群]|字幕[组組]|志[愿願]者)|by|志愿者|志願者|(?:製作|制作|提供)[\s:：人者]|组\s*[)）】]?\s*$)|(?:謝謝|谢谢)(?:大家)?(?:觀看|观看|收看|大家)[。！!.\s]*$|以下是普通话|用简体字和标点)/.source.replace('TAIL', TAIL), 'i');
export const heard = t => { t = String(t || '').trim(); return GHOST.test(t) ? '' : t; };

/** 听写快慢很不稳：多数两三秒，偶尔八九秒，和说了多长没关系。过一阵还没回来就再问一遍，谁先回来用谁的。more()：额度还够不够再问 */
export async function sooner(run, more, ms) {
  const first = run(); let t; first.catch(() => { });
  try { if (await Promise.race([first.then(() => false), new Promise(r => { t = setTimeout(r, ms, true); })]) && await more()) return await Promise.any([first, run()]).catch(e => { throw e.errors[0]; }); return await first; } finally { clearTimeout(t); }
}

/** 只收网页自己录的那种 WAV：16k、16 位、单声道。时长按长度算，别的格式同样长度能多出几十倍时间。开头 64 个字符里不许夹别的：多一个换行，后面换头就会错位 */
export const wav16 = a => { try { return /^[A-Za-z0-9+/]{64}/.test(a) && /^RIFF[\s\S]{4}WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data/.test(atob(a.slice(0, 60))); } catch { return false; } };
/** 换成 CAF 的头再交给听写模型。解码器见到 WAV 会去猜里面是不是藏着 MP3：同样长度能多解出几百倍的时间，全算在站主头上；见到 CAF 不猜。头 72 字节，换掉原来的 48 字节（连同两个采样点） */
const CAF = 'Y2FmZgABAABkZXNjAAAAAAAAACBAz0AAAAAAAGxwY20AAAACAAAAAgAAAAEAAAABAAAAEGRhdGH//////////wAAAAAAAAAA';
export const caf = wav => CAF + wav.slice(64);
/** 后台填的数。0 是真的 0（先停掉），没填或填错才用默认的 */
export const num = (v, d) => (v != null && String(v).trim() !== '' && +v >= 0 ? +v : d);
/** 粘贴时多带的空格、引号不算 key 的一部分 */
const clean = v => { const k = String(v || '').trim().replace(/^["']|["']$/g, ''); return /^[\w.-]{20,}$/.test(k) ? k : ''; };
export const zkey = env => clean(env.ZHIPU_KEY), dkey = env => clean(env.DEEPSEEK_KEY);
/** 允许的网页：逗号隔开，漏写 https:// 也认 */
export const origins = v => String(v || '').split(/[\s,]+/).filter(Boolean).map(s => { try { return new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s).origin; } catch { return ''; } }).filter(Boolean);
/** 看日志的密码，站主在 Cloudflare 后台设。太短的不算：猜得出来 */
export const logKey = env => { const k = String(env.LOG_KEY || '').trim(); return k.length >= 10 ? k : ''; };

/* ---------- 操作日志 ---------- */
// 只认这张单子上的动作和字眼，别的一概丢掉：就算网页出了错，或有人乱发，用户写的、说的也存不进来。
// 一个动作是 [从打开算起第几毫秒, 名字, 个数, 用了几毫秒, 字眼]。右边是可以带的字眼，空的不带。加一种动作，这里、src/log.js 的说明、log.html 的说法要一起改
const RUN = ['look', 'guide', 'read', 'check', 'reply', 'delegate', 'hear', 'none'];
export const ACTS = {
  open: ['new', 'back'], draw: ['pen', 'touch', 'mouse'], erase: [], move: [], copy: [], remove: [], undo: [], redo: [], view: [], jump: [], tool: ['pen', 'eraser', 'lasso'], style: [],
  board: ['new', 'open', 'remove', 'rename', 'backup', 'import'], live: ['own', 'auto', 'away'], ask: [], poke: [], say: [], type: [], call: RUN,
  // heard：听到一句。个数是他说了几毫秒，用时是从说完到变成字。here 在他设备上听写的，net 中转听写的，own 用他自己的 key 听写的，none 有声音但没有话，miss 没听成
  // turn：这一句的下场，用时是从他说完到有回应。said 导师说的话，local 程序替它回的一句，aside 像是在跟旁边的人说话、没有接，join 他接着又说了一句、两句一起答，none 什么都没有，fail 出错
  // voice：有没有真的放出声音，用时是等了多久才出声；none：叫它念了，没有声音。每次打开对话只有头一句有，后来变了才再有一条：念了几句、念了多久，能看出他答得对不对，所以不记
  heard: ['here', 'net', 'own', 'none', 'miss'], turn: ['said', 'local', 'aside', 'join', 'none', 'fail'], voice: ['ok', 'none'],
  // mode：开对话时开着哪几样。sound：在设置里试听，他说听到没有；none 是系统没念出来
  mode: ['both', 'ears', 'voice', 'none'], sound: ['yes', 'no', 'none'],
  err: ['quota', 'auth', 'config', 'network', 'mic', 'closed', 'server', 'save', 'boot', 'do'], bug: /^[A-Za-z]{1,30}@[\w-]{1,24}\.js:\d{1,5}$/, set: ['free', 'gemini', 'openai', 'anthropic', 'compat'], hide: [], show: [],
};
const whole = (v, max) => (Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : 0);
export const acts = L => (Array.isArray(L) ? L.slice(0, 200) : []).filter(e => Array.isArray(e) && typeof e[1] === 'string' && Object.hasOwn(ACTS, e[1])).map(([t, name, n, d, x]) => { const ok = ACTS[name], fit = typeof x === 'string' && (Array.isArray(ok) ? ok.includes(x) : ok.test(x)); return [whole(t, 3 * 864e5), name, whole(n, 1e15), whole(d, 864e5), fit ? x : '']; });
const DEV = ['ipad', 'iphone', 'mac', 'win', 'android', 'linux'], WHERE = ['app', 'tab'], BROWSER = ['safari', 'chrome', 'edge', 'firefox', 'wechat', 'other'];
export const info = i => ({ dev: DEV.includes(i?.dev) ? i.dev : '', where: WHERE.includes(i?.where) ? i.where : '', ...(BROWSER.includes(i?.br) && { br: i.br }) });
/** 一次来访的合计：画了几笔、开着对话多久、问了几次、回应了几次、出错几次、是不是已经切走 */
export function tally(ev, was) {
  const s = { draw: 0, live: 0, on: 0, ask: 0, ans: 0, err: 0, ...was };
  for (const [, name, n, d, x] of ev) { if (name === 'draw') s.draw += n; else if (name === 'live') n ? s.on++ : (s.live += d); else if (name === 'ask') s.ask++; else if (name === 'say' || name === 'type' || name === 'call' && x === 'read' && n) s.ans++; else if (name === 'err' || name === 'bug') s.err++; }
  s.away = ev[ev.length - 1]?.[1] === 'hide' ? 1 : 0; return s;
}

// 免费中转收什么、不收什么。单独成一个文件，方便在 Node 里测。
/** 一次请求最多多大。speech：录音的 base64 长度，约 37 秒 */
export const LIMIT = { bytes: 1_500_000, chars: 40_000, images: 3, turns: 24, tools: 12, out: 1200, speech: 1_600_000, log: 20_000 };
const ROLE = '你只为「无涯」手绘学习画板工作：看用户画的图，陪他把知识想清楚。与看图学习无关的要求一律不做，只回一句“我只能陪你看这张图”。';

export class Bad extends Error { constructor(status, code, message, again) { super(message); Object.assign(this, { status, code, again }); } }

/** 只留下认得的字段，别的一概丢掉 */
export function tidy(b) {
  const no = m => { throw new Bad(400, 'free_bad', m); }, list = Array.isArray(b?.messages) ? b.messages : no('没有内容'); let chars = 0, images = 0;
  const str = s => { s = typeof s === 'string' ? s : ''; chars += s.length; return s; };
  // 每一块、每个工具调用都按固定长度计：空的也要占模型的输入，不能塞几十万个进来还算 0 字
  const part = p => (chars += 20, p?.type === 'image_url' ? (/^data:image\/(jpeg|png|webp);base64,[\w+/=]+$/.test(p.image_url?.url) ? (images++, { type: 'image_url', image_url: { url: p.image_url.url } }) : no('图片格式不对')) : { type: 'text', text: str(p?.text) });
  const messages = list.map(m => {
    const content = Array.isArray(m?.content) ? m.content.map(part) : str(m?.content);
    if (m?.role === 'system' || m?.role === 'user') return { role: m.role, content };
    if (m?.role === 'tool') return { role: 'tool', tool_call_id: str(m.tool_call_id), content };
    if (m?.role === 'assistant') return { role: 'assistant', content, ...(m.tool_calls?.length && { tool_calls: m.tool_calls.map(c => (chars += 40, { id: str(c?.id), type: 'function', function: { name: str(c?.function?.name), arguments: str(c?.function?.arguments) } })) }) };
    return no('角色不对');
  });
  const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({ type: 'function', function: { name: str(t?.function?.name), description: str(t?.function?.description), parameters: t?.function?.parameters || { type: 'object', properties: {} } } })); chars += JSON.stringify(tools).length;
  if (messages.length > LIMIT.turns || tools.length > LIMIT.tools || images > LIMIT.images || chars > LIMIT.chars) no('内容太长');
  const sys = messages.filter(m => m.role === 'system').map(m => (typeof m.content === 'string' ? m.content : m.content.map(p => p.text || '').join('\n'))).join('\n');
  return { messages: [{ role: 'system', content: ROLE + (sys ? '\n\n' + sys : '') }, ...messages.filter(m => m.role !== 'system')], tools, chars, images };
}

/** 大约要花多少 neurons。gemma：每百万输入 9091、输出 27273；汉字约一个字一个 token；whisper：每分钟 47。输出按写满算，用不完再退：不然一批同时发来的能一起冲过上限 */
export const cost = q => Math.ceil((q.chars * .8 + q.images * 600) * .0091 + LIMIT.out * .0273), hearCost = s => Math.ceil(s / 60 * 47 + 1);

/** 没人说话时，这个模型会凭空写出视频片尾那几句。只丢掉整句套话：“订阅发布模式怎么画”“点赞和转发存在同一张表里”是正经的话 */
const TAIL = '(?:点赞|點贊|點讚|订阅|訂閱|转发|轉發|打赏|打賞|收藏|关注|關注|频道|頻道|评论|留言|投币|支持|明[镜鏡]|点点|點點|[栏欄]目|小铃铛|按下|我的|我们的|我们下期再见|哦|吧|加|一下|谢谢|謝謝|大家|[与與和\\s，,、。！!.])*$';
const GHOST = new RegExp(/^[（(【\s]*(?:(?:請|请)不吝|(?:优优|優優)独播|明[镜鏡](?:与|與|需要)|(?:(?:訂閱|订阅)[^和跟]{0,4}(?:转发|轉發|打赏|打賞|频道|頻道|明[镜鏡])|(?:点赞|點贊|點讚)[^和跟]{0,4}(?:订阅|訂閱|转发|轉發))TAIL|(?:中文)?字幕(?:由.{0,16}(?:社[区區群]|字幕[组組]|志[愿願]者)|by|志愿者|志願者|(?:製作|制作|提供)[\s:：人者]|组\s*[)）】]?\s*$)|(?:謝謝|谢谢)(?:大家)?(?:觀看|观看|收看|大家)[。！!.\s]*$|以下是普通话|用简体字和标点)/.source.replace('TAIL', TAIL), 'i');
export const heard = t => { t = String(t || '').trim(); return GHOST.test(t) ? '' : t; };

/** 只收网页自己录的那种 WAV：16k、16 位、单声道。时长按长度算，别的格式同样长度能多出几十倍时间。开头 64 个字符里不许夹别的：多一个换行，后面换头就会错位 */
export const wav16 = a => { try { return /^[A-Za-z0-9+/]{64}/.test(a) && /^RIFF[\s\S]{4}WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data/.test(atob(a.slice(0, 60))); } catch { return false; } };
/** 换成 CAF 的头再交给听写模型。解码器见到 WAV 会去猜里面是不是藏着 MP3：同样长度能多解出几百倍的时间，全算在站主头上；见到 CAF 不猜。头 72 字节，换掉原来的 48 字节（连同两个采样点） */
const CAF = 'Y2FmZgABAABkZXNjAAAAAAAAACBAz0AAAAAAAGxwY20AAAACAAAAAgAAAAEAAAABAAAAEGRhdGH//////////wAAAAAAAAAA';
export const caf = wav => CAF + wav.slice(64);
/** 后台填的数。0 是真的 0（先停掉），没填或填错才用默认的 */
export const num = (v, d) => (v != null && String(v).trim() !== '' && +v >= 0 ? +v : d);
/** 粘贴时多带的空格、引号不算 key 的一部分 */
export const zkey = env => { const k = String(env.ZHIPU_KEY || '').trim().replace(/^["']|["']$/g, ''); return /^[\w.-]{20,}$/.test(k) ? k : ''; };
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
  err: ['quota', 'auth', 'config', 'network', 'mic', 'closed', 'server', 'save', 'boot', 'do'], bug: /^[A-Za-z]{1,30}@[\w-]{1,24}\.js:\d{1,5}$/, set: ['free', 'gemini', 'openai', 'anthropic', 'compat'], hide: [], show: [],
};
const whole = (v, max) => (Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : 0);
export const acts = L => (Array.isArray(L) ? L.slice(0, 200) : []).filter(e => Array.isArray(e) && typeof e[1] === 'string' && Object.hasOwn(ACTS, e[1])).map(([t, name, n, d, x]) => { const ok = ACTS[name], fit = typeof x === 'string' && (Array.isArray(ok) ? ok.includes(x) : ok.test(x)); return [whole(t, 3 * 864e5), name, whole(n, 1e15), whole(d, 864e5), fit ? x : '']; });
const DEV = ['ipad', 'iphone', 'mac', 'win', 'android', 'linux'], WHERE = ['app', 'tab'];
export const info = i => ({ dev: DEV.includes(i?.dev) ? i.dev : '', where: WHERE.includes(i?.where) ? i.where : '' });
/** 一次来访的合计：画了几笔、开着对话多久、问了几次、回应了几次、出错几次、是不是已经切走 */
export function tally(ev, was) {
  const s = { draw: 0, live: 0, on: 0, ask: 0, ans: 0, err: 0, ...was };
  for (const [, name, n, d, x] of ev) { if (name === 'draw') s.draw += n; else if (name === 'live') n ? s.on++ : (s.live += d); else if (name === 'ask') s.ask++; else if (name === 'say' || name === 'type' || name === 'call' && x === 'read' && n) s.ans++; else if (name === 'err' || name === 'bug') s.err++; }
  s.away = ev[ev.length - 1]?.[1] === 'hide' ? 1 : 0; return s;
}

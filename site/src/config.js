// 本机设置。API key 只存在这台设备的浏览器里，只发往对应服务商（或你自己填的中转）。
import { FREE_URL } from './free.js';
const K = 'wuya.cfg';
const PENS = [{ color: 'ink', size: 3.6 }, { color: 'blue', size: 2.4 }, { color: 'ochre', size: 11 }];
const DEF = { tool: 'pen', slot: 0, color: 'ink', size: 3.6, wheel: null, eraser: 36, eraseWhole: false, finger: 'auto', lefty: false, theme: 'auto', pen: false, board: '',
  brain: 'gemini', models: {}, keys: {}, bases: {}, voiceMode: 'gemini-live', relay: '', hear: true, voiceOn: true, liveSeen: false, pace: 'normal', lang: 'zh-CN' };
export function loadCfg() {
  let s = {}; try { s = JSON.parse(localStorage.getItem(K)) || {}; } catch { /* 存储不可用：用默认值 */ }
  const c = { ...DEF, ...s, pens: PENS.map((p, i) => ({ ...p, ...s.pens?.[i] })), models: { ...s.models }, keys: { ...s.keys }, bases: { ...s.bases } }, old = c.keys.compat;
  delete c.keys.compat; if (old) putKey(c, 'compat', old);     // 旧版所有平台共用一个格子：归到当时选的地址名下
  if (settle(c)) c.liveSeen = false; return c;      // 换了收件人：第一次打开时重新说一遍内容发给谁
}
export function saveCfg(c) { try { localStorage.setItem(K, JSON.stringify(c)); return true; } catch { return false; } }

/* ---------- 免费试用 ---------- */
/** 一个 key 都没填过：用免费的。填过 key 的人不动他的选择。没有免费中转时照旧。返回是不是换了 */
export function settle(c) {
  const was = c.brain; if (!FREE_URL) { if (was === 'free') c.brain = ['gemini', 'openai', 'anthropic', 'compat'].find(k => keyOf(c, k)) || 'gemini'; } else if (was !== 'free' && !Object.values(c.keys).some(Boolean)) c.brain = 'free';
  if (c.brain === 'free' && c.voiceMode !== 'stream') { c.freeVoice = c.voiceMode; c.voiceMode = 'stream'; }      // 免费的只有“听写 → 分析 → 朗读”。freeVoice：原来选的那种，换回自己的 key 时还给他
  return was !== c.brain;
}
/** 免费额度几点恢复：世界时零点，换成当地时间说 */
export function freeBack(now = new Date()) { const t = new Date(Math.floor(now / 864e5 + 1) * 864e5), day = t.toDateString() === now.toDateString() ? '今天' : '明天'; return `${day} ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}`; }
/** 这台设备的随机编号，只用来认出操作日志里的同一位访客。和姓名、账号、画板都没有关系，和免费次数也没有关系（那个见 pass.js） */
export function freeId() { const N = 'wuya.id'; let v = ''; try { v = localStorage.getItem(N) || ''; } catch { /* 存储不可用 */ } if (!v) { v = freeId.v ||= [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, '0')).join(''); try { localStorage.setItem(N, v); } catch { /* 这次开着时先用着 */ } } return v; }

/* ---------- key 归谁 ---------- */
// “OpenAI 兼容”背后是许多家公司，key 按接口地址分开存：换了平台，这家的 key 绝不会发给那家。
// 还没选地址时存在 'compat|' 名下，没有收件人，makeBrain 会拒绝发送。
const address = s => { s = String(s || '').trim(); try { const u = new URL(s); s = u.origin + u.pathname; } catch { /* 不是完整网址：原样当名字用 */ } return s.replace(/\/+$/, ''); };
const slot = (cfg, kind) => (kind === 'compat' ? 'compat|' + address(cfg.bases.compat) : kind);
export const keyOf = (cfg, kind) => cfg.keys[slot(cfg, kind)] || '';
export function putKey(cfg, kind, key) { if (key) cfg.keys[slot(cfg, kind)] = key; else delete cfg.keys[slot(cfg, kind)]; }

/** 自带的中转（server.mjs、worker/relay.js），地址里有 /relay/服务商：原样转给官方，用的还是官方的 key；只转发普通请求，不接 WebSocket */
const OURS = /\/relay\/([^/]+)/, HOST = { anthropic: 'api.anthropic.com', openai: 'api.openai.com', gemini: 'generativelanguage.googleapis.com' };
/** 接口地址是别人的：那里的 key 由他们自己发，和官方的不通用。官方的地区子域名（如 eu.api.openai.com）还是官方 */
const foreign = (kind, base) => { const s = address(base); if (!s || OURS.exec(s)?.[1] === kind) return false; try { return !('.' + new URL(s).hostname).endsWith('.' + HOST[kind]); } catch { return true; } };

/** 各家独有的开头：Anthropic、OpenRouter、OpenAI 的项目 / 服务账号 / 管理 key、谷歌云的 API key。光是 sk- 开头的到处都有（OpenAI 旧版、DeepSeek、通义），看不出是谁的 */
const OWNER = [[/^sk-ant-/, 'anthropic'], [/^sk-or-/, 'openrouter'], [/^sk-(proj|svcacct|admin)-/, 'openai'], [/^AIza/, 'gemini']];
/** 这个 key 肯定不是这一家的 → true：别存也别试，否则就是把它送给另一家公司。拿不准一律 false。base 是用户填的接口地址 */
export function wrongKey(kind, key, base) {
  if (!key) return false; if (kind === 'free') return true; const who = OWNER.find(([re]) => re.test(key))?.[1];
  // 只认这几个平台。别的地址什么 key 都可能对：谷歌、Anthropic 自己也有兼容接口，中转的 key 由它自己发
  if (kind === 'compat') return !!who && (/aliyuncs\.com|volces\.com|api\.deepseek\.com|\/relay\/(dashscope|ark|deepseek)/.test(base) || /openrouter/.test(base) && who !== 'openrouter');
  if (foreign(kind, base)) return false;
  if (kind === 'anthropic') return who !== 'anthropic';        // Anthropic 的 key 都以 sk-ant- 开头
  if (kind === 'gemini') return /^sk-/.test(key);              // 谷歌的 key 没有 sk- 开头的；但不要求 AIza，它不止一种格式
  return !!who && who !== 'openai';                            // OpenAI 的旧 key 看不出特征，只挡别家独有的开头
}

/** 语音方式。vendor: 用哪家的 key；null 表示沿用“脑” */
export const VOICES = {
  'gemini-live': { label: 'Gemini 实时语音（可随时打断）', vendor: 'gemini', model: 'gemini-live-1' },
  'gemini-duplex': { label: 'Gemini 全双工（边听边说）', vendor: 'gemini', model: 'gemini-live-duplex-1', note: '官方说明主要针对英语优化，中文效果请自己试。它不念导师的问题和提示，这些只在屏幕上显示。' },
  'openai-rt': { label: 'OpenAI 实时语音（可随时打断）', vendor: 'openai', model: 'gpt-realtime-2.1' },
  'openai-duplex': { label: 'OpenAI 全双工（边听边说）', vendor: 'openai', model: 'gpt-live-1.2', relay: true, note: '这个接口不允许网页直连，需要填写中转地址（用 server.mjs 或 worker/relay.js 部署）。看图和判断由分析模型完成。' },
  stream: { label: '流式：听写 → 分析模型 → 朗读', vendor: null },
};
/** 换了接口地址，收 key 的还是不是同一家。不是的话，原来的 key 不能接着用 */
export const sameParty = (kind, a, b) => (foreign(kind, a) || foreign(kind, b) ? address(a) === address(b) : true);
/** 选的语音方式和填的地址对不上时，返回给用户看的原因；没问题返回 ''。有没有 key 另看 keyOf */
export function voiceBlocked(cfg, mode = cfg.voiceMode) {
  const V = VOICES[mode], base = cfg.bases.openai;
  if (V?.relay && !cfg.relay) return '这种语音方式需要先填中转地址';
  if (V?.relay && foreign('openai', base)) return '现在的 OpenAI key 是配合你填的接口地址用的，不能拿去连 OpenAI。要用全双工，请清空接口地址，换成 OpenAI 官方的 key';
  if (mode === 'openai-rt' && OURS.test(address(base))) return '你填的中转接不了 OpenAI 实时语音，它只转发普通请求。请把语音方式改成“流式”，或者清空 OpenAI 的接口地址直连';
  return '';
}
/** 他关掉了操作日志没有。'drop'：关了，中转上以前的还没删成；'1'：关了，也删了；''：在记。单独存：设置那一份是整个写回去的，别的标签页会把它盖掉 */
export function noLog(v) { const N = 'wuya.nolog'; if (v !== undefined) { noLog.v = v; try { v ? localStorage.setItem(N, v) : localStorage.removeItem(N); } catch { /* 存储不可用：只在这一页有效 */ } return v; } try { return localStorage.getItem(N) || ''; } catch { return noLog.v || ''; } }

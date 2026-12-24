// 平台适配层（自部署的网页 / 主屏幕应用）。
// 画布、感知、导师逻辑都不直接碰运行环境；换平台只需要再写一个同样形状的对象：
//   name, where, canAuto, usesKeys, free, ready(), openStore(), saveFile(name, blob), makeBrain(), makeLive(hooks), makeEars(brain), makeMouth(), unlock()
import { Store } from '../store.js';
import { VOICES, keyOf, settle, voiceBlocked } from '../config.js';
import { FREE_URL } from '../free.js';
import { ProviderError } from '../ai/errors.js';
import { KINDS as ALL, makeBrain } from '../ai/providers/llm.js';
import * as Audio from '../ai/audio.js';

const { free, ...OWN } = ALL, KINDS = FREE_URL ? ALL : OWN;
const ios = () => /iPad|iPhone/.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1, app = () => navigator.standalone === true || matchMedia('(display-mode:standalone)').matches;
/** 存一个文件。主屏幕 App 里点下载链接常常没反应，或者打开了回不来：iPad 上走“分享”，里面有“存储到文件” */
async function saveFile(name, blob) {
  const f = ios() && new File([blob], name, { type: 'application/json' }); if (f && navigator.canShare?.({ files: [f] })) try { await navigator.share({ files: [f] }); return true; } catch (e) { if (e?.name === 'AbortError') return true; if (app()) return false; }      // AbortError：他自己取消了
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30000); return true;
}
export function webPlatform({ cfg, needKey }) {
  const need = hint => { needKey(); throw new ProviderError('config', '', hint); }, keyFor = kind => keyOf(cfg, kind) || need(`先填 ${KINDS[kind].label} 的 API key`);
  const lost = () => cfg.brain === 'compat' && !cfg.bases.compat;      // 选了兼容接口却没选平台：key 不知道该发给谁
  return {
    name: 'web', where: !ios() ? '' : app() ? 'app' : 'tab',       // app：从主屏幕打开的；tab：在 iPad 浏览器的标签页里
    // 免费的额度是大家分着用的：不做后台分析，和 claude.ai 页面一样省着看
    get free() { return cfg.brain === 'free'; }, get canAuto() { return !this.free; }, usesKeys: true, ready: () => cfg.brain === 'free' || !!keyOf(cfg, cfg.brain) && !lost(), settle: () => settle(cfg), KINDS, makeBrainFor: makeBrain, unlock: Audio.unlockAudio,
    async openStore() { return Store.open(); },
    saveFile,
    async makeBrain() { const kind = cfg.brain; if (kind === 'free') return makeBrain({ kind, base: FREE_URL }); if (lost()) needKey(); else keyFor(kind); return makeBrain({ kind, key: keyOf(cfg, kind), base: cfg.bases[kind] || '', model: cfg.models[kind] || '' }); },   // 缺地址时由 makeBrain 说清楚
    async makeLive(hooks) {
      const V = VOICES[cfg.voiceMode]; if (!V.vendor) return null;
      const key = keyFor(V.vendor), no = voiceBlocked(cfg); if (no) need(no);
      const base = V.relay ? cfg.relay.replace(/\/+$/, '') + '/relay/openai' : cfg.bases[V.vendor] || '';      // key 是配合这个地址填的，只能发到这里。和 key 一起取：等用户允许麦克风时设置可能会变
      const X = cfg.voiceMode.startsWith('gemini') ? (await import('../ai/providers/gemini-live.js')).GeminiLive : cfg.voiceMode === 'openai-rt' ? (await import('../ai/providers/openai-realtime.js')).OpenAIRealtime : (await import('../ai/providers/openai-live.js')).OpenAILive;
      const mic = await Audio.openMic({ rate: X.caps?.sampleRate || 16000 });
      return { mic, live: new X({ key, model: V.model, base, lang: cfg.lang }, hooks) };
    },
    async makeEars(brain) {
      if (brain.transcribe) { const mic = await Audio.openMic({ rate: 16000 }), e = new Audio.VadEars({ mic, transcribe: (w, l, s) => brain.transcribe(w, l, s) }), stop = e.stop.bind(e); e.stop = () => { stop(); mic.close(); }; return e; }
      if (this.where === 'app') throw new ProviderError('mic', 'no dictation in home screen app', NO_DICTATION);
      return browserEars();
    },
    async makeMouth() { return synth(cfg.lang); },
  };
}
/** 主屏幕 App 里系统听写不可靠：旧系统上没有结果，iPadOS 27 上常常只听得到第一句 */
export const NO_DICTATION = '主屏幕 App 里系统听写不可靠，先关掉了。想用说的，到设置里换成 Gemini 或 OpenAI 的语音';
export function browserEars() { if (!Audio.BrowserEars.supported) throw new ProviderError('mic', '', '这个浏览器不支持语音听写。请用 Safari 打开，或者直接打字'); return new Audio.BrowserEars(); }
export function synth(lang) { return Audio.SynthMouth.supported ? Object.assign(new Audio.SynthMouth(), { lang }) : null; }

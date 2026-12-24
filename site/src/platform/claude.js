// 平台适配层（作为 claude.ai 页面运行）：存储、模型、朗读、下载都走页面能力，不需要 key
import { Store } from '../store.js';
import { ProviderError } from '../ai/errors.js';
import { claudePageBrain } from '../ai/providers/claude-page.js';
import { hush, unlockAudio } from '../ai/audio.js';
import { browserEars, synth } from './web.js';

const use = n => window.claude.use(n).catch(() => null);

export function claudePlatform({ cfg }) {
  return {
    // 用的是他自己的额度，平台要求模型调用跟着用户的操作走：不做后台分析（canAuto）。只在三种时候看图：打开对话、开口或打字、有一问开着时他写完停下来（次数有上限，见 session.js 的 THRIFT）
    name: 'claude', where: '', canAuto: false, usesKeys: false, ready: () => true, unlock: unlockAudio,
    async openStore() { const { CloudStore } = await import('../store-cloud.js'); const s = await CloudStore.open(window.claude).catch(() => null); if (s) return s; return Object.assign(await Store.open(), { durable: false }); },
    async saveFile(filename, data) { const d = await use('downloads'); if (!d) return false; await d.save({ filename, data }); return true; },
    async makeBrain() { const b = await claudePageBrain(); if (!b) throw new ProviderError('config', '', '这个视图里不能使用 Claude，请在浏览器里登录 claude.ai 打开'); return b; },
    async makeLive() { return null; },
    async makeEars() { return browserEars(); },
    async makeMouth() { return (await pageMouth()) || synth(cfg.lang); },
  };
}
/** 平台朗读：同 SynthMouth 接口 */
async function pageMouth() {
  const t = await use('tts'); if (!t) return null; const subs = new Set(); let on = false;
  t.onState(({ state }) => { const s = state === 'speaking'; if (s !== on) { on = s; hush(s); for (const f of subs) f(s ? 'speaking' : 'idle'); } });
  return { get speaking() { return on; }, onState: f => { subs.add(f); return () => subs.delete(f); }, speak(s) { t.add(s).catch(() => { }); }, stop() { t.stop().catch(() => { }); } };
}

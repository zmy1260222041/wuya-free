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
    async makeMouth() { return (await pageMouth(() => synth(cfg.lang))) || synth(cfg.lang); },
  };
}
/** 平台朗读：同 SynthMouth 接口 */
async function pageMouth(spare) {
  const t = await use('tts'); if (!t) return null; const subs = new Set(); let on = false, wait = false, alt = null, n = 0, left = [];
  const tell = x => { for (const f of subs) f(x); };
  // left：平台没念的。等平台把收下的念完再轮到它们，不然两个声音叠在一起
  const more = () => { if (on || wait || !left.length) return; if (!alt && (alt = spare())) { alt.onSaid = M.said; alt.onState(tell); } for (const s of left.splice(0)) alt ? alt.speak(s) : M.said?.({ ok: false, wait: 0, ms: 0 }); };
  t.onState(({ state }) => { const s = state === 'speaking'; wait = state === 'starting'; if (s === on) return more(); on = s; hush(s); if (!s) more(); if (s || !alt?.speaking) tell(s ? 'speaking' : 'idle'); });
  const M = {
    get speaking() { return on || !!alt?.speaking; }, onState: f => { subs.add(f); return () => subs.delete(f); }, stop() { n++; left = []; alt?.stop(); t.stop().catch(() => { }); }, set onSaid(f) { this.said = f; if (alt) alt.onSaid = f; },
    // 没给权限、念得太勤、正忙：平台不出声，也只在这里说一声。换成系统自带的声音念；被我们叫停的不补
    speak(s) { if (left.length || alt?.speaking) { left.push(s); return more(); } const k = n; t.add(s).catch(e => { if (k !== n || /cancel|abort/i.test(e?.code || e?.name || '')) return; left.push(s); setTimeout(() => { if (k === n) more(); }, 300); }); },      // 等 0.3 秒：平台“开始念”的消息可能比拒绝晚到
  };
  return M;
}

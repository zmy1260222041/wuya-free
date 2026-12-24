// 应用作为 claude.ai 页面运行时，直接用查看者自己的 Claude，不需要 key。
// 平台没有 system 角色，工具往返又慢，所以用“一行一条指令”的协议：流式读到一行就立刻落笔。
import { ProviderError } from '../errors.js';

const PROTO = tools => `【调用工具的格式】
每个工具调用单独占一行，以 @ 开头，后面是一个 JSON：@{"name":"工具名","args":{…}}。JSON 不能换行，字符串里的换行写成 \\n。其余的行就是正文。先写工具行，再写正文。
可用的工具：
${tools.map(t => `- ${t.name}：${t.description} 参数 JSON Schema：${JSON.stringify(t.parameters)}`).join('\n')}`;

const HINT = {
  not_granted: ['auth', '你没有允许这个页面使用 Claude，刷新页面后可以重新允许'], sampling_disabled: ['auth', '这个账号暂时不能在页面里使用 Claude'], session_expired: ['auth', '登录已过期，请重新登录 claude.ai'],
  rate_limited: ['quota', '用得太频繁或额度到了，过一会儿再试'], images_unavailable: ['config', '这个视图不能给 Claude 发图片，请在浏览器里打开'], refused: ['server', 'Claude 没有回答这个请求'], empty_completion: ['server', 'Claude 没有给出内容'], cancelled: ['aborted', '已停止'],
};
const blob = im => { const b = atob(im.b64), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Blob([u], { type: im.mime }); };

/** 把流式全文拆成正文增量和工具调用 */
export function lineProtocol({ onText, onCall }) {
  let buf = '', n = 0, open = false; const calls = []; let text = '';
  const say = t => { if (!t) return; text += t; onText?.(t); };
  const line = (l, nl) => {
    const t = l.trim();
    if (t.startsWith('@{')) { try { const j = JSON.parse(t.slice(1)); if (j?.name) { const c = { id: 'p' + ++n, name: String(j.name), args: j.args || {} }; calls.push(c); onCall?.(c); } } catch { /* 坏行直接丢弃 */ } }
    else if (t || text) say(l + nl);
  };
  return {
    push(d) {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (open) { say(l + '\n'); open = false; } else line(l, '\n'); }
      // 不是指令的行不必等换行，边来边出
      if (buf && (open || !'@{'.startsWith(buf.trimStart().slice(0, 2)) && buf.trimStart()[0] !== '@')) { if (buf.trim() || text) { say(buf); open = true; buf = ''; } }
    },
    end() { if (buf) { open ? say(buf) : line(buf, ''); buf = ''; } return { text: text.trim(), calls }; },
  };
}

export async function claudePageBrain() {
  const sample = await window.claude?.use?.('sample').catch(() => null); if (!sample) return null;
  const lim = await sample.limits().catch(() => null);
  return {
    kind: 'claude', model: 'Claude', images: lim?.images?.maxCount || 0,
    async complete({ system, messages, tools = [], signal, onText, onCall }) {
      const imgs = [], turns = [{ role: 'user', content: system + (tools.length ? '\n\n' + PROTO(tools) : '') }];
      for (const m of messages) {
        if (m.role === 'user') turns.push({ role: 'user', content: m.parts.map(p => (p.text ?? (p.image ? (imgs.push(p.image), `（见第 ${imgs.length} 张图）`) : ''))).join('\n') });
        else if (m.role === 'assistant' && m.text) turns.push({ role: 'assistant', content: m.text });
      }
      const P = lineProtocol({ onText, onCall });
      try {
        await sample(turns, { signal, cache: false, modelTier: 'default', onText: ({ delta }) => P.push(delta), ...(imgs.length && this.images ? { images: imgs.slice(0, this.images).map(blob) } : {}) });
        return { ...P.end(), raw: null };
      } catch (e) { const [code, hint] = HINT[e?.code] || ['server', 'Claude 暂时没有回应，稍后再试']; throw new ProviderError(code, e?.message || e?.code, hint); }
    },
  };
}

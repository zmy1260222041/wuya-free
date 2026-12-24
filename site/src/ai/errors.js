/** code: auth | network | quota | config | closed | server | mic | aborted。hint 是给用户看的中文说明 */
export class ProviderError extends Error {
  constructor(code, message, hint) { super(message || hint || code); this.name = 'ProviderError'; this.code = code; this.hint = hint || message || code; }
}
/** HTTP 状态 → ProviderError */
export function httpError(status, body = '') {
  let msg = String(body).slice(0, 400);
  try { const j = JSON.parse(body), e = Array.isArray(j) ? j[0]?.error : j.error || j; msg = e?.message || msg; } catch { /* 不是 JSON */ }
  if (status === 401 || status === 403) return new ProviderError('auth', msg, 'API key 无效或没有权限');
  if (status === 429 || status === 529) return new ProviderError('quota', msg, '额度用完或请求太频繁，稍后再试');
  if (status === 400 || status === 404) return new ProviderError('config', msg, `请求被拒绝：${msg || status}`);
  return new ProviderError('server', msg, `服务端错误 ${status}`);
}
/** fetch 抛出的异常 → ProviderError（CORS 与断网在浏览器里无法区分） */
export function netError(e) {
  if (e instanceof ProviderError) return e;
  if (e?.name === 'AbortError') return new ProviderError('aborted', 'aborted', '已停止');
  return new ProviderError('network', e?.message, '连不上服务：检查网络，或这个服务不允许网页直连，需要填写中转地址');
}

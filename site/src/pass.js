// 免费试用的通行证：中转（worker/free）发的一串随机编号，一共能用几次记在它名下。网页自己编不出来，也改不了次数。
// 存在这台设备上。丢了就再领：无痕窗口、清掉数据、换浏览器都会丢，中转按“哪种设备、多大的屏幕、哪个网络”认出是同一台，接着原来的次数算。
import { device } from './log.js';
const K = 'wuya.pass', LEFT = 'wuya.left'; let mine = '', now = null;
/** 还剩几次。没领过是 null */
export const quota = { left: null, of: 200 };
export const note = v => { if (v == null || v === '' || !(+v >= 0)) return; quota.left = +v; try { localStorage.setItem(LEFT, `${quota.left}/${quota.of}`); } catch { /* 存储不可用 */ } };
/** 设置里显示用：上次知道的还剩几次，别的窗口用掉的也算在内 */
export const recall = () => { try { const [left, of] = (localStorage.getItem(LEFT) || 'x').split('/').map(Number); if (left >= 0 && of >= 0) Object.assign(quota, { left, of }); } catch { /* 存储不可用 */ } return quota; };
/** 屏幕的两条边。拿横拿竖不影响：短边总是短边 */
const looks = () => ({ k: device(), s: Math.min(screen.width, screen.height), l: Math.max(screen.width, screen.height) });
/** 拿通行证。每次打开网页去报到一次，之后直接用。ask(内容) → 中转的回答；fresh：手上这张中转不认得了 */
export function pass(ask, fresh) {
  if (fresh) now = null;
  return now ||= (async () => {
    let id = mine; try { id ||= localStorage.getItem(K) || ''; } catch { /* 存储不可用 */ }
    const r = await ask({ id, dev: looks() }); mine = r.id; quota.of = r.of; note(r.left); try { localStorage.setItem(K, r.id); } catch { /* 这次开着时先用着 */ } return r;
  })().catch(e => { now = null; throw e; });
}

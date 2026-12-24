/** 网页和中转在同一个网址上（worker/pack.mjs 装的）。别人贴的网址少了 https 时，先换过去：画面不能明着传，麦克风也只在 https 下给 */
const L = globalThis.location; if (L?.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)$/.test(L.hostname)) L.replace('https:' + L.href.slice(5));
export const FREE_URL = L?.origin || '';

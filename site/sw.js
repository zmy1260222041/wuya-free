// 离线外壳。页面和模块网络优先、断网用缓存；谷歌字体缓存优先；模型请求一概不碰。
// 平时改代码不用动这里；要清掉旧缓存（例如删了很多文件）就把版本号加一。
const SHELL = 'wuya-shell-v1', FONTS = 'wuya-fonts-v1';
const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
const SCOPE = self.registration.scope;
const SLOW_MS = 3000;
const REF = /["'`(]((?:\.{0,2}\/)?[\w./-]+\.(?:m?js|css|svg|png|woff2|webmanifest))["'`)]/g;

const mine = url => url.startsWith(SCOPE) && !/\/(relay|v1|log|status|privacy(\.html)?)(\/|$)/.test(new URL(url).pathname);

self.addEventListener('install', e => e.waitUntil(precache().then(takeOver)));
self.addEventListener('activate', e => e.waitUntil(activate()));
self.addEventListener('fetch', e => {
  const { request: req } = e;
  if (req.method !== 'GET') return;
  if (FONT_HOSTS.has(new URL(req.url).hostname)) e.respondWith(cacheFirst(e));
  else if (mine(req.url)) e.respondWith(networkFirst(e));
});

/** 没有构建就没有文件清单：从首页出发，顺着相对引用把模块、worklet、图标抓全 */
async function precache() {
  const cache = await caches.open(SHELL), seen = new Set();
  const grab = async url => {
    if (seen.has(url) || !mine(url)) return;
    seen.add(url);
    const r = await fetch(url, { cache: 'no-cache' });
    const type = r.headers.get('content-type') || '';
    // 有的静态托管对不存在的路径也回 200 首页，跟着它抓会没完没了
    if (r.status !== 200 || (type.includes('html') && url !== SCOPE)) throw new Error(`${r.status} ${url}`);
    const text = /html|javascript|css|manifest/.test(type) ? await r.clone().text() : '';
    // 跳转得来的响应不能直接答复页面导航，重新包一层
    await cache.put(url, r.redirected ? new Response(r.body, { headers: r.headers }) : r);
    await Promise.allSettled([...text.matchAll(REF)].map(m => grab(new URL(m[1], url).href)));
  };
  await grab(SCOPE);
}

/**
 * 有页面正开着就不插队，等它关掉后浏览器自然换新；都在后台时才立刻接管。从不刷新页面。
 * 不在“刷新页面”时交接：Chromium 里实测会偶发卡死正在加载的模块。代码本身是网络优先，晚换不影响更新。
 */
async function takeOver() {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (!pages.some(p => p.visibilityState === 'visible')) await self.skipWaiting();
}

async function activate() {
  // 只清自己的：github.io 之类的域名下可能还住着别的应用
  const old = (await caches.keys()).filter(k => k.startsWith('wuya-') && k !== SHELL && k !== FONTS);
  await Promise.all(old.map(k => caches.delete(k)));
  await self.clients.claim();
}

const stale = new Set(); // 首页取自缓存的那些页面：它要的模块也全从缓存拿，新旧不混
async function networkFirst(e) {
  const { request: req } = e, nav = req.mode === 'navigate';
  const key = nav ? req.url.split(/[?#]/)[0] : req.url;
  const cache = await caches.open(SHELL);
  const hit = await cache.match(key) || (nav && await cache.match(SCOPE));
  if (hit && !nav && stale.has(e.clientId)) return hit;
  const net = nav ? fetch(req) : fetch(req, { cache: 'no-cache' });
  const keep = r => { if (r.status === 200) e.waitUntil(cache.put(key, r.clone()).catch(() => {})); return r; };
  if (!hit) return net.then(keep);
  // 首页 3 秒没回来就用缓存；首页已经是新的，它的模块就多等一会儿
  const r = await Promise.race([net, new Promise(done => setTimeout(done, nav ? SLOW_MS : SLOW_MS * 5))]).catch(() => null);
  if (r && r.status < 500) return keep(r); // 5xx 多半是隧道断了
  net.catch(() => {}); if (nav) stale.add(e.resultingClientId); return hit;
}

async function cacheFirst(e) {
  const { url } = e.request, cache = await caches.open(FONTS);
  const hit = await cache.match(url);
  if (hit) return hit;
  // 用 cors 取：<link> 默认的不透明响应看不到成败，还会虚占大量配额
  const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (r.status === 200) e.waitUntil(cache.put(url, r.clone()));
  return r;
}

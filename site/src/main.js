import { Board, uid } from './board.js';
import { ddAdd } from './dd.js';
import { Camera, flight, screenBox } from './camera.js';
import { INKS, Renderer, paint } from './render.js';
import { Input } from './input.js';
import { Tools } from './tools.js';
import { Store, exportJSON, importJSON, unpack } from './store.js';
import { FONT, relayout } from './text.js';
import { Line } from './line.js';
import { Ruler } from './ruler.js';
import { freeId, loadCfg, noLog, saveCfg, VOICES } from './config.js';
import { FREE_URL } from './free.js';
import { Log, browser, device } from './log.js';
import { DEMO, OLD, demoObjects, untouched } from './demo.js';
import { Perceiver } from './ai/perceive.js';
import { Layer } from './ai/layer.js';
import { Assistant, OFFER } from './ai/session.js';
import { landing } from './ai/actions.js';
import { WAIT } from './ai/watch.js';
import { hold, sentencer } from './ai/audio.js';
import { openSettings, whom } from './settings.js';
import { Wheel } from './wheel.js';

const $ = id => document.getElementById(id), root = document.documentElement; root.style.setProperty('--palette', Object.keys(INKS).filter(k => k !== 'cue').flatMap((k, i, A) => { const c = `light-dark(${INKS[k].join()})`; return [`${c} ${i * 360 / A.length}deg`, `${c} ${(i + 1) * 360 / A.length}deg`]; }).join());
const inPage = typeof window.claude?.use === 'function';      // 作为 claude.ai 页面运行
const cfg = loadCfg(); const saveC = () => saveCfg(cfg);
const plat = (inPage ? (await import('./platform/claude.js')).claudePlatform : (await import('./platform/web.js')).webPlatform)({ cfg, needKey: () => settings() });     // 与运行环境有关的都在这里面
let drawn = 'pen';      // 手上这一笔是笔、手指还是鼠标画的
const log = new Log({ url: inPage ? '' : FREE_URL, id: freeId, info: () => ({ dev: device(), where: plat.where || 'tab', br: browser() }), off: () => !!noLog() }); if (noLog()) log.stop();      // 操作日志：只记做了什么，不碰内容
const board = new Board(), cam = new Camera({ w: innerWidth, h: innerHeight });
const rnd = new Renderer({ view: $('view'), fx: $('fx'), live: $('live') }, board, cam);
const tools = new Tools(board, cam, rnd, cfg), perc = new Perceiver(board, cam), layer = new Layer(board, cam, rnd);
let store, meta = null, ready = false;

/* ---------- 提示 ---------- */
let toastT = 0, sticky = null, line = null;
/** ms 为 0 的提示要用户自己处理，别的提示说完后它会回来，不会被顶掉。开着对话框时提示要放进去，不然被盖住 */
function toast(text, act, fn, ms = 6000) {
  const t = $('toast'), b = t.lastElementChild, me = { text, act, fn, ms }; if (!ms) sticky = me;
  const hide = () => { t.hidden = true; line?.seat(); clearTimeout(toastT); if (sticky && sticky !== me) toast(sticky.text, sticky.act, sticky.fn, 0); };
  t.firstElementChild.textContent = text; b.textContent = act || '知道了'; b.onclick = () => { if (sticky === me) sticky = null; hide(); fn?.(); };
  const d = document.querySelector('dialog[open]'); if (t.parentNode !== (d || document.body)) (d || document.body).append(t);
  t.toggleAttribute('data-sticky', !ms); t.hidden = false; line?.seat(); clearTimeout(toastT); if (ms) toastT = setTimeout(hide, ms);
}
/** 示例图的提示只说示例图：换到别的画板就收起来 */
const untip = () => { if (sticky?.text !== DEMO.tip) return; sticky = null; const t = $('toast'); if (t.firstElementChild.textContent === DEMO.tip) { t.hidden = true; line?.seat(); } };

/* ---------- 相机 ---------- */
let flying = 0, restT = 0, dest = null, destId = 0; const trail = [];
/** 画面要停在哪：正在飞就是终点，不然就是眼前 */
const bound = () => (dest && destId === flying ? dest : cam);
function moved() { ai.looked(); log.add('view', Math.round(cam.z * 100)); clearTimeout(restT); restT = setTimeout(() => rnd.touch(), 230); flying++; rnd.lastMove = performance.now(); rnd.touch(); placeBars(); saveMeta(1200); }
function fly(to, remember = true) {
  if (remember) { trail.push(cam.clone()); if (trail.length > 20) trail.shift(); }
  input.stopInertia(); const id = destId = ++flying, f = flight(cam.clone(), to), t0 = performance.now(), ms = layer.still ? 1 : f.ms; dest = to;
  const step = () => { if (id !== flying) return; const t = Math.min(1, (performance.now() - t0) / ms), e = t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2; cam.set(f.at(t >= 1 ? 1 : e)); rnd.lastMove = performance.now(); rnd.touch(); placeBars(); if (t < 1) requestAnimationFrame(step); else { dest = null; restT = setTimeout(() => rnd.touch(), 230); saveMeta(600); } };
  requestAnimationFrame(step);
}
/** 飞到节点或视图：以它的自然书写比例显示 */
function flyTo(t) {
  if (t.w) return fly(Camera.fit(t, t.w / t.z, t.h / t.z, cam.w, cam.h, 0.86, t.z * 1.2));
  fly(landing(t, cam));
}
/** 把范围 b 放进没被工具环挡住的区域 */
function fitCam(b, hw, hh, pad, zmax) { const [l, r] = wheel.inset, c = Camera.fit(b, hw * 2, hh * 2, cam.w - l - r, cam.h, pad, zmax); c.w = cam.w; [c.x, c.xl] = ddAdd(c.x, c.xl, (r - l) / 2 / c.z); return c; }
const fitBoard = (b, pad, k) => fitCam(b, b.hw, b.hh, pad, k / Math.max(...board.objs.map(o => o.s)));
function fitAll() { const b = perc.bounds(); fly(b ? fitBoard(b, 0.86, 1.6) : new Camera({ w: cam.w, h: cam.h })); }
function deeper(x, y) { const f = perc.frameAt(x, y); if (f) flyTo(f); return !!f; }

/* ---------- 输入 ---------- */
const input = new Input($('stage'), {
  tool: { down: (p, e) => { if (!ready) return; closePops(); $('empty').hidden = true; flying++; dodge(p); drawn = p.type; tools.down(p, e); }, move: (a, b) => { dodge(a[a.length - 1] || a); tools.move(a, b); }, up: p => { used = false; tools.up(p); if (!used) lastPen = performance.now(); settle(); }, cancel: () => { tools.cancel(); settle(); }, hover: p => tools.hover(p) },
  cam, moved, undo: () => undo(), redo: () => redo(),
  fingerDraws: () => cfg.finger === 'draw' || (cfg.finger === 'auto' && !cfg.pen),
  sawPen: () => { if (!cfg.pen) { cfg.pen = true; saveC(); if (cfg.finger === 'auto') line.tip('用 Pencil 画，手指只移动和缩放画布', { ms: 6000 }); } },
  doubleTap: (x, y) => { log.add('jump'); if (!deeper(x, y)) { const c = trail.pop(); c ? fly(new Camera({ ...c, w: cam.w, h: cam.h }), false) : fitAll(); } },
  tap: (x, y) => { closePops(); if (!tapAt(x, y, 'touch') && tools.selHit(x, y) === 'move') tools.onPoke(); },
});
function undo() { if (tools.cur) return; if (board.undo()) log.add('undo', 1); tools.cancel(); }
function redo() { if (tools.cur) return; if (board.redo()) log.add('redo', 1); }

/* ---------- 工具条 ---------- */
const wheel = new Wheel($('wheel'), { cfg, pick: t => { if (t !== cfg.tool) log.add('tool', 0, t); tools.set('tool', t); saveC(); }, undo: () => undo(), redo: () => redo(), changed: moved => { if (!moved && cfg.tool === 'pen') log.add('style', 1); saveC(); line?.mind(); }, opened: () => closePops('fan') });
function syncDock() { root.classList.toggle('lefty', cfg.lefty); $('bUndo').disabled = !board.undoS.length; $('bRedo').disabled = !board.redoS.length; $('empty').hidden = !ready || !!board.objs.length; wheel.sync(); }
function closePops(but) { $('zoomMenu').hidden = true; if (but !== 'fan') wheel.close(); }
function pickTool(t) { if (cfg.tool !== t) wheel.choose(t, cfg.slot); saveC(); syncDock(); }

/* ---------- 选区条 ---------- */
const uiBox = i => $(i).hidden ? null : (i === 'wheel' ? $(i).firstElementChild : $(i)).getBoundingClientRect(), rect = r => r && [r.left, r.top, r.right, r.bottom], uiBoxes = (...ids) => ids.map(i => (i === 'line' ? line.box() : rect(uiBox(i)))).filter(Boolean);
/** 挑一个不挡东西的位置：优先贴着 box（圈中的那一块）的下、上、右、左，都不行就在附近逐格找。压到刚写的字最糟 */
function putBar(el, box, gap) {
  const w = el.offsetWidth, h = el.offsetHeight, cx = (box[0] + box[2]) / 2 - w / 2, cy = (box[1] + box[3]) / 2 - h / 2, low = box[3] + gap, UI = uiBoxes('top', 'wheel', 'ruler', 'ai', 'toast', 'line');
  const ink = board.objs.slice(-400).map((o, i, A) => [...screenBox(o, cam), i > A.length - 12 ? 60 : 12]).filter(b => b[2] > 0 && b[0] < cam.w && b[3] > 0 && b[1] < cam.h && b[2] - b[0] < cam.w), hit = (l, t, b, m) => l < b[2] + m && l + w > b[0] - m && t < b[3] + m && t + h > b[1] - m;
  const spots = [[cx, low], [cx, box[1] - gap - h], [box[2] + gap, cy], [box[0] - gap - w, cy]]; for (let y = -20; y <= 20; y++) for (const x of [0, -.6, .6, -1.2, 1.2]) spots.push([cx + x * w, low + y * 24]);
  let best = null; for (const [i, [l, t]] of spots.entries()) {
    const L = Math.max(12, Math.min(cam.w - w - 12, l)), T = Math.max(12, Math.min(cam.h - h - 12, t)); let c = Math.min(i, 5) + (Math.abs(L - cx) + Math.abs(T - low)) / 60 - (el._at === i ? 9 : 0); if (best && c >= best[0]) continue; if (hit(L, T, box, 0)) c += 120;
    for (const r of UI) if (hit(L, T, r, 4)) c += 50; for (const b of ink) if (hit(L, T, b, 4)) c += b[4]; if (!best || c < best[0]) best = [c, L, T, i];
  }
  el._at = best[3]; el.style.left = best[1] + 'px'; el.style.top = best[2] + 'px';
}
function placeBars() {
  const g = tools.selGeo(), s = $('selbar'); s.hidden = !g || !!tools.cur;
  if (g && !s.hidden) { const X = g.corners.map(c => c[0]), Y = g.corners.map(c => c[1]); putBar(s, [Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)], 14); }
}
tools.onSelect = (s, busy) => { $('selbar').hidden = !s || busy; if (s && !busy) { placeBars(); if (on && !ai.tutor.open) hint('sel', '在圈里点一下，我就看这一块', 2); } };
const dup = () => { log.add('copy', 1); tools.duplicate(); }, cut = () => { log.add('remove', 1); tools.remove(); }; $('sDup').onclick = dup; $('sDel').onclick = cut;
/** 圈住一块，在圈里点一下：指给它看，问的就是这里 */
tools.onPoke = () => { if (!on || ai.st === 'thinking') return; log.add('poke'); plat.unlock(); ai.askAbout(new Set(tools.selObjs().map(o => o.id))); };

/* ---------- 那一行字 ---------- */
const fresh = new Set(); let lastPen = -1e9, dodgeT = 0, used = false;      // fresh：这次打开后新写的笔画
line = new Line($('line'), {
  say: async t => { if (!on) { line.tip('对话关着。先点角上的按钮打开，再按回车发送', { ms: 8000 }); return false; } log.add('type'); uttered = { t: t.trim(), at: performance.now() }; plat.unlock(); return (await ai.ask(t)) || (on ? false : null); }, idle: () => rest(), tap: () => pointAgain(), pen: e => input.down(e),
  avoid: () => { const w = rect(uiBox('wheel')), t = $('toast'); return { wheel: w, hard: [w, ...uiBoxes('orb', ...(bound() === cam ? ['lost'] : []))].filter(Boolean), top: $('top').getBoundingClientRect().bottom, toast: t.hidden || t.parentNode !== document.body ? 0 : t.offsetHeight + 8 }; },
  nodes: () => { const g = on && ai.tutor.open, c = bound(); return g ? ai.act.where(g).map(n => { const x = c.sx(n.x, n.xl), y = c.sy(n.y, n.yl), w = n.hw * c.z, h = n.hh * c.z; return [x - w, y - h, x + w, y + h]; }) : []; },
  ink: () => board.objs.slice(-300).map((o, i, A) => [screenBox(o, bound()), fresh.has(o.id) && i > A.length - 40]),
});
/** 笔落在字旁边，字就淡下去；停笔一会儿再回来，压着他刚写的字就换个地方 */
function dodge(p) { if (p && line.near(p.x, p.y)) { clearTimeout(dodgeT); line.dodge(true); } }
function settle() { if (line.empty) return line.dodge(false); clearTimeout(dodgeT); dodgeT = setTimeout(() => (tools.cur ? settle() : line.rest()), 1400); }
let shifted = false;      // 收笔的这一下是不是在移动选中的内容
tools.onStroke = o => { if (o) { fresh.add(o.id); log.add('draw', 1, drawn); } else if (!shifted) log.add('erase', 1); shifted = false; };
/** 再圈一次问的是哪里；听不到他说话时，顺带告诉他这里能打字 */
function pointAgain() { line.dodge(false); const g = ai.tutor.open; if (g) { ai.act.bring(g); ai.act.point(g); } line.tip(mouse ? '按回车就能打字' : '也可以打在这里', { ms: 6000, type: true }); }
/** 点一下：图上的记号 → 接着想那一问、再看一遍讲解；那一行字 → 再圈一次；“打在这里” → 打字。用笔点的多半是在写点、写顿号，永远算墨迹，只有点准了记号、又隔了一会儿才算 */
function tapAt(x, y, type) {
  const pen = type === 'pen'; if (!on || performance.now() - lastPen < (type === 'touch' && !input.h.fingerDraws() ? 0 : 1200)) return false; const m = layer.at(x, y, pen ? 10 : 22), g = m && ai.tutor.get(m.gap);
  if (g) { plat.unlock(); g.state === 'parked' ? ai.act.resume(g) : ai.act.recall(g); return true; } if (pen || !line.near(x, y, 8)) return false;
  const at = e => !e.hidden && y > e.getBoundingClientRect().top - 6; if (at(line.form) || line.tipType && at(line.tipEl)) line.open(); else pointAgain(); return true;
}
tools.onTap = (...a) => (used = tapAt(...a));      // 点中了字或记号的那一下没有留下墨迹，不算刚写过

/* ---------- 缩放尺 ---------- */
let depthRev = -1, depths = [];
const ruler = new Ruler($('rulerC'), { cam, zoom: k => { input.stopInertia(); cam.zoomAt(cam.w / 2, cam.h / 2, k); moved(); }, tap: () => { const h = $('zoomMenu').hidden; closePops(); $('zoomMenu').hidden = !h; }, depths: () => depths });
for (const b of document.querySelectorAll('[data-z]')) b.onclick = () => { log.add('jump'); closePops(); ({ fit: fitAll, one: () => { const c = cam.clone(); c.z = 1; fly(c); }, deep: () => { if (!deeper(cam.w / 2, cam.h / 2) && !deepAny()) toast('这里没有更深的内容了'); } })[b.dataset.z](); };
function deepAny() { const L = perc.analyse().frames.filter(f => cam.z / f.z < 0.62 && Math.abs(cam.sx(f.x, f.xl) - cam.w / 2) < cam.w / 2 && Math.abs(cam.sy(f.y, f.yl) - cam.h / 2) < cam.h / 2).sort((a, b) => a.z - b.z); if (L[0]) flyTo(L[0]); return !!L[0]; }
rnd.onFrame = () => {
  if (depthRev !== board.rev && !tools.cur) { depthRev = board.rev; clearTimeout(rnd.dt); rnd.dt = setTimeout(() => { if (tools.cur) { depthRev = -1; return; } depths = [...new Set(perc.analyse().frames.map(f => f.z))]; ruler.draw(rnd.dark, rnd.dpr); }, 350); }
  ruler.draw(rnd.dark, rnd.dpr);
  const r = [0, 0, cam.w, cam.h], away = !$('lost').hidden; $('lost').hidden = !board.objs.length || flying && performance.now() - rnd.lastMove < 200 || board.objs.some(o => { const b = screenBox(o, cam); return b[2] >= r[0] && b[0] <= r[2] && b[3] >= r[1] && b[1] <= r[3]; });
  if (!away && !$('lost').hidden) $('lost').style.top = !line.empty && line.slot === 'high' ? '60%' : '';      // 字在上面：按钮挪到下半屏，字不动。字一挪，回来时就盖住它问的地方了
};
$('lost').onclick = () => { log.add('jump'); fitAll(); };
rnd.onFx = ctx => { const a = layer.draw(ctx); tools.draw(ctx); return a; };

/* ---------- AI ---------- */
const TIPS = cfg.tips ||= {};
/** 小字说明只在头几次出现 */
function hint(k, text, times, o) { if ((TIPS[k] || 0) >= times || !line.tip(text, o)) return; TIPS[k] = (TIPS[k] || 0) + 1; saveC(); }
const STATUS = { off: '', watching: '在看', connecting: '连接中', listening: '在听', thinking: '在想', speaking: '在说' };
let on = false, hearing = false, lastErr = null, mouse = false, tapped = false;        // on：对话开着；hearing：麦克风在用；mouse：最近用的是鼠标
let posed = null, uttered = { t: '', at: -1e9 };      // posed：屏幕上正摆着哪一问。uttered：他刚说完、打完的那句，同一句只数一次，不进日志
let slowT = 0, howT = 0, introAt = -1e9, errAt = -1e9, tuning = false, wasFree = false;      // tuning：麦克风或语音正在接通；wasFree：打开设置那一刻用的是不是免费模型
const pace = () => (plat.free ? 'normal' : cfg.pace);      // 免费的没有这个选项，也不沿用他以前给自己 key 选的
const WRITE = () => (plat.canAuto || ai.tutor.open ? '。写在图上就行，我看得见' : '。先打字，或者圈住一块在圈里点一下');
addEventListener('pointerdown', e => { mouse = e.pointerType === 'mouse'; tapped = true; }, true); addEventListener('keydown', () => { tapped = false; }, true);
/** 用手点过的按钮不留着焦点：对话开着时，接着按回车是要打字，不是把刚才那个按钮再按一次。关掉对话框时浏览器会把焦点还给打开它的按钮，也一样。用键盘走到的，焦点照旧 */
const letGo = () => { const b = document.activeElement; if (tapped && b?.tagName === 'BUTTON' && !b.closest('dialog')) b.blur(); };
addEventListener('click', letGo); for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => setTimeout(letGo));
const ai = new Assistant({
  board, cam, layer, perc, fly: flyTo, saved: () => saveMeta(500), penDown: () => !!tools.cur, typing: () => line.typing && document.activeElement === line.input, away: () => !!document.querySelector('dialog[open]') || wheel.open, picked: () => [...(tools.sel?.ids || [])], beside: ids => ids.some(i => { const o = board.map.get(i), r = o && screenBox(o, cam); return r && line.near((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, 80); }), sentencer, auto: false, lang: cfg.lang,
  makeBrain: async () => log.watch(await plat.makeBrain(), () => (ai.job?.far ? 'look' : ai.job?.type)), makeLive: k => plat.makeLive(k), makeEars: b => plat.makeEars(b), makeMouth: () => plat.makeMouth(),
  heard: (x, ms = 0, ago = 0) => { if (!/none|miss/.test(x)) uttered.at = -1e9; log.add('heard', Math.round(ms), x === 'net' && cfg.brain !== 'free' ? 'own' : x, Math.round(ago)); }, turned: (x, ms) => log.add('turn', 0, x, Math.round(ms)), voiced: r => { const x = r.ok ? 'ok' : 'none'; if (x !== sounded) log.add('voice', 0, sounded = x, Math.round(r.wait), Math.max(0, Date.now() - log.t0 - Math.round(r.ms + r.wait))); },      // 每句话听到没有、答了没有、出声没有：只有几个字眼和用时。出声没有，每次打开只记头一句，变了才再记：不记念了多久、念了几句，也不记是几点念完的，不然能推出他答得对不对
}, {
  state(s) { syncAI(); wake(on); if (on && hearing && !ai.ears) queueMicrotask(deaf); clearTimeout(slowT); if (s === 'thinking') slowT = setTimeout(() => { if (on && ai.st === 'thinking' && ai.job?.type !== 'read') line.say('还在想，你可以接着画', true, false); }, 7000); },
  caption(who, text, done, again) { if (!on) return; if (who === 'user' && done && text && !again && (text !== uttered.t || performance.now() - uttered.at > 8000)) { uttered = { t: text, at: performance.now() }; log.add('say'); } who === 'user' ? line.user(text, done) : line.say(text, done); },
  error(e) {
    log.add('err', 0, e.code); lastErr = e; errAt = performance.now(); if (e.code !== 'mic' && performance.now() - introAt < 9000) { cfg.liveSeen = false; saveC(); }      // 第一次就没接上：内容会发给谁，下次还要说
    const cfgBad = e.code === 'auth' || e.code === 'config'; if (on && hearing && !ai.ears) deaf(); else if (on && cfgBad) setLive(false);
    if (plat.free && e.code === 'quota') { setLive(false); return toast(e.hint, '去设置', settings, 12000); }      // 免费的用完了：今天不会再有回答，整个关掉，也不再收音
    if (cfgBad && plat.usesKeys) return toast(e.hint, '去设置', settings, 9000); line.say(e.code === 'mic' && on && !e.offline ? e.hint.replace(/[。.]?$/, WRITE()) : e.hint, true, false);      // 出错也走这一行。只有要他去改设置的才给按钮
  },
  /** 听着像旁边的人在说话：不出声，但要让他知道听见了 */
  aside() { line.tip('听到了，不确定是不是在跟我说，先没接。要问我，叫一声「导师」', { ms: 7000 }); },
  /** 一分钟里说得太密，先攒着 */
  rush() { line.tip('听到了。说得有点快，先攒着，过一会儿一起答你', { ms: 30000 }); },
  /** 叫系统念，它没出声。说一次就够，字都在屏幕上 */
  mute() { if (muted === nth) return; muted = nth; line.tip('这台设备没念出声。话都写在屏幕上；想听声音，看看是不是静音了', { ms: 14000, keep: 4000 }); },
  deaf() { line.tip('可能听不到你了：这版系统的听写常常只听得到第一句。点这里打字，或把页面关掉重开', { ms: 14000, type: true }); },
  ask(g, text, pre) {
    if (g && g !== posed) log.add('ask', 1); posed = g;      // 只记“问了一句”。换问法、问完了都不记：从那里能看出他答得对不对
    syncAI(); if (!g) { line.ask(''); if (!ai.tutor.open) hint('done', hearing ? '想接着来，就说「再来一个」' : '想接着来，用套选圈住一块，在圈里点一下', 3, { ms: 9000 }); return; }
    line.ask(text, { pre, names: g.labels }); if (lastErr?.code === 'mic' && performance.now() - errAt < 6000) { errAt = -1e9; line.say(lastErr.offline ? lastErr.hint : lastErr.hint.replace(/[。.]?$/, WRITE()), true, false); }      // 麦克风没开成，紧接着就问：那句说明不能被问题顶掉
    makeRoom(); const how = () => { if (!on || ai.tutor.open !== g) return; if (g.rung < 3) hint('ask', `${hearing ? '写在图上，或者说出来都行' : '写在图上就行'}。想要提示，写个「？」`, 2); if (mouse) hint('keys', '按回车可以打字', 2); }; clearTimeout(howT); howT = setTimeout(how, Math.max(0, (line.tipKeep || 0) - performance.now() + 50));      // “内容发给谁”那句还在：等它读完再教怎么答，不能就此不教
  },
  add(text) {
    const offer = text.endsWith(OFFER); if (text && !ai.tutor.open) return line.say(text); if (!text && line.offering) line.tip(''); line.add(text, { offer });      // 没有问题开着：说完读完就淡掉。征询收起时，教他怎么答的小字也一起收
    if (offer) ai.limited ? line.tip('现在看不了图，点这里打「展示」或「放下」', { type: true }) : hint('offer', hearing ? '说或写「展示」「放下」' : '在图上写「展示」或「放下」', 2);
  },
});
ai.setVoice(false); ai.h.auto = plat.canAuto && plat.ready(); ai.h.pace = pace();

/* ---------- 实时对话：一个按钮，只有开和关 ---------- */
/** 开：看图、听、说一起开（要哪几样在设置里选）。关：全停，之后不会自己出声、提问或发出任何画面。own：是他自己点的；断线、key 失效时，正在打的半句话要留着 */
let liveAt = 0, nth = 0, muted = 0, sounded = '';      // 每开、每关一次加一：上一次开着时没等完的，不再接着做
const opened = () => { sounded = ''; log.add('live', 1); log.add('mode', 0, cfg.hear ? cfg.voiceOn ? 'both' : 'ears' : cfg.voiceOn ? 'voice' : 'none'); };
async function setLive(v, own = false) {
  if (v === on) return;
  if (!v) { log.add('live', 0, own ? 'own' : 'auto', log.now() - liveAt); nth++; hold(false); on = hearing = false; ai.stop(); ai.closeEars(); ai.setEyes(false); ai.setVoice(false); line.clear(!own); layer.off = true; layer.clear(m => m.kind !== 'spot'); syncAI(); wake(false); return; }
  plat.unlock(); if (!plat.ready()) return settings();                      // 还没接上模型：开不了，直接带去填
  on = true; liveAt = log.now(); opened(); tuning = cfg.hear; lastErr = null; layer.off = false; if (line.input.value) line.open(false); ai.act.spots(); ai.setEyes(true); ai.setVoice(cfg.voiceOn); syncAI(); wake(true);
  const my = ++nth, intro = !cfg.liveSeen && plat.free, had = ai.tutor.open, asked = ai.askAt, empty = !board.objs.length; let era = ai.era; if (!cfg.liveSeen) { cfg.liveSeen = !intro; introAt = performance.now(); saveC(); line.tip(plat.free ? `画面${cfg.hear ? '和你说的话' : ''}会发给${whom(cfg, plat, VOICES)}。它的话由 AI 生成，可能有错。再点一下就全部关掉` : plat.usesKeys ? `开着时它看你的图${cfg.hear ? '、听你说话' : ''}，内容会发给 ${whom(cfg, plat, VOICES)}。再点一下就全部关掉` : `它用你账号里的 Claude。一打开先看一遍你的图，之后在你说完话、答完问题停下笔时再看${cfg.hear ? '。说的话由浏览器自带的听写转成文字' : ''}。再点一下就全部关掉`, { ms: 14000, keep: 9000 }); }
  if (empty) ai.owe = !plat.canAuto; hold(intro); if (cfg.hear) await listen();
  // 免费的：他没选过服务商，发给谁只在刚才那句里说过。等他读完、来得及关，再收音、再把画面发出去；开着设置就等他关上。没等完就关掉的，下次再说一遍。已经记着问题的不用发，马上问
  const read = async () => { for (const t = performance.now() + WAIT.intro; on && my === nth && (performance.now() < t || $('dSet').open || !plat.ready());) await new Promise(r => setTimeout(r, 200)); if (!on || my !== nth) return; hold(false); era = ai.era; cfg.liveSeen = true; saveC(); };
  if (intro) { const r = read(); if (!had && !ai.pick()) await r; }
  if (!on || my !== nth || era !== ai.era || ai.tutor.open && ai.tutor.open !== had) return;      // 等的时候他自己已经问出一题：不再重复
  if (empty) { if (ai.askAt === asked) ai.hello(); } else if (pace() !== 'quiet' || ai.tutor.open) ai.guide({ auto: true });        // 刚打开先看一遍。图还是空的：后台会看就不用管，不会看的先欠着，等他画了几样再看
}
async function listen() { lastErr = null; tuning = true; const ok = await ai.openEars().finally(() => { tuning = false; }); if (!on) { ai.closeEars(); return; } hearing = ok; if (!ok && cfg.hear) deaf(); syncAI(); }
/** 耳朵没开成或中途断了。只是麦克风不行：对话照常，写在图上它也看得见；连不上服务：整个关掉，按钮如实显示 */
function deaf() {
  if (!on || ai.ears) return; hearing = false; if (!cfg.hear || lastErr?.code === 'mic' || $('dSet').open) return syncAI();
  const e = performance.now() - errAt < 6000 && lastErr; setLive(false); if (!e || !plat.usesKeys || !/^(auth|config)$/.test(e.code)) line.say(e ? e.hint : '语音断开了，再点一下按钮接着聊', true, false);      // 关掉会清空这一行。是它自己断的，原因要留下
}       // 正在改设置：等关掉设置再接上
$('orb').onclick = () => setLive(!on, true);

let lv = 0, heardAt = -1e9, shape = '';
function syncAI() {
  const g = ai.tutor.open, st = ai.st, busy = st === 'thinking', now = performance.now(), orb = $('orb');
  const s = !on ? 'off' : st === 'connecting' || busy || st === 'speaking' ? st : hearing && now - heardAt < 900 ? 'listening' : 'idle'; if (s !== shape) { shape = s; orb.dataset.st = s; if (!on) orb.style.removeProperty('--lv'); }
  orb.setAttribute('aria-pressed', on); $('status').textContent = !on ? (busy ? '在想' : cfg.liveSeen ? '' : '实时对话') : st === 'watching' && !g && (!plat.canAuto || pace() === 'quiet') ? '等你开口' : STATUS[st] || '';
  if (line.empty) rest();
}
/** 屏幕上没有话的时候：听不到他说话，就留一句怎么打字；听得到就什么都不留 */
function rest() { if (on && !hearing && !tuning && line.empty) line.tip(mouse ? '想说什么，按回车打字' : '想说什么，点这里打字', { ms: 0, type: true }); }
/** 窄屏上，这一行字怎么放都会盖住说的那一处。他的手已经离开：把画面挪一下，让两样都看得见 */
function makeRoom() {
  const N = line.nodes(), b = line.box(); if (!N.length || !b || !N.some(n => n[0] < b[2] && n[2] > b[0] && n[1] < b[3] + 12 && n[3] > b[1] - 12) || ai.lastInk > performance.now() - 1200) return;
  const w = rect(uiBox('wheel')), top = $('top').getBoundingClientRect().bottom, low = line.slot === 'low', y0 = low ? (w && N.some(n => n[0] < w[2] + 20 && n[2] > w[0]) ? Math.max(top, w[3]) : top) + 30 : b[3] + 40, y1 = low ? b[1] - 24 : cam.h - 110, t = Math.min(...N.map(n => n[1])), e = Math.max(...N.map(n => n[3])), m = (t + e) / 2, k = Math.min(1, (y1 - y0) / (e - t)), c = bound().clone(); if (y1 - y0 < 60 || k < .6) return;
  c.zoomAt((Math.min(...N.map(n => n[0])) + Math.max(...N.map(n => n[2]))) / 2, m, k); c.pan(0, (y0 + y1) / 2 - m); fly(c);      // 两处隔得远，挪也放不下，就稍微缩小一点
}
// 软键盘弹出时，把下面这一叠抬到键盘上面
const vv = window.visualViewport; vv?.addEventListener('resize', () => { const k = Math.max(0, innerHeight - vv.height - vv.offsetTop); line.kb = k > 120 ? k : 0; root.style.setProperty('--kb', line.kb + 'px'); line.seat(); });
const tally = L => { const n = f => L.filter(f).length, done = n(g => g.state === 'closed'), left = n(g => g.state === 'open' || g.state === 'parked'); return { done, left, text: [done && `弄清了 ${done} 处`, left && `还有 ${left} 处没想完`].filter(Boolean).join('，') }; };
const asked = g => g.state === 'open' || g.state === 'parked' || g.state === 'closed' && g.askedAt;
/** 按钮跟着声音动：每秒 12 次只改一个变量，画画时不抢主线程。量不到音量（系统朗读、浏览器听写）就给一个中间值 */
setInterval(() => {
  if (!on || document.hidden) return; const now = performance.now(), sp = ai.st === 'speaking', mic = ai.mic?.level || ai.earImpl?.level || 0, v = sp ? ai.live?.level || .4 : Math.min(1, mic * 3);
  if (!sp && (mic > .04 || ai.talking())) heardAt = now; const to = shape === 'listening' && !mic ? .4 : v; lv += (to - lv) * .45; if (/listening|speaking/.test(shape)) $('orb').style.setProperty('--lv', lv.toFixed(2))
  if (ai.st === 'listening' && (now - heardAt < 900) !== (shape === 'listening')) syncAI();
}, 80);

let lock = null, asking = false;
async function wake(v) { try { if (v && !lock && !asking && !document.hidden) { asking = true; try { lock = await navigator.wakeLock?.request('screen') || null; } finally { asking = false; } lock?.addEventListener('release', () => { lock = null; }); if (!on) wake(false); } else if (!v && lock) { const l = lock; lock = null; await l.release(); } } catch { /* 不支持就算了 */ } }

/* ---------- 保存 ---------- */
let metaT = 0, carry = null;            // carry：刚从旧版便签搬到图上的字。没存稳之前，画板信息里还留一份
function saveMeta(ms) { if (!ready || !meta) return; clearTimeout(metaT); metaT = setTimeout(() => writeMeta().catch(saveFail), ms); }
function writeMeta() {
  clearTimeout(metaT); const m = meta;
  Object.assign(m, { cam: cam.toJSON(), updated: Date.now(), ai: JSON.stringify({ tutor: ai.tutor, ...(carry && store.pending && { marks: carry.filter(k => k.parts.some(o => board.map.has(o.id))) }) }) });
  return store.saveBoard({ ...m });
}
/** 会自己重试的只在上面写一句；拖久了，或者重试也没用（空间满了、没权限），就留着提示，直到存上或用户处理 */
let saveNote = '';
let badSave = false;
function saveFail(e, stuck) {
  if (!badSave) log.add('err', 0, 'save'); badSave = true;
  console.warn('save', e?.name || e?.code); if (e?.code === 'server') return toast(e.hint);      // 只是有几个物体没读出来，不是没存上
  const s = $('saved'), again = !e?.hint || e.code === 'network', t = e?.hint || (stuck ? '一直存不进这台设备。先别关页面，把画板备份到文件' : ''); s.className = 'bad'; s.textContent = again ? '保存失败，正在重试' : '没有保存';
  if (t && sticky?.text !== t) toast(saveNote = t, '去备份', () => $('bBoards').click(), 0);
}
function savedOK() { badSave = false; const s = $('saved'); if (s.className) { s.className = ''; s.textContent = ''; } if (saveNote) { if (sticky?.text === saveNote) sticky = null; if ($('toast').firstElementChild.textContent === saveNote) $('toast').hidden = true; saveNote = ''; } }
board.on(({ type, op }) => {
  syncDock(); if (type === 'load' || !meta) return; if (type === 'do' && op.upd.length) { shifted = true; log.add('move', 1); }
  const put = new Map(op.add.map(o => [o.id, o])); for (const u of op.upd) { const o = board.map.get(u.id); if (o) put.set(o.id, o); }
  store.write(meta.id, [...put.values()], op.del.map(o => o.id).filter(i => !board.map.has(i))); saveMeta(900); showSaved();
});
let svT = 0;
/** 平时不出声；超过 4 秒还没存上才提示，存好了再说一声 */
function showSaved() {
  if (!('pending' in store) || svT) return; const t0 = performance.now(); let slow = false;
  svT = setInterval(() => { const s = $('saved'); if (store.pending) { if (!slow && performance.now() - t0 > 4000) { slow = true; if (!s.className) s.textContent = '保存中'; } return; } clearInterval(svT); svT = 0; if (slow || s.className) { s.className = ''; s.textContent = '已保存'; setTimeout(() => { if (s.textContent === '已保存') s.textContent = ''; }, 1500); } }, 300);
}
async function leave() { if (!ready) return; try { snap(); await writeMeta(); await store.flush(); } catch (e) { saveFail(e); } }
document.addEventListener('visibilitychange', () => { if (document.hidden) { leave(); if (on) log.add('live', 0, 'away', log.now() - liveAt); log.hide(); } else { const long = log.show(); if (on) { liveAt = log.now(); if (long) opened(); wake(true); } } }); addEventListener('pagehide', () => { leave(); log.bye(); });
addEventListener('error', e => { if (e.error) log.bug(e.error, `${e.filename}:${e.lineno}`); }); addEventListener('unhandledrejection', e => { if (e.reason?.code !== 'aborted' && e.reason?.name !== 'AbortError') log.bug(e.reason); });

/* ---------- 画板 ---------- */
let turn = 0;                           // 等着打开时又点了别的：以最后点的为准
const kept = new Map();                 // 离开时还没存上的画板：id → 物体。读不到时靠它回去、备份
const read = id => store.objs(id).catch(e => { if (!kept.has(id)) throw e; return kept.get(id); });
async function openBoard(m, given) {
  const n = ++turn, left = ready && leave(); if (!given) await left; const objs = given || await read(m.id); if (n !== turn) return;          // 先读到新的再放下旧的：读不出来时，眼前这张还能接着画
  tools.finish(); untip(); ready = false; setLive(false, true); ai.stop(); tools.cancel(); tools.clearSel(); closePops(); if (meta?.id !== m.id) line.input.value = '';      // 没发出去的半句话，不带到另一张画板
  if (meta) store.pending ? kept.set(meta.id, board.objs) : kept.delete(meta.id); meta = m; trail.length = 0; perc.reset(); layer.marks = []; ai.log = [];
  let st = {}; try { st = JSON.parse(m.ai || '{}'); } catch { /* 旧数据损坏时忽略导师的记录，不影响画 */ }
  board.load(objs); posed = null; ai.tutor.load(st.tutor); line.clear(); fresh.clear();
  carry = null; const notes = (st.marks || []).filter(k => k.kind === 'write').flatMap(k => k.parts.map(unpack)).filter(o => o?.k === 'text' && !board.map.has(o.id)); if (notes.length) { carry = st.marks.filter(k => k.kind === 'write'); for (const o of notes) { o.z = board.topZ(); delete o.slip; relayout(o); } board.do({ add: notes }); board.undoS = []; }      // 以前他要它写的便签，现在就是图上的字
  flying++; if (m.cam) cam.set(m.cam); else { const b = perc.bounds(); cam.set(b ? fitBoard(b, 0.86, 1.4) : new Camera()); }
  $('boardName').textContent = m.name; document.title = m.name + ' · 无涯画板'; ready = true; snapRev = m.pic ? board.rev : -1; syncDock(); syncAI(); rnd.bump(); placeBars();
  rnd.whenFresh(() => setTimeout(() => { if (meta === m) { cfg.board = m.id; saveC(); } }, 1000));        // 画出来、也没卡住，才记成下次要打开的：坏文件不会让下次也打不开
}
async function newBoard(name, objs = [], c = null) {
  const m = { id: uid(), name, created: Date.now(), updated: Date.now(), cam: c, ai: '', pic: '' }; store.saveBoard(m); if (objs.length) store.write(m.id, objs, []); await openBoard(m, objs); return m;
}
/** 缩略图：认图比认名字快。只画看得见的，最多 700 个 */
let snapRev = -1;
function snap() {
  if (snapRev === board.rev) return; snapRev = board.rev; const b = perc.bounds(); if (!b) { meta.pic = ''; return; }
  const cv = document.createElement('canvas'); cv.width = 300; cv.height = 200; const x = cv.getContext('2d'), c = Camera.fit(b, b.hw * 2, b.hh * 2, 300, 200, 0.9, 4 / Math.max(...board.objs.map(o => o.s))); c.w = 300; c.h = 200; x.fillStyle = '#fdfdfb'; x.fillRect(0, 0, 300, 200);
  board.objs.filter(o => { const q = screenBox(o, c); return Math.max(q[2] - q[0], q[3] - q[1]) > 1.5; }).slice(-700).forEach(o => paint(x, o, c, 1, false)); meta.pic = cv.toDataURL('image/jpeg', 0.7);
}
const el = (t, p = {}, ...c) => { const e = Object.assign(document.createElement(t), p); e.append(...c); return e; }, icon = i => { const t = document.createElement('template'); t.innerHTML = `<svg><use href="#i-${i}"/></svg>`; return t.content.firstChild; };
let going = 0;                          // 列表里点了要去哪张：关掉列表时不用再替他挑
const go = async f => { going++; try { $('dBoards').close(); await f(); } finally { going--; } };
const gone = new Map();                 // 点了删除、还能反悔的画板：id → {name, timer}
const doom = (id, ms = 8000) => { const g = gone.get(id); clearTimeout(g.timer); g.timer = setTimeout(() => purge(id).catch(() => toast(`“${g.name}”没有删掉，过一会儿再删一次`)).then(() => $('dBoards').open && !$('boards').querySelector('input') && listBoards()), ms); };
const spare = id => { clearTimeout(gone.get(id)?.timer); gone.delete(id); };
/** 真正删除，只由 8 秒计时触发。还没到就关掉页面，画板会留着。换画板时反悔了、或重新计时了，这一次就不删；没删成的不再算删了 */
async function purge(id) {
  const g = gone.get(id), t = g?.timer, same = () => gone.get(id) === g && g.timer === t; if (!g) return;
  try { if (id === meta.id) await another(); if (!same()) return; g.final = true; g.row?.lastChild.remove(); await store.remove(id); } finally { if (same()) spare(id); }      // 开始删了就收起“撤销”：点了也救不回来
}
/** 眼前这张要删：换到别的画板。等列表的时候他自己点了要去哪张，或反悔了，就不换 */
async function another() { const R = (await store.boards()).filter(b => !gone.has(b.id)); if (going || !gone.has(meta.id)) return; R[0] ? await openBoard(R[0]) : await newBoard('新画板'); }
$('dBoards').addEventListener('close', async () => {
  const L = [...gone].filter(([, g]) => !g.final); if (!L.length) return; for (const [id] of L) doom(id);           // 关掉列表不等于不能反悔：换成底部的提示，时间重新算
  toast(L.length > 1 ? `删除了 ${L.length} 个画板` : `“${L[0][1].name}”已删除`, '撤销', busy(async () => { const back = L.find(([id]) => id === was); for (const [id] of L) spare(id); const m = back && (await store.boards()).find(b => b.id === was); if (m) await openBoard(m); }), 8000);
  const was = meta.id; if (gone.has(was) && !going) await another().catch(() => { });      // 读不到就先留在这张，计时到了再试，那时会说
});
let known = [];                         // 上次读到的列表：读不到云端时，更要能从这里备份
async function listBoards() {
  const L = known = await store.boards().catch(e => { if (!meta) throw e; return [meta, ...known.filter(b => b.id !== meta.id)]; }), day = t => { const d = new Date(t), n = new Date(); return d.toDateString() === n.toDateString() ? '今天 ' + d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : `${d.getMonth() + 1}月${d.getDate()}日`; };
  const add = el('button', { className: 'go', id: 'bNew', onclick: busy(() => go(() => { log.add('board', 0, 'new'); const n = L.filter(m => /^新画板( \d+)?$/.test(m.name)).length; return newBoard(n ? `新画板 ${n + 1}` : '新画板'); })) }, el('div', { className: 'pic' }, icon('plus')), el('b', { textContent: '新建画板' }));
  $('boards').replaceChildren(el('li', { className: 'new' }, add), ...L.map(m => {
    const li = el('li'), g = gone.get(m.id); if (g) { g.row = li; li.className = 'gone'; li.append(el('span', { textContent: `“${m.name}”已删除` }), g.final ? '' : el('button', { className: 'act solid', textContent: '撤销', onclick: () => { spare(m.id); listBoards(); } })); return li; }
    let G = []; try { G = (JSON.parse(m.ai || '{}').tutor?.gaps || []).filter(asked); } catch { /* 旧数据损坏时不显示进度 */ }
    const pic = el('div', { className: 'pic' }), name = el('b', { textContent: m.name }), sub = el('small', { textContent: day(m.updated) }), open = el('button', { className: 'go', onclick: busy(() => go(async () => { if (m.id !== meta.id) { log.add('board', 0, 'open'); await openBoard(m); } })) }, pic, name, sub), T = tally(G);
    if (/^data:image\//.test(m.pic || '')) pic.style.backgroundImage = `url("${m.pic}")`; if (T.text) sub.append(el('br'), T.text);
    li.setAttribute('aria-current', m.id === meta?.id);
    const rename = () => {
      const i = el('input', { type: 'text', value: m.name, maxLength: 60, enterKeyHint: 'done' }); i.setAttribute('aria-label', '画板名'); menu(false); open.after(i); name.hidden = sub.hidden = more.hidden = true; i.focus(); i.select(); let end = false;
      const ok = async () => { if (end) return; end = true; const n = i.value.trim(); if (n) { if (n !== m.name) log.add('board', 0, 'rename'); m.name = n; if (m.id === meta.id) { meta.name = n; $('boardName').textContent = n; document.title = n + ' · 无涯画板'; await writeMeta(); } else await store.saveBoard(m); } listBoards(); };
      i.onblur = ok; i.onkeydown = e => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') { e.preventDefault(); end = true; listBoards(); } };
    };
    const M = el('div', { className: 'menu', hidden: true }, el('button', { textContent: '改名', onclick: rename }), el('button', { textContent: '备份到文件', onclick: busy(() => { menu(false); log.add('board', 0, 'backup'); return backup(m); }) }), el('button', { textContent: '删除', className: 'red', onclick: () => { log.add('board', 0, 'remove'); gone.set(m.id, { name: m.name }); doom(m.id); listBoards(); } }));
    const more = el('button', { className: 'more icon', onclick: () => menu(M.hidden) }, icon('more')); more.setAttribute('aria-label', `${m.name}：改名、备份、删除`); const menu = on => { for (const x of $('boards').querySelectorAll('.menu')) x.hidden = true; M.hidden = !on; more.setAttribute('aria-expanded', on); };
    li.append(open, M, more); return li;
  }));
}
async function backup(m) {
  const cur = m.id === meta.id, data = exportJSON(cur ? { ...meta, cam: cam.toJSON() } : m, cur ? board.objs : await read(m.id)), name = `${m.name.replace(/[\\/:*?"<>|]/g, '_')}.wuya.json`;
  if (!await plat.saveFile(name, new Blob([data], { type: 'application/json' })).catch(() => false)) throw new Error(inPage ? '没有保存文件。如果在 App 里打开，换成浏览器再试' : '没有保存文件，再点一次“备份到文件”试试');
}
const busy = fn => async e => { try { await fn(e); } catch (x) { log.add('err', 0, 'do'); toast(x.hint || (/[\u4e00-\u9fff]/.test(x.message) ? x.message : '操作没有成功，再试一次')); } };
$('bBoards').onclick = busy(async () => { snap(); await writeMeta(); await listBoards(); if (document.querySelector('dialog[open]')) return; $('dBoards').showModal(); if (!$('toast').hidden) $('dBoards').append($('toast')); });
$('bImport').onclick = () => $('fImport').click();
$('fImport').onchange = busy(async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; const d = importJSON(await f.text()); log.add('board', 0, 'import'); await go(() => newBoard(d.name, d.objs, d.cam)); if (d.skipped) toast(`有 ${d.skipped} 个物体读不出来，没有导入`); });
for (const d of document.querySelectorAll('dialog')) { let out = false; d.addEventListener('pointerdown', e => { const r = d.getBoundingClientRect(); out = e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom); }); d.addEventListener('click', e => { if (out && e.target === d) d.close(); }); d.querySelector('[data-close]').onclick = () => d.close(); d.addEventListener('close', () => { if ($('toast').parentNode === d) document.body.append($('toast')); }); }

/* ---------- 设置 ---------- */
function applyCfg() { saveC(); syncDock(); theme(); ai.h.auto = plat.canAuto && plat.ready(); ai.h.pace = pace(); ai.h.lang = cfg.lang; ai.setVoice(on && cfg.voiceOn); if (on && !cfg.hear && ai.ears) { hearing = false; ai.closeEars(); } syncAI(); }
const chosen = () => [cfg.brain, (cfg.hear ? 1 : 0) + (cfg.voiceOn ? 2 : 0)]; let was = [];      // was：打开设置那一刻用的模型、听和说的开关
/** 开关操作日志。关掉：以前记下的也从中转上删掉，没删成的下次打开再删 */
const keepLog = v => { noLog(v ? '' : 'drop'); v ? log.again() : dropLog(); }, dropLog = () => log.forget().then(ok => { if (ok && noLog() === 'drop') noLog('1'); });
/** 正看着图时换了哪家、换了地址或 key：那一次马上停下，画面不再发给原来那家；关上设置后重新看 */
const maker = () => [cfg.brain, cfg.bases?.[cfg.brain], cfg.models?.[cfg.brain], JSON.stringify(cfg.keys)].join('|'); let made = '', again = false;
function settings() { if ($('dSet').open) return; wasFree = plat.free; was = chosen(); made = maker(); again = false; openSettings({ cfg, plat, VOICES, quiet: () => ai.hushUp(), sound: x => log.add('sound', 0, x), keepLog: log.url && { on: () => !noLog(), set: keepLog }, apply: applyCfg, reset: () => { hearing = false; if (maker() !== made) { made = maker(); if (ai.job) { again ||= ai.job.type === 'guide'; ai.job.ctl.abort(); } } ai.reset(); }, side: () => { cfg.wheel = null; wheel.place(); } }); }
// 对话开着时改了“听我说话”或语音方式：关掉设置后按新的来
$('dSet').addEventListener('close', () => { queueMicrotask(() => { const c = chosen(); if (c.join() !== was.join()) log.add('set', c[1], c[0]); }); if (plat.settle?.()) { hearing = false; ai.reset(); if (!wasFree) cfg.liveSeen = false; applyCfg(); if (!wasFree) setLive(false); } if (!on) return; if (!plat.ready()) return setLive(false); if (cfg.hear && !ai.ears) { plat.unlock(); listen(); } else if (!cfg.hear && ai.ears) { hearing = false; ai.closeEars(); syncAI(); } if (again && (pace() !== 'quiet' || ai.tutor.open)) ai.guide({ auto: true }); again = false; });
$('bSet').onclick = settings;
const dark = matchMedia('(prefers-color-scheme: dark)'), hostTheme = root.dataset.theme || '';
function theme() { if (cfg.theme !== 'auto') root.dataset.theme = cfg.theme; else if (hostTheme) root.dataset.theme = hostTheme; else delete root.dataset.theme; rnd.setDark(getComputedStyle(root).colorScheme === 'dark' || (getComputedStyle(root).colorScheme !== 'light' && dark.matches)); mark(); }
function mark() { root.toggleAttribute('data-dark', rnd.dark); const t = document.querySelector('meta[name=theme-color]'); if (t) t.content = rnd.dark ? '#171715' : '#fdfdfb'; }
dark.addEventListener('change', theme); if (inPage) new MutationObserver(() => { const d = root.dataset.theme === 'dark' || (!root.dataset.theme && dark.matches); rnd.setDark(d); mark(); }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });

/* ---------- 键盘 ---------- */
addEventListener('keydown', e => {
  if (e.target.matches?.('input,select,textarea') || document.querySelector('dialog[open]')) return; const m = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (m && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); } else if (m && k === 'y') { e.preventDefault(); redo(); } else if (m && k === 'd' && tools.sel) { e.preventDefault(); dup(); }
  else if (m) return; else if (k === ' ') { if (e.target === document.body) { e.preventDefault(); input.space = true; } } else if (k === 'p' || k === 'e' || k === 'l') pickTool({ p: 'pen', e: 'eraser', l: 'lasso' }[k]);
  else if ((k === 'delete' || k === 'backspace') && tools.sel) cut(); else if (k === 'escape') { tools.cancel(); tools.clearSel(); closePops(); } else if (k === '0') fitAll(); else if (k === 'enter' && on && (e.target === document.body || e.target === $('stage'))) { e.preventDefault(); line.open(); } else if (k === 'n' && on) { const L = ai.tutor.gaps.filter(g => g.state === 'parked'); if (L.length) ai.act.resume(L[0]); }
});
addEventListener('keyup', e => { if (e.key === ' ') input.space = false; });

/* ---------- 启动 ---------- */
/** iPadOS 的窗口模式下，系统的窗口按钮盖在页面左上角，网页量不到：不是整屏就把画板名往右让 */
function frame() { const a = Math.min(screen.width, screen.height), b = Math.max(screen.width, screen.height), w = innerWidth, h = innerHeight; root.classList.toggle('win', plat.where === 'app' && !(w === a && h > b - 60 || w === b && h > a - 60)); }
function resize() { frame(); const w = innerWidth, h = innerHeight, d = Math.min(2, devicePixelRatio || 1); if (w === cam.w && h === cam.h && rnd.dpr === d) return; tools.finish(); tools.cancel(); rnd.resize(w, h, d); wheel.place(); placeBars(); line.seat(); }
new ResizeObserver(resize).observe(root); addEventListener('resize', resize);
async function boot() {
  frame(); rnd.resize(innerWidth, innerHeight, Math.min(2, devicePixelRatio || 1)); theme(); syncDock(); syncAI();
  $('saved').textContent = '正在打开'; store = await plat.openStore(); $('saved').textContent = '';
  if (!store.durable) toast('这里不能长期保存，关闭页面后内容可能丢失。请及时备份', '', null, 0);
  store.onError = saveFail; store.onSaved = savedOK;
  const L = await store.boards(), m = L.find(b => b.id === cfg.board) || L[0];
  if (noLog() === 'drop') dropLog();
  const pen = () => Promise.race([document.fonts.load(`26px ${FONT}`, '第一性原理').catch(() => { }), new Promise(r => setTimeout(r, 1500))]);
  let how = ''; for (const b of L) if (b.name === OLD && (b === m || !cfg.demo)) { const r = await renew(b).catch(() => ''); if (b === m) how = r; }
  if (how === 'new') { await pen(); await openBoard(m); showExample(); }
  else if (m && (how !== 'his' || cfg.demo)) { await openBoard(m); if (plat.where === 'tab' && store.durable && (TIPS.keep || 0) < 3 && board.objs.length) { TIPS.keep = (TIPS.keep || 0) + 1; saveC(); toast('在浏览器标签页里，久不打开，系统可能清掉画板。先备份，再添加到主屏幕用', '去备份', () => $('bBoards').click(), 12000); } }
  else { await pen(); await newBoard(DEMO.name, demoObjects()); showExample(); if (m) toast('示例换成新的了。你画过的那张还在，点左上角的名字就能找到'); }
  cfg.demo = 1; saveC(); log.start();
  document.fonts.addEventListener('loadingdone', () => { for (const o of board.objs) if (o.k === 'text') relayout(o); rnd.bump(); });
  try { delete sessionStorage.wuyaAgain; } catch { /* 这里没有 */ }
  if (!inPage && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
}
/** 以前那张示例，一笔没动过：换成现在这张，返回 'new'。动过的就是他自己的了，不碰，返回 'his'：开机时另放一张新的，只放一次（cfg.demo）。
 *  换过以后，一个还开着旧版的窗口会把旧名字、旧问题写回来：图已经是现在这张的，只改回名字和问题 */
async function renew(m) {
  const L = await read(m.id), was = untouched(L) && !/"kind":"write"/.test(m.ai || ''); if (!was && !L.some(o => /^ex\d+$/.test(o.id))) return 'his';
  if (was) store.write(m.id, demoObjects(), L.map(o => o.id)); Object.assign(m, { name: DEMO.name, cam: null, ai: '', pic: '' }); await store.saveBoard(m); return 'new';
}
function showExample() {
  const id = meta?.id, look = () => meta?.id === id && toast(DEMO.tip, '画我自己的', () => { log.add('board', 0, 'new'); return newBoard('新画板'); }, 0);
  plat.where === 'tab' ? toast('先装再画：点浏览器的“分享”，选“添加到主屏幕”，以后从主屏幕打开。两边的画板不互通', '先在这里试试', look, 0) : look();
  const P = perc.analyse(), nodes = DEMO.gap.labels.map(t => [...P.nodes.values()].find(n => n.objs.some(o => o.text === t))?.id);
  if (nodes.every(Boolean)) ai.act.run({ name: 'gap', args: { ...DEMO.gap, nodes } });      // 只记下，不问：对话还关着。第一次打开就有得问，不用等
}
// 作为页面发布了新版本而重载时，保住还没发出去的字
window.claude?.hot?.snapshot?.(() => ({ ask: line.input.value })); window.claude?.hot?.ready?.(d => { if (d?.ask && !line.input.value) line.input.value = d.ask; });
boot().catch(e => { console.error(e); log.add('err', 0, 'boot'); log.start(); toast('打开失败：' + (e.message || e), '重试', () => location.reload(), 0); });
export { board, cam, rnd, tools, perc, layer, ai, cfg, fly, flyTo, fitAll };

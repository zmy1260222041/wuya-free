import { PACE } from './ai/tutor.js';
import { keyOf, putKey, sameParty, voiceBlocked, wrongKey } from './config.js';
import { recall } from './pass.js';
const $ = id => document.getElementById(id);
const el = (t, p = {}, ...c) => { const e = Object.assign(document.createElement(t), p); e.append(...c); return e; };

/** 粘贴来的 key 常带空格、引号、“Bearer ”或变量名，去掉再用 */
const strip = s => String(s || '').trim().replace(/^(?:export\s+)?[\w-]*(?:key|token)[\w-]*\s*[=:：]\s*/i, '').replace(/^bearer\s+/i, '').replace(/^["'“‘`]+|["'”’`,;]+$/g, '').replace(/\s+/g, '');
/** 还夹着别的字符（引号、冒号、大括号、中间的等号……）：把里面那段 key 挑出来 */
export const cleanKey = s => { const k = strip(s); return /[^\w.~+/=|-]|=[^=]/.test(k) && /(?:sk-|AIza)[\w-]{8,}/.exec(k)?.[0] || k; };
/** 看得出是哪家的 key 就直接选对，不用用户自己配 */
export const vendorOf = k => (/^sk-ant-/.test(k) ? 'anthropic' : /^AIza/.test(k) ? 'gemini' : /^sk-or-/.test(k) ? 'compat' : /^sk-(proj|svcacct)-/.test(k) ? 'openai' : null);
/** 接口地址：漏写 https://、多写了末尾的路径都能认 */
export const cleanBase = s => { s = String(s || '').trim().replace(/\/(chat\/completions|messages|responses|models)\/?$/, '').replace(/\/+$/, ''); return s && !/^https?:\/\//i.test(s) ? 'https://' + s : s; };
/** 选中的实时语音没有对应的 key 时，换成现在就能用的。OpenAI 填了自己的地址就用流式：中转大多接不了实时语音 */
export function fitVoice(cfg, VOICES) {
  if (cfg.brain === 'free') { if (cfg.voiceMode !== 'stream') { cfg.freeVoice = cfg.voiceMode; cfg.voiceMode = 'stream'; } return; }
  if (cfg.freeVoice && keyOf(cfg, cfg.brain)) { const v = VOICES[cfg.freeVoice]?.vendor; cfg.voiceMode = v && keyOf(cfg, v) ? cfg.freeVoice : ''; delete cfg.freeVoice; }      // 从免费的换过来：原来选的还能用就还给他，不能用就挑这一家最好的
  const V = VOICES[cfg.voiceMode], own = cfg.voiceMode === 'openai-rt' && cfg.bases.openai && !/^https:\/\/api\.openai\.com(\/|$)/.test(cfg.bases.openai);
  if (!V || own || V.vendor && !keyOf(cfg, V.vendor) && keyOf(cfg, cfg.brain)) cfg.voiceMode = { gemini: 'gemini-live', openai: cfg.bases.openai ? 'stream' : 'openai-rt' }[cfg.brain] || 'stream';
}

/** 开着时，内容会发给谁 */
export function whom(cfg, plat, VOICES) { if (cfg.brain === 'free') return ' DeepSeek、智谱或 Cloudflare 的模型'; const v = VOICES[cfg.voiceMode]?.vendor, K = plat.KINDS, k = cfg.brain, at = cfg.bases.compat, name = k => (sameParty(k, '', cfg.bases[k] || '') ? K[k].label : cfg.bases[k].replace(/^https?:\/\/|\/.*$/g, '')), a = k !== 'compat' ? name(k) : K.compat.presets.find(p => p.base === at)?.label || at || K.compat.label;
  return !cfg.hear ? a : v ? (v !== k ? `${a} 和 ${name(v)}` : a) : /^(gemini|openai)$/.test(k) ? a : `${a}，说的话先由浏览器自带的听写（苹果或谷歌）转成文字`; }

let draft = '';       // 填在框里、还没存下的 key。关掉设置也先留着：下次打开还在框里，说明为什么没存
let cur = null;       // 现在开着的是哪一次：上一次打开时发出去的测试回来得晚，不能再重画
/** 设置页：所有选项都在这里，外面的按钮只管开关。改动立刻生效；key 填好后自动试一次 */
export function openSettings({ cfg, plat, VOICES, apply, reset, side, keepLog, sound = () => { }, quiet = () => { } }) {
  const { KINDS, usesKeys } = plat, body = $('setBody'), me = cur = {}; let state = null, more = false, run = 0, note = '', tried = null, trial = null;       // tried：试听到哪一步了，trial：正在念的那张嘴，再点一下就先叫它停。state：key 的测试结果 {cls, text}
  const field = (label, input, note) => { const id = 'f' + Math.random().toString(36).slice(2, 8); input.id = id; const f = el('div', { className: 'f' }, el('label', { htmlFor: id, textContent: label }), input); if (note) f.append(typeof note === 'string' ? el('small', { textContent: note }) : note); return f; };
  const select = (opts, val, on) => { const s = el('select'); for (const [v, t] of opts) s.append(el('option', { value: v, textContent: t, selected: v === val })); let at = -1e3; s.onkeydown = () => { at = performance.now(); }; s.onchange = () => on(s.value, performance.now() - at < 99); return s; };      // 第二个参数：是用方向键换的，可能只是路过
  const seg = (label, opts, val, on) => { const s = el('div', { className: 'seg' }); s.setAttribute('role', 'radiogroup'); s.setAttribute('aria-label', label); for (const [v, t] of opts) { const b = el('button', { type: 'button', textContent: t, onclick: () => { on(v); draw(); } }); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', v === val); s.append(b); } return s; };
  const flip = (label, val, on, note) => { const b = el('button', { type: 'button', className: 'sw', onclick: () => { on(!val); apply(); draw(); } }, label, el('i')), f = el('div', { className: 'f on' }, b); b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', val); if (note) f.append(el('small', { textContent: note })); return f; };
  // 切去别的标签页抄地址时，浏览器也会触发 change 和 blur：人还在这一格里，没填完，先不存
  const text = (type, val, ph, on) => { const i = el('input', { type, value: val || '', placeholder: ph || '', autocomplete: 'off', spellcheck: false }); i.setAttribute('autocapitalize', 'off'); i._was = i.value; const go = () => { if (i.value === i._was || document.activeElement === i && !document.hasFocus()) return; i._was = i.value; on(i.value.trim()); }; i.onchange = i.onblur = go; if (type === 'password') i.onpaste = () => setTimeout(go); return i; };
  const tag = () => [run, cfg.brain, cfg.bases[cfg.brain], cfg.models[cfg.brain]].join('|');      // 试的是哪家、哪个地址、哪个模型：对不上的结果不显示，没变就一直留着
  const change = f => (v, keyed) => { const was = tag(); f(v, keyed); if (tag() !== was) state = null; note = ''; apply(); reset(); draw(); };
  const link = u => { const a = el('a', { target: '_blank', rel: 'noopener', textContent: '去申请' }); a.href = u; return a; };
  const h3 = t => el('h3', { textContent: t });

  async function test() {
    const k = cfg.brain, key = keyOf(cfg, k); if (!key) return; run++; const me = tag(); state = { cls: '', text: '正在试这个 key…' }; draw();
    try { const r = await plat.makeBrainFor({ kind: k, key, base: cfg.bases[k] || '', model: cfg.models[k] || '' }).test(); if (me !== tag()) return; state = { cls: 'ok', text: `可以用了：${r.model}` }; }
    catch (e) { if (me !== tag()) return; state = { cls: 'bad', text: e.hint || e.message }; if (e.code === 'network' || e.code === 'config') more = true; }
    draw();
  }
  /** key 只发给它自己那一家：认得出就换到那家；明显不是这一家的，不存也不发 */
  function setKey(k, v, sure) {
    if (k === 'free') return; v = cleanKey(v); run++; const had = draft; draft = ''; state = null; if (!v && had && had !== keyOf(cfg, k)) return draw();      // 清掉的是没存下的那个：原来存着的还在
    const w = vendorOf(v), to = !sure && w && KINDS[w] && !(cfg.bases[k] && !wrongKey(k, v, cfg.bases[k])) ? w : k;      // 填了自己的接口地址，什么样的 key 都可能对，不替他换家
    const mine = cfg.bases.compat || ''; if (to === 'compat' && /^sk-or-/.test(v) && !/openrouter/.test(mine) && !(k === 'compat' && mine && !wrongKey('compat', v, mine))) { const p = KINDS.compat.presets.find(q => /openrouter/.test(q.base)); if (p) { cfg.bases.compat = p.base; cfg.models.compat = p.model; } }
    if (v && (wrongKey(to, v, cfg.bases[to]) || to === 'compat' && !cfg.bases.compat)) { draft = v; return draw(); }
    if (to !== k && k === cfg.brain) cfg.brain = to;
    if (v && !sure && to !== k && far(to)) { draft = v; apply(); reset(); return draw(); }
    free(to); if (to === 'compat') delete cfg.keys['compat|']; putKey(cfg, to, v); fitVoice(cfg, VOICES); apply(); reset(); draw(); if (v && to === cfg.brain) test();
  }
  /** 这家以前填过地址，刚才没摆在眼前：先说清楚要发到哪，点了才存、才发 */
  const far = k => (k === 'compat' ? !/openrouter\.ai/.test(cfg.bases.compat || '') && cfg.bases.compat || '' : sameParty(k, '', cfg.bases[k] || '') ? '' : cfg.bases[k]);
  /** 框里的 key 为什么还没存、接下来怎么办。每次现算：换了语音方式、改了地址，这句话和按钮都还在，说的也还是框里这个 */
  function why(k) {
    const no = wrongKey(k, draft, cfg.bases[k]) || k === 'compat' && !cfg.bases.compat;
    return { cls: 'bad', ask: no ? '' : '发到这个地址', text: !no ? `${KINDS[k].label} 现在填的地址是 ${cfg.bases[k] || KINDS[k].base}。这个 key 还没有保存，也没有发出去。` : k === 'compat' ? '还不知道这个 key 是哪个平台的，没有发出去。在上面选好平台就会接着试' : `这不像 ${KINDS[k].label} 的 key，没有保存，也没有发出去。在上面选对是哪家就会接着试` };
  }
  /** 换了一家：刚才没认出来的 key 要是属于这家，直接用上。先问的：那家以前填过地址；认得出是官方的 key，地址却是别人的；用方向键一路换过去，只是路过 */
  const pick = (f, vendor) => change((v, keyed) => { f(v); fitVoice(cfg, VOICES); const k = cfg.brain, d = draft; if (d && k !== 'free' && why(k).ask && !keyed && !((vendor || vendorOf(d)) && far(k))) queueMicrotask(() => setKey(k, d)); });
  /** 接口地址换成了另一家的：原来的 key 先收起来，问过才发给新地址 */
  const near = (a, b) => { try { return new URL(a).origin === new URL(b).origin && !/\/relay\//.test(a + b); } catch { return false; } };
  const H = k => k + '|held', free = k => { delete cfg.keys[H(k)]; delete cfg.bases[H(k)]; };      // 停用的 key 存着：关掉设置、换一家再回来都还在，但只有点了才发
  function rebase(v) {
    const k = cfg.brain, old = cfg.bases[k] || '', key = keyOf(cfg, k), h = cfg.keys[H(k)]; v = cleanBase(v); if (v === old) return draw();
    if (h && !key && sameParty(k, cfg.bases[H(k)], v)) { cfg.bases[k] = v; return setKey(k, h, true); }      // 改回原来那家：还给他
    if (k === 'compat' && key && near(old, v)) { cfg.bases[k] = v; if (!keyOf(cfg, k)) return setKey(k, key, true); cfg.bases[k] = old; }      // 同一台主机，只是补上 /v1：key 跟着走
    if (k === 'compat' || !key || sameParty(k, old, v)) return pick(v => { cfg.bases[k] = v; })(v);
    putKey(cfg, k, ''); cfg.keys[H(k)] = key; cfg.bases[H(k)] = old; cfg.bases[k] = v; const d = draft; if (d && why(k).ask && !(vendorOf(d) && far(k))) return setKey(k, d, true); fitVoice(cfg, VOICES); run++; state = null; apply(); reset(); draw();
  }
  function keyNote(k) {
    const h = cfg.keys[H(k)], st = draft ? why(k) : state; if (!st && h && !keyOf(cfg, k)) { const b = el('button', { type: 'button', textContent: '还用这个 key', onclick: () => setKey(k, h, true) }); b.style.cssText = 'text-decoration:underline;padding:4px 8px'; return el('small', { className: 'bad' }, `接口地址换了，原来的 key 先停用，没有发给${cfg.bases[k] ? '新地址 ' + cfg.bases[k] : ' ' + KINDS[k].label}。`, b); }
    if (st) { const s = el('small', { className: st.cls, textContent: st.text }); if (st.cls === 'bad' && (!draft || st.ask)) { const b = el('button', { type: 'button', textContent: st.ask || '再试一次', onclick: st.ask ? () => setKey(k, draft, true) : test }); b.style.cssText = 'text-decoration:underline;padding:4px 8px'; s.append(b); } return s; }
    // 地址收在下面的折叠里：填的不是这一家自己的，就在这里写明会发到哪，也不再领他去申请官方的 key
    const s = el('small'), has = keyOf(cfg, k), preset = KINDS[k].presets?.find(p => p.base === cfg.bases[k]), to = preset ? '' : far(k), u = k !== 'compat' ? KINDS[k].keyUrl : preset?.keyUrl;
    s.textContent = `${has ? '' : '粘贴进来就会自动试一次。'}只保存在这台设备上，只发${to ? `到你填的地址 ${to}` : '给这一家'}。`; if (!has && !to && u) s.append(link(u)); return s;
  }
  function model(k) {
    const K = KINDS[k], P = K.presets?.find(p => p.base === cfg.bases[k]) || K, F = [field('用哪家', select(Object.entries(KINDS).map(([i, x]) => [i, x.label]), k, pick(v => { cfg.brain = v; }, true)))];
    const quota = k === 'free' && recall(); if (quota) return [h3('模型'), ...F, el('p', { className: 'why', textContent: `每人一共 ${quota.of} 次${quota.left === null ? '' : `，还剩 ${quota.left} 次`}：看一眼图、答你一句，都算一次。听你说话每天最多约 15 分钟。` }), el('p', { className: 'why', textContent: `想用自己的：在上面换一家，再粘贴它的 key。看得更准，不限次数；Gemini 和 OpenAI 的还能实时语音${plat.where === 'app' ? '，其他家在主屏幕 App 里不能用说的' : ''}。` })];
    if (K.presets) F.push(field('平台', select([['', '自定义'], ...K.presets.map(p => [p.base, p.label])], K.presets.some(p => p.base === cfg.bases[k]) ? cfg.bases[k] : '', pick(v => { const p = K.presets.find(q => q.base === v); cfg.bases[k] = v; if (p) cfg.models[k] = p.model; else more = true; }))));
    F.push(field('API key', text('password', draft || keyOf(cfg, k), P.keyHint, v => setKey(k, v)), keyNote(k)));
    const D = el('details', { open: more }, el('summary', { textContent: '模型和接口地址' }), K.presets && P === K ? field('模型', text('text', cfg.models[k], '模型名', change(v => { cfg.models[k] = v; }))) : field('模型', select([...new Set([cfg.models[k] || P.model, ...P.models])].map(m => [m, m]), cfg.models[k] || P.model, change(v => { cfg.models[k] = v; }))),
      field('接口地址', text('url', cfg.bases[k], K.base || 'https://', rebase), '一般留空。连不上，或服务商不允许网页直连时，填你自己的中转地址。')); D.ontoggle = () => { more = D.open; };
    return [h3('模型'), ...(keyOf(cfg, k) ? [] : [el('p', { className: 'why', textContent: KINDS.free && !Object.values(cfg.keys).some(Boolean) ? '还没填 key。不填就关掉设置的话，会换回免费试用。' : `接上一个模型，角上的对话按钮才能打开。${KINDS.free ? '也可以在下面选回免费试用。' : ''}` })]), ...F, D];
  }
  /** 试听一句。念没念出来程序知道；他听没听到，只有他知道 */
  async function listen() {
    quiet(); trial?.stop(); plat.unlock(); const now = tried = {      // 导师正念着就先停下：两张嘴共用一个系统朗读，排在后面的会被当成没出声
      text: '正在念：「能听到我说话吗？」' }; draw(); const m = await plat.makeMouth(), end = ok => { if (tried !== now || me !== cur) return; if (!ok) sound('none'); tried = ok ? { done: 1, ask: 1, text: '念完了，听到了吗？' } : { done: 1, cls: 'bad', text: m ? '系统没有念出来。把浏览器整个退出，再打开试一次；还是不行，就换一个浏览器。' : '这个浏览器不会朗读，换 Safari 或 Chrome 打开。' }; draw(); };
    if (!m) return end(false); if (tried !== now) return; trial = m; m.onSaid = r => end(r.ok); m.onState(s => { if (s === 'idle') end(true); }); m.speak('能听到我说话吗？');
  }
  const answer = yes => { sound(yes ? 'yes' : 'no'); tried = { done: 1, text: yes ? '好，声音没问题。' : '声音念出来了，只是没传到你这里。看看音量是不是关着，声音是不是送去了蓝牙耳机，这个标签页有没有静音。' }; draw(); };
  const hearing = () => { const B = (t, f) => el('button', { type: 'button', textContent: t, onclick: f }), f = el('div', { className: 'f try' }, B('试听一句', listen)); if (tried) { const s = el('small', { className: tried.cls || '', textContent: tried.text }); s.setAttribute('role', 'status'); f.append(s, ...(tried.ask ? [B('听到了', () => answer(true)), B('没听到', () => answer(false))] : [])); } return f; };
  function talk(k) {
    const V = VOICES[cfg.voiceMode], F = [flip('听我说话', cfg.hear, v => { cfg.hear = v; if (!v) reset(); }, cfg.hear ? (V.vendor ? '' : '你跟旁边的人说话，它不接。没理你，就叫一声「导师」。') : '不开麦克风。写在图上就行，也可以打字。'), flip('念出回答', cfg.voiceOn, v => { cfg.voiceOn = v; }, cfg.voiceOn ? '' : '只在屏幕上显示文字。'), ...(cfg.voiceOn && !V.vendor ? [hearing()] : [])];
    if (usesKeys && k !== 'free') {
      F.push(field('什么时候问我', seg('什么时候问我', [['quiet', '我开口才问'], ['normal', '停笔时问'], ['more', '勤一点']], cfg.pace, v => { cfg.pace = v; apply(); }), cfg.pace === 'quiet' ? '不会自己开口问。说「问我一个」，或者圈住一块在圈里点一下，它才问。' : `打开时先看一遍，有就问。之后只在你停笔时开口，两次至少隔 ${PACE[cfg.pace].gap / 60000} 分钟。`),
        field('语音方式', select(Object.entries(VOICES).map(([i, x]) => [i, x.label]), cfg.voiceMode, change(v => { cfg.voiceMode = v; delete cfg.freeVoice; })), V.vendor && voiceBlocked(cfg) && !(V.relay && !cfg.relay) ? el('small', { className: 'bad', textContent: voiceBlocked(cfg) }) : V.note || (!V.vendor && !/^(gemini|openai)$/.test(k) ? plat.where === 'app' ? '主屏幕 App 里系统听写不可靠，先关掉了。想用说的，换成 Gemini 或 OpenAI 的语音。' : '听写用浏览器自带的语音识别，声音可能交给系统厂商处理。' : '')));
      if (V.vendor && V.vendor !== k) F.push(field(KINDS[V.vendor].label + ' key', text('password', keyOf(cfg, V.vendor), KINDS[V.vendor].keyHint, v => { v = cleanKey(v); if (v && wrongKey(V.vendor, v, cfg.bases[V.vendor])) { note = `这不像 ${KINDS[V.vendor].label} 的 key，没有保存，也没有发出去`; return draw(); } note = ''; putKey(cfg, V.vendor, v); apply(); reset(); draw(); }), note ? el('small', { className: 'bad', textContent: note }) : far(V.vendor) ? el('small', { className: 'bad', textContent: `会发到你以前给 ${KINDS[V.vendor].label} 填的地址 ${far(V.vendor)}，不是官方。要改，先在下面把“用哪家”换成它。` }) : el('small', {}, '只发给这一家。', link(KINDS[V.vendor].keyUrl))));
      if (V.relay) F.push(field('中转地址', text('url', cfg.relay, 'https://你的中转域名', change(v => { cfg.relay = cleanBase(v); }))));
    }
    const who = usesKeys ? `${k === 'free' ? '' : ' '}${whom(cfg, plat, VOICES)}` : '', what = `画面${cfg.hear ? '和你说的话' : ''}`;
    return [h3('实时对话'), el('p', { className: 'why', textContent: usesKeys && k !== 'free' ? `角上的对话按钮一开，它就看你的图${cfg.hear ? '、听你说' : ''}；一关，全部停下。开着时${what}会发给${who}。`
      : `角上的对话按钮一开，它先看一遍你的图；之后只在你${cfg.hear ? '说完话、' : ''}圈住一块点一下，或者正问着你、你写完停下来的时候再看。一关，全部停下。${usesKeys ? `开着时${what}会发给${who}。` : '这一版用你自己的 Claude 账号和额度，不需要 key。'}` }), el('p', { className: 'why' }, '它的话由 AI 生成，可能有错，仅供参考。', ...(usesKeys ? [el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', textContent: '内容会去哪，存了什么' })] : [])), ...F];
  }
  const keyFirst = usesKeys && cfg.brain !== 'free' && !keyOf(cfg, cfg.brain);      // 哪组在前，打开时定一次：填好 key 的那一刻不会上下对调
  /** 正按着、下拉正开着，就等一等再重画：不然手指下的开关、正在选的列表被换掉，这一下就白点了 */
  let down = false, late = 0; $('dSet').onpointerdown = () => { down = true; }; window.onpointerup = window.onpointercancel = () => { setTimeout(() => { down = false; }); };      // 拖到窗口外面才松手，事件不经过这张卡片
  const held = () => { try { return down || !!body.querySelector('select:open'); } catch { return down; } };      // 旧浏览器不认识 :open
  function draw() { clearTimeout(late); late = setTimeout(function f() { if (held()) late = setTimeout(f, 30); else paint(); }); }
  const named = e => e.labels?.[0]?.textContent || e.textContent;
  /** 重画时留住焦点和还没填完的字。先摘掉 onchange：浏览器移走有焦点的格子时会触发它，把半截地址存进去 */
  function paint() {
    if (cur !== me) return; const a = body.contains(document.activeElement) ? document.activeElement : null, tag = a?.tagName, n = a && named(a), row = e => e.closest('.f')?.firstChild.textContent, at = a && row(a), typed = a && '_was' in a && a.value !== a._was ? a.value : null, sel = typed !== null ? [a.selectionStart, a.selectionEnd] : 0; if (a) a.onchange = a.onblur = null; const hand = $('hands')?.open;
    render(); if (hand) $('hands').open = true; if (!a) return;
    const b = [...body.querySelectorAll(tag)].find(e => named(e) === n); if (!b) { const f = at && [...body.querySelectorAll('.f')].find(e => row(e) === at); if (f) { f.tabIndex = -1; f.focus({ preventScroll: true }); } return; }      // 原来那个没了（“去申请”“再试一次”）：留在同一行，键盘不用从头走
    if (typed !== null) b.value = typed; b.focus({ preventScroll: true }); if (sel) b.setSelectionRange(...sel);
  }
  function render() {
    const at = $('dSet').scrollTop, k = cfg.brain, T = talk(k), M = usesKeys ? model(k) : [];
    body.replaceChildren(...(keyFirst ? [...M, ...T] : [...T, ...M]), h3('画布'),          // 还没接模型时，先放要填的
      field('手指', seg('手指', [['auto', '自动'], ['draw', '也能画'], ['pan', '只移动']], cfg.finger, v => { cfg.finger = v; apply(); }), cfg.finger === 'auto' ? '用过 Pencil 之后，手指只移动画布。' : ''),
      field('工具环', seg('工具环', [['0', '左边'], ['1', '右边']], cfg.lefty ? '1' : '0', v => { cfg.lefty = v === '1'; side(); apply(); }), '按住圆心能拖到任何地方。'),
      field('纸面', seg('纸面', [['auto', '跟随系统'], ['light', '白'], ['dark', '黑']], cfg.theme, v => { cfg.theme = v; apply(); })),
      el('details', { id: 'hands' }, el('summary', { textContent: '手势' }), el('dl', { className: 'keys' }, ...[['双指张合', '放大、缩小，几乎没有尽头'], ['拖底部刻度', '一下跨很多倍'], ['圈住再点一下', '对话开着时，问的就是这一块'], ['双击', '钻进细节，再双击回来'], ['双指轻点', '撤销，三指是重做'], ['点工具环圆心', '换颜色和粗细'], ['按住圆心拖', '挪动工具环']].flatMap(([a, b]) => [el('dt', { textContent: a }), el('dd', { textContent: b })]))));
    if (plat.where === 'tab') body.append(h3('装成 App'), el('p', { className: 'why', textContent: '点浏览器的“分享”，选“添加到主屏幕”（没看到就先点“查看更多”），再从主屏幕打开：全屏，断网也能画，系统也不会因为久不打开就清掉画板。那边是空的，画板和 key 不会自动带过去：先在画板列表里备份，到那边导入。' }));
    if (keepLog) body.append(h3('操作日志'), flip('提供操作日志，帮忙改进', keepLog.on(), keepLog.set, keepLog.on() ? '不记录任何文字和内容：你画的图、写的字、说的话、和导师的对话、画板名、key，都不会记。只记动作，比如“画了 3 笔”“打开了对话”，还有用了多久、有没有报错、哪种设备和浏览器、从哪里打开；开着对话时，开没开听和念、每句话听到没有、说了多久、多久才回、是不是像在跟旁边的人说话，导师念没念出声（头一句记一次，变了再记）；试听时你点的是听到还是没听到。只用一个随机编号区分设备，不知道你是谁。留 30 天。关掉就不再记，以前记下的也删掉。' : '没有在记，以前记下的也会删掉。'));
    $('dSet').scrollTop = at;
  }
  if (keyOf(cfg, cfg.brain)) draft = '';
  if (cfg.brain === 'compat' && !cfg.bases.compat && keyOf(cfg, 'compat')) draft = keyOf(cfg, 'compat');      // 旧版没选平台时默认是通义
  render(); $('dSet').showModal(); if (!$('toast').hidden) $('dSet').append($('toast')); $('dSet').scrollTop = 0; if (usesKeys && !keyOf(cfg, cfg.brain)) body.querySelector('input[type=password]')?.focus();
}

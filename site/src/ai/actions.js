// 模型能做的事：工具定义 + 执行。诊断类工具只改 Tutor 里的记录。
// 导师说的话一律交给 host 写成屏幕上那一行字；图上只有指向：临时的圈、小青点、展示时的箭头。
import { ddAdd, ddSub } from '../dd.js';
import { Camera, screenBox } from '../camera.js';
import { KIND, Tutor } from './tutor.js';
import { Layer } from './layer.js';

const S = (description, x) => ({ type: 'string', description, ...x }), nodes = { type: 'array', items: { type: 'string' }, description: '节点编号，如 ["N3","N5"]' };
const T = (name, description, properties = {}, required = []) => ({ name, description, parameters: { type: 'object', properties, required } });
const GAP = T('gap', '私下记下一处漏洞，用户看不到。之后由程序决定要不要拿 ask 去问他。', {
  kind: { type: 'string', enum: Object.keys(KIND) }, nodes, labels: { type: 'array', items: { type: 'string' }, description: '这些节点上用户写的字，和 nodes 一一对应' },
  doubt: S('最有力的一条反驳：为什么这可能不算漏洞'), sure: { type: 'number', description: '反驳之后的把握，0 到 1' }, derivable: { type: 'boolean', description: '能否由图上内容和常识推出来' },
  answer: S('缺的那一步或正确的关系，两句以内、80 字以内说清'), keys: { type: 'array', items: { type: 'string' }, description: '答案里一说出来就等于泄底的词，2 到 5 个' }, ok: S('他说到什么程度就算想通'), ask: S('第一问，40 字以内，不含答案'), hint: S('换个角度的第二问，40 字以内，不含答案'),
}, ['kind', 'nodes', 'labels', 'doubt', 'sure', 'derivable', 'answer', 'keys', 'ok', 'ask', 'hint']);
const DROP = T('drop', '撤掉一条私下的记录。', { gap: S('编号，如 G2'), why: { type: 'string', enum: ['filled', 'mistaken'], description: 'filled：用户自己补上了；mistaken：判断站不住' } }, ['gap', 'why']);
/** 他现在想到哪了 */
export const VERDICT = { working: '还在写、还在想', got: '想通了', partial: '说对了一部分', off: '走偏了', stuck: '卡住了', show: '要你直接展示', skip: '要先放下', other: '在画别的' };
const JUDGE = T('judge', '判断他对正在问的问题想到哪一步了。', { verdict: { type: 'string', enum: Object.keys(VERDICT), description: Object.entries(VERDICT).map(e => e.join('：')).join('；') }, say: S('对他说的一句话，40 字以内，不能含答案（working / got / partial / off 时填）。show 时填两句以内的讲解，80 字以内，接上他写的'), next: S('partial / off 时换个角度再问的一句，不含答案'), command: { type: 'boolean', description: '附了“最后写的几笔”那张小图，而且那几笔整个只是写给你的口令（“展示”“放下”“？”“不知道”），不是导图的内容，才填 true' } }, ['verdict']);
const POINT = T('point', '临时圈出节点，几秒后消失。边说边指的时候用。', { nodes }, ['nodes']), GO = T('go', '把画面移到某个节点或视图。只在用户要求看某处时用。', { target: S('节点编号 N3 或视图编号 V2') }, ['target']);
/** 题号：语音模型的工具调用可能晚到，对不上就不作数 */
const Q = { q: S('正在问的那一题的题号，如 G3。背景信息里有') };
const CHECK = T('check', '用户试着回答正在问的问题之后调用。对不对由程序看图判断，返回要对他说的话。', { ...Q, said: S('他刚才怎么答的，照他的原话') }, ['said']), HINT = T('hint', '他说想不出来、要提示时调用。返回要对他说的话。', Q), SAY_IT = T('tell', '他要你直接展示、直接讲，或说没学过时调用。返回要对他说的话。', Q), PARK = T('park', '他说先放下、跳过、不想想这个时调用。', Q), NEXT = T('next', '用户想被问一个问题，或问图有没有问题时调用。程序会仔细看一遍图，返回要问的话。');

export const TOOLSET = { look: [GAP, DROP], guide: [GAP, DROP], read: [JUDGE], check: [JUDGE, POINT], reply: [GAP, DROP, JUDGE, POINT, GO], live: [NEXT, CHECK, HINT, SAY_IT, PARK, POINT, GO] };      // 语音模型不判断对错，也不自己编讲解：它不知道答案。有一问开着时不做后台诊断，所以 look 不带 judge
TOOLSET.delegate = TOOLSET.reply;

const clip = (s, n) => { s = String(s ?? '').trim(); return [...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s; };
/** 该给数组、却写成一整串的：["甲","乙"]、[甲, 乙]、甲、乙。分出来的个数对得上才用 */
const listed = (s, n) => { const L = String(s ?? '').trim().replace(/^\[|\]$/g, '').split(/\s*[,，、]\s*/).map(x => x.replace(/^["'“「]+|["'”」]+$/g, '').trim()).filter(Boolean); return L.length === n ? L : []; };
const TURN = '用你自己的话写到图上吧。';
/** 画面飞到 t 之后停在哪，和 main.js 的 flyTo 一致。圈和箭头按这时的画面画：按起飞前的比例画，落地时会粗得看不清 */
export const landing = (t, c) => Camera.fit(t, Math.max(t.hw * 2, 420 * t.s), Math.max(t.hh * 2, 320 * t.s), c.w, c.h, 0.62, 1.5 / t.s);

export class Actions {
  /** host: { board, cam, layer, perc, fly(节点或视图), changed(), asked(gap, 文字, 前一句), offer(gap, 前一句), said(文字), solved(gap, 文字) } */
  constructor(host) { this.h = host; this.tutor = new Tutor(); this.acts = 0; }      // acts：做成了几件用户看得到、听得到的事

  /** 记录认的是笔画，不是编号：重新打开后仍能找到对应节点 */
  nodeOf(ref) {
    const P = this.h.perc.analyse(), v = new Map(); for (const id of ref.objs) { const l = P.label.get(id); if (l) v.set(l, (v.get(l) || 0) + 1); }
    const best = [...v].sort((a, b) => b[1] - a[1])[0]; return best ? P.nodes.get(best[0]) : null;
  }
  where(g) { return g.nodes.map(r => this.nodeOf(r)).filter(Boolean); }
  /** 所指的地方是否就在用户眼前，而且看得清 */
  visible(g) { const N = this.where(g), V = new Set(this.h.perc.visibleNodes().map(n => n.id)); return N.length === g.nodes.length && N.every(n => V.has(n.id)); }
  forPrompt() { return this.tutor.gaps.slice(-20).map(g => ({ ...g, now: this.tutor.text(g), at: this.where(g).map(n => n.id) })); }

  /** 执行一次工具调用，返回给模型的结果。cx: {left 还能记几条, heard 用户说过的话}，被拦下的泄底会记在 cx.leak */
  run({ name, args = {} }, cx = { left: 5 }) {
    const P = this.h.perc.analyse(), L = this.h.layer, K = this.tutor, a = args || {}, cur = K.open;
    const pick = ids => [ids].flat().filter(Boolean).flatMap(i => { i = String(i).trim().toUpperCase(); return i.match(/\b[NV]\d+\b/g) || [i]; }).filter((x, i, A) => A.indexOf(x) === i);      // 有的模型把编号写成一整串："[N5, N2]"
    const get = ids => { const l = pick(ids), bad = l.filter(i => !P.nodes.has(i)); return bad.length || !l.length ? { err: `没有节点 ${bad.join('、') || '（空）'}。现有节点：${[...P.nodes.keys()].slice(0, 60).join('、') || '无'}` } : { ns: l.map(i => P.nodes.get(i)) }; };
    if (name === 'gap') {
      if (cx.left <= 0) return '这一轮记得够多了'; const { ns, err } = get(a.nodes); if (err) return err; const N = ns.slice(0, 2); if (N.length < 2 && /^(wrong|leap|apart|vague)$/.test(a.kind)) return '这一类需要两个节点';
      const refs = { key: N.map(n => n.id).sort().join(), nodes: N.map(n => ({ objs: n.objs.slice(0, 40).map(o => o.id) })) }, lb = Array.isArray(a.labels) ? a.labels : listed(a.labels, N.length), r = K.add(a, refs, N.map((n, i) => lb[i] || n.objs.find(o => o.text)?.text || ''));
      if (r.err) return r.err; cx.left--; this.h.changed(); return `已私下记为 ${r.gap.id}`;
    }
    if (name === 'drop') { const g = K.get(a.gap); if (!g) return '没有这条记录'; const was = K.drop(g, a.why); this._clear(g); this.h.changed(); if (was === 'open') { this.acts++; this.h.solved(g, a.why === 'filled' ? '这一步你已经补上了。' : '刚才那一问是我看错了，不用管它。'); } return '已撤掉'; }
    if (/^(judge|hint|tell|park)$/.test(name) && !cur) return '现在没有正在问的问题';
    if (a.q && String(a.q).trim().toUpperCase() !== cur?.id) return '这一问已经结束了，不用再说';
    if (name === 'judge') return this.judge(cur, a, cx);
    if (name === 'hint') return this._told(this.hint(cur)); if (name === 'tell') return this._told(cur.rung >= 3 ? this.tutor.text(cur) : this.tell(cur)); if (name === 'park') { this.skip(cur); return '已经先放下了，不用再提'; }
    if (name === 'point') { const { ns, err } = get(a.nodes); if (err) return err; this.acts++; this.ring(ns.slice(0, 6), 7000); return '已圈出，几秒后消失'; }
    if (name === 'go') { const id = pick(a.target)[0], t = P.nodes.get(id) || P.frames.find(f => f.id === id); if (!t) return `找不到 ${id}`; this.acts++; this.h.fly(t); return '画面已移过去'; }
    return `没有名为 ${name} 的工具`;
  }
  _told(text) { return text ? `屏幕上已经写出这句话，照原话说给他：${text}` : '不用说什么'; }
  ring(N, ttl, cam = this.h.cam) { const L = this.h.layer; L.clear(m => m.kind === 'point'); if (N.length) L.add({ kind: 'point', ttl, parts: Layer.seq(N.map(n => L.ring(n, L.scaleFor(n, cam)))) }); }
  _clear(g) { this.h.layer.clear(m => m.gap === g.id); }
  /** 所指的内容已经擦掉：这一问没了着落，图上的指向一起撤掉 */
  forget(g) { this.tutor.drop(g); this._clear(g); this.h.layer.clear(m => m.kind === 'point'); this.h.changed(); }

  /* ---------- 问、提示、征询、展示 ---------- */
  /** 开口问。asked：用户自己要求的，不在眼前时才把画面移过去。原来开着的那一问让位 */
  /** go：不在眼前就把画面移过去 */
  ask(g, { asked = false, go = asked } = {}) { const was = this.tutor.open; if (was && was !== g) this._clear(was); this.tutor.start(g, asked); return this.show(g, { cam: go ? this.bring(g) : undefined }); }
  /** 不在眼前就把画面移过去。返回移过去以后的画面 */
  bring(g) { const N = this.where(g), c = this.h.cam; if (!N.length || this.visible(g)) return c; const t = this.hull(N); this.h.fly(t); return landing(t, c); }
  /** 说出当前这一级的话，并在图上指给他看。pre：先回应他刚才写的，再接这一句 */
  show(g, { pre = '', cam = this.h.cam } = {}) {
    const N = this.where(g); if (!N.length) { this.forget(g); this.h.said('这一问说的内容已经擦掉了，先不问了。'); return ''; } this.acts++;
    const told = g.rung >= 3, text = this.tutor.text(g) + (told ? '\n' + TURN : ''); this._clear(g); told ? this.demo(g, N, cam) : this.point(g, cam); this.spots(); this.h.changed(); this.h.asked(g, text, pre); return [pre, text].filter(Boolean).join(' ').replace('\n', ' ');
  }
  /** 圈出这一问说的是哪里。读完题还留一会儿：字在屏幕下面，全靠它连到图上。他一动笔就让开 */
  point(g, cam = this.h.cam, ms = Math.max(12e3, 7000 + 250 * this.tutor.text(g).length)) { this.ring(this.where(g), ms, cam); }
  /** 讲过的那一处，点它的小点再看一遍 */
  recall(g) { const N = this.where(g); if (!N.length) return this.forget(g); const cam = this.bring(g); this._clear(g); this.demo(g, N, cam, 12e3 + 250 * g.answer.length); this.spots(); this.h.said(g.answer); }
  /** 展示：圈出这一头，画一条线过去，再圈出那一头。留到这一问了结 */
  demo(g, N, cam = this.h.cam, ttl) { const L = this.h.layer, [a, b] = N, far = b && this._far(a, b), s = L.scaleFor(a, cam), P = [L.ring(a, s)]; if (b && !far) P.push(...L.arrow(a, b, Math.max(s, L.scaleFor(b, cam))), L.ring(b, L.scaleFor(b, cam))); L.clear(m => m.kind === 'point'); L.add({ gap: g.id, kind: 'demo', ttl, parts: Layer.seq(P) }); }
  /** 问过、没了结的地方在图上留个记号：先放下的是小问号，点一下接着想；讲过的是小点，点一下再看一遍。正在问的不用记号，字就在屏幕上 */
  spots() {
    const L = this.h.layer, seat = new Map(); L.clear(m => m.kind === 'spot');
    for (const g of this.tutor.gaps) {
      const told = g.state === 'closed' && g.by === 'told'; if (g.state !== 'parked' && !told) continue; const [a, b] = this.where(g); if (!a) continue; const n = b && !this._far(a, b) ? b : this._deep(a, b), i = seat.get(n.id) || 0; seat.set(n.id, i + 1);
      const [x, xl] = ddAdd(n.x, n.xl, n.hw), [y, yl] = ddAdd(n.y, n.yl, -n.hh); L.add({ gap: g.id, kind: 'spot', told, p: { x, xl, y, yl, i }, parts: [] });
    }
  }
  _deep(a, b) { return b && b.s < a.s ? b : a; }

  /** 他想到哪了 → 下一步。没想到更窄的问法时不替他决定：问他要展示还是先放下 */
  judge(g, { verdict, say, next, command }, cx = {}) {
    const K = this.tutor, heard = cx.heard; if (!VERDICT[verdict]) return 'verdict 只能是 ' + Object.keys(VERDICT).join(' / '); cx.verdict = verdict; if (command === true && cx.cmd && /^(show|skip|stuck)$/.test(verdict)) this.wipe(cx.cmd, cx.more);      // 只有要展示、要放下、写“？”“不知道”才是口令：判他在作答或在画图，就一笔不擦
   
    if (verdict === 'show' && cx.talk && !cx.want) { say = clip(say, 80); if (say && !K.spills(say, g, heard)) { cx.quiet = true; cx.nudge = say; return '好'; } verdict = 'stuck'; }      // 他没开口要，模型却说“他要你讲”：那句话不泄底就当回答念，问题还开着；泄底就换成提示
    if (verdict === 'working' || verdict === 'other') { cx.quiet = true; say = clip(say, 64); if ((verdict === 'working' || cx.talk) && !K.spills(say, g, heard)) cx.nudge = say; return '好，不出声，接着看他写'; }
    // 讲这一处时，别把另一处还没问的答案顺带说了：改用记下的那句
    if (verdict === 'show' && say && K.gaps.some(o => o !== g && /^(held|open|parked)$/.test(o.state) && K.leaks(String(say), o, g.labels.join('|') + '|' + heard, true))) say = '';
    if (verdict === 'show') return this._told(this.tell(g, say)); if (verdict === 'skip') { this.skip(g); return '已经先放下了'; } if (verdict === 'stuck') return this._told(this.hint(g));
    say = clip(say, 80); const r = K.judge(g, verdict, next, heard); if (K.spills(say, g, heard)) say = '';
    if (r === 'got') { say ||= '这一步想通了。'; this._clear(g); this.spots(); this.ring(this.where(g), 2500); this.acts++; this.h.changed(); this.h.solved(g, say); return '已记为想通'; }
    if (r === 'offer' && cx.spent?.()) { if (say) { this.acts++; this.h.nudge(say); } cx.quiet = !!say; return '好，不出声，接着看他写'; }      // 同一问征询过两次就不再追着问：只回应他写的，之后由 Watch 先放下
    if (r === 'offer') return this._told(this.offer(g, say)); if (r === 'told') { cx.quiet = true; cx.nudge = say; return '好，不出声，接着看他写'; }      // 已经展示过，正照着自己写：写到一半不打断，更不重放答案
    return this._told(this.show(g, { pre: say }));
  }
  hint(g) { const r = this.tutor.step(g); return r === 'step' ? this.show(g) : r === 'offer' ? this.offer(g) : ''; }
  /** 展示。text：接着他的话讲的一两句，没有就用记下的答案 */
  tell(g, text) { this.tutor.tell(g, text); return this.show(g); }
  offer(g, pre = '') { this.acts++; return this.h.offer(g, pre) || ''; }
  skip(g) { this.acts++; this.park(g); this.h.said('好，先放下。'); }
  /** silent：他没说要放下，只是没回应 */
  park(g, silent) { this.tutor.park(g, silent); this._clear(g); this.h.layer.clear(m => m.kind === 'point'); this.spots(); this.h.changed(); }
  resume(g) { return this.ask(g, { asked: true }); }
  /** 擦掉写给导师的口令：只擦他最后一口气写的那几笔，能撤销。more：读图时他又写的。紧挨着口令的，多半是同一串字还没写完（“展示”→“展示层”），那就一笔都不擦 */
  wipe(ids, more = []) {
    const M = this.h.board.map, at = I => I.map(i => M.get(i)).filter(Boolean), box = o => screenBox(o, this.h.cam), L = at(ids); if (!L.length || L.length < ids.length) return false;
    const B = L.map(box), m = Math.max(24, Math.max(...B.map(b => b[3])) - Math.min(...B.map(b => b[1]))); if (at(more.filter(i => !ids.includes(i))).map(box).some(a => B.some(b => a[0] < b[2] + m && a[2] > b[0] - m && a[1] < b[3] + m && a[3] > b[1] - m))) return false;
    this.wiping = true; try { this.h.board.do({ del: L }); } finally { this.wiping = false; } return true;
  }

  /** 这几笔是不是写在这一问旁边：多半是在回答它 */
  near(g, ids) {
    const N = this.where(g), O = [...ids].map(i => this.h.board.map.get(i)).filter(Boolean), h = N.length && this.hull(N);
    return N.concat(h || []).some(n => { const c = new Camera({ ...n, z: 1 / n.s, w: 0, h: 0 }), w = n.hw / n.s + 320, t = n.hh / n.s + 320; return O.some(o => { const b = screenBox(o, c); return b[2] > -w && b[0] < w && b[3] > -t && b[1] < t; }); });
  }
  /** 不在同一比例层，或隔得太远：指向只落在其中一个节点上 */
  _far(a, b) { const s = Math.max(a.s, b.s); return s / Math.min(a.s, b.s) > 6 || Math.hypot(ddSub(a.x, a.xl, b.x, b.xl), ddSub(a.y, a.yl, b.y, b.yl)) / s > 2600; }
  /** 同时看见两个节点的范围 */
  hull([a, b]) {
    if (!b || this._far(a, b)) return this._deep(a, b); const z = 1 / a.s, c = new Camera({ ...a, z, w: 0, h: 0 }), x = c.sx(b.x, b.xl), y = c.sy(b.y, b.yl), lo = (n, d, h) => Math.min(-a[h] * z, d - n[h] * z), hi = (n, d, h) => Math.max(a[h] * z, d + n[h] * z);
    const x0 = lo(b, x, 'hw'), x1 = hi(b, x, 'hw'), y0 = lo(b, y, 'hh'), y1 = hi(b, y, 'hh'); return { ...c.world((x0 + x1) / 2, (y0 + y1) / 2), hw: (x1 - x0) / 2 * a.s, hh: (y1 - y0) / 2 * a.s, s: a.s };
  }
}

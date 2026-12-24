// OpenAI Realtime（gpt-realtime-2.1 / -mini）：浏览器用用户自己的 key 直连 WebSocket，不需要服务器。
// 语音进、语音出，能直接调工具；画面作为对话条目送入。同一时刻只能有一个 response 写入对话。
import { Speaker } from '../audio.js';
import { ProviderError } from '../errors.js';
import { encodeJpeg } from '../image.js';

const RATE = 24000;          // 接口只收、只发 24 kHz PCM16
const KEEP_IMAGES = 3;       // 旧图每次回答都会重新计费，只留最近几张
const KEEP_FACTS = 3;        // 背景信息同理：结构说明每次都是全量，旧的没有用
const LOOK_GAP = 1000;       // 同一张图两次发送的最小间隔
const QUIET = 'q_';          // 带这个前缀的事件是“尽力而为”，失败不打扰用户

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** OpenAI 的错误对象 → ProviderError。错误码没有公开的完整清单，所以按关键词归类；fatal 表示重连也没用 */
export function apiError(err, key) {
  const { type = '', code = '', message = '' } = err || {}, s = `${type} ${code} ${message}`, msg = (key ? String(message).replaceAll(key, '***') : String(message)) || code || type;
  const make = (c, hint, fatal) => Object.assign(new ProviderError(c, msg, hint), { fatal });
  if (/api.?key|authenti|unauthori|permission|forbidden/i.test(s)) return make('auth', 'OpenAI API key 无效或没有权限', true);
  if (/insufficient_quota|billing|exceeded your current quota/i.test(s)) return make('quota', 'OpenAI 账户额度用完了', true);
  if (/rate.?limit/i.test(s)) return make('quota', '请求太频繁，稍等一会儿再说', false);
  if (/server_error|internal|overloaded|unavailable/i.test(s)) return make('server', 'OpenAI 服务端出错，请再试一次', false);
  return make('config', `OpenAI 拒绝了请求：${msg || '未说明原因'}`, false);
}

/** 会话的共同部分：状态去重、断线重连、对话记录。子类实现 open()（就绪后 resolve）和 close() */
export class Resilient {
  constructor(cfg, hooks) { this.key = (cfg.key || '').trim(); this.hooks = hooks; this.state = ''; this.closed = false; this.fails = 0; this.since = 0; this.log = []; this.facts = []; }
  /** 带换行或中文的 key 放进子协议、请求头会让浏览器直接抛错，有的浏览器还把 key 原文写在报错里，所以先查格式 */
  checkKey() {
    if (!this.key) throw new ProviderError('auth', 'missing key', '还没有填写 OpenAI API key');
    if (!/^[\w.~+-]+$/.test(this.key)) throw new ProviderError('auth', 'malformed key', 'API key 格式不对：里面有空格、换行或其他多余的字符');
  }
  set(s) { if (s !== this.state) { this.state = s; this.hooks.onState?.(s); } }
  /** 断线后重新开会话。连续失败 3 次，或错误本身无法靠重连解决，才放弃 */
  async lost(err) {
    if (this.closed) return;
    this.fails = Date.now() - this.since < 10000 ? this.fails + 1 : 0;   // 刚连上就断也算失败，否则会无限循环
    for (;;) {
      if (err.fatal || this.fails >= 3) { this.hooks.onError?.(err); return this.close(); }
      this.set('connecting'); await sleep(500 * 3 ** this.fails);
      if (this.closed) return;
      try { await this.open(); return; } catch (e) { if (this.closed) return; err = e; this.fails++; }
    }
  }
}

/* ---------- 音频编码 ---------- */
export function toB64(pcm) {
  const u = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(b64) {
  const s = atob(b64), u = new Uint8Array(s.length & ~1); for (let i = 0; i < u.length; i++) u[i] = s.charCodeAt(i);
  return new Int16Array(u.buffer);
}
/** 流式重采样。三角核：升采样时等于线性插值，降采样时核随比例变宽，兼作低通；跨块连续 */
export function resampler(from, to) {
  if (from === to) return x => x;
  const step = from / to, w = Math.max(1, step); let tail = new Int16Array(0), t = 0;
  return x => {
    const b = new Int16Array(tail.length + x.length); b.set(tail); b.set(x, tail.length);
    const out = new Int16Array(Math.max(0, Math.floor((b.length - 1 - w - t) / step) + 1));
    for (let i = 0; i < out.length; i++, t += step) {
      let s = 0, k = 0;
      for (let n = Math.max(0, Math.ceil(t - w)); n <= t + w; n++) { const g = 1 - Math.abs(n - t) / w; s += b[n] * g; k += g; }
      out[i] = Math.round(s / k);
    }
    const cut = Math.max(0, Math.floor(t - w)); tail = b.slice(cut); t -= cut;
    return out;
  };
}

/* ---------- 不出声的出口 ---------- */
// 语音模型被触发后总要“回答点什么”。给它一个什么也不做的工具，自言自语和落笔之后才能真正保持安静。
const WAIT = {
  name: 'wait_for_user', parameters: { type: 'object', properties: {}, required: [] },
  description: '不出声，继续听。两种情况调用：一、用户在自言自语、边想边念，或只是背景声，没有在问你；二、工具已经成功，而你该说的刚才已经说过。',
};
const MANNERS = `【什么时候不出声】
用户没有在跟你说话时，调用 wait_for_user，不要用“嗯”“我在听”“你慢慢想”之类的话填空。
工具返回了要你说给他听的话，就照着说。落笔类工具成功以后，如果刚才已经说过要点，也调用 wait_for_user，不要复述你画了什么、写了什么。`;

/** 编排层也用 say() 让模型念指定的话，以这个前缀开头。那不是用户说的，不能记到用户名下 */
export const SYS = '（系统）';

export class OpenAIRealtime extends Resilient {
  // 能边放音边听、随时可打断，但一次只有一方在说，所以 duplex 如实写 false
  static caps = { duplex: false, tools: true, textIn: true, images: true, sampleRate: RATE };

  constructor(cfg, hooks, deps = {}) {
    super(cfg, hooks);
    Object.assign(this, { caps: OpenAIRealtime.caps, base: cfg.base || 'https://api.openai.com', model: cfg.model || 'gpt-realtime-2.1', voice: cfg.voice || 'marin', lang: cfg.lang || 'zh-CN' });
    this.Speaker = deps.Speaker || Speaker; this.WebSocket = deps.WebSocket || globalThis.WebSocket;
    this.ws = null; this.ready = false; this.muted = false; this.want = false; this.n = 0; this.pushed = 0; this.views = new Map(); this.looking = Promise.resolve();
    this.reset();
  }
  /** 只属于一条连接的状态。pushed 不在内：断线时播放器里可能还有旧声音，新的一句排在它后面 */
  reset() { this.turn = null; this.creating = null; this.abort = false; this.talking = false; this.audio = []; this.line = null; this.user = new Map(); }

  async connect({ system, tools = [], mic = null }) {
    this.checkKey();
    this.system = system; this.tools = tools; this.epoch = 0; this.jobs = 0;
    this.speaker = new this.Speaker({ rate: RATE }); this.speaker.onState(() => this.refresh());
    this.set('connecting');
    try { await this.open(); } catch (e) { this.close(); throw e; }
    this.setMic(mic);
  }

  config() {
    const lang = this.lang.toLowerCase().split('-')[0];
    return {
      type: 'realtime', output_modalities: [this.muted ? 'text' : 'audio'], instructions: `${this.system}\n\n${MANNERS}`,
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: RATE }, noise_reduction: { type: 'far_field' },
          transcription: { model: 'gpt-live-transcribe', languages: [...new Set([lang, 'en'])] },
          // 边画边想的人停顿很长：low 按语义判断是否说完，最多等 8 秒
          turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
        },
        output: { format: { type: 'audio/pcm', rate: RATE }, voice: this.voice },
      },
      tools: [...this.tools, WAIT].map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters })),
      tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort: 'low' },
      // 每次回答都会为整段对话重新计费，给对话长度封顶
      truncation: { type: 'retention_ratio', retention_ratio: 0.7, token_limits: { post_instructions: 24000 } },
    };
  }

  open() {
    return new Promise((resolve, reject) => {
      let url, ws, last = null, hush;
      try { url = new URL(this.base.replace(/^http/, 'ws').replace(/\/(v1\/?)?$/, '') + '/v1/realtime'); url.searchParams.set('model', this.model); } catch { return reject(new ProviderError('config', 'bad base url', '接口地址格式不对')); }
      // 用户自己填的地址不一定接得了 WebSocket，被拒和断网、key 不对在浏览器里都长一个样
      const miss = /(^|\.)api\.openai\.com$/.test(url.hostname) ? '连不上 OpenAI：检查网络，以及 API key 是否有效' : `连不上 ${url.host}：检查网络和 API key。它也可能不支持实时语音，那就把语音方式改成“流式”`;
      // 浏览器抛出的原始报错会带上子协议原文（里面就是 key），不能往外传
      try { ws = new this.WebSocket(url.href, ['realtime', 'openai-insecure-api-key.' + this.key]); } catch { return reject(new ProviderError('config', 'cannot open websocket', '浏览器不允许连接这个地址：网页是 https 时，接口地址也必须是 https')); }
      this.ws = ws; this.ready = false; this.reset();
      const settle = this.settle = e => { clearTimeout(timer); if (this.ws === ws) this.ws = null; reject(e); ws.close(); };
      const timer = setTimeout(() => settle(new ProviderError('network', 'timeout', miss)), 15000);
      ws.onmessage = m => {
        if (this.ws !== ws) return;
        let e; try { e = JSON.parse(m.data); } catch { return; }
        if (e.type === 'error') last = apiError(e.error, this.key);
        if (this.ready) return this.on(e);
        if (e.type === 'session.created') { hush = this.muted; ws.send(JSON.stringify({ type: 'session.update', session: this.config() })); }
        else if (e.type === 'session.updated') { clearTimeout(timer); this.ready = true; this.since = Date.now(); if (hush !== this.muted) this.setMuted(this.muted); this.restore(); this.refresh(); resolve(); }   // 握手途中切换过静音：补发
        else if (e.type === 'error') settle(last);
      };
      ws.onclose = ev => {
        clearTimeout(timer); if (this.ws !== ws) return;
        const was = this.ready; this.ws = null; this.ready = false;
        // 握手被拒时浏览器只给 1006，分不清是断网还是 key 不对；有文字原因或先收到过错误就用它
        const err = last?.fatal ? last : ev.reason ? apiError({ message: ev.reason }, this.key) : new ProviderError(was ? 'closed' : 'network', `websocket closed ${ev.code}`, was ? '和 OpenAI 的连接断了' : miss);
        if (!was) return reject(err);
        // 答到一半断了，接上以后继续答。已叫停的不算；工具还没跑完的等结果出来再答（见 call）
        if ((this.creating && !this.abort) || (this.turn?.active && !this.turn.dead && !this.jobs)) this.want = true;
        for (const [id, t] of this.user) { this.note('用户', t); this.hooks.onUser?.('', { id, done: true }); }   // 没等到终稿的话也要收尾
        this.user.clear(); this.endLine(true); this.lost(err);
      };
    });
  }
  /** 发事件并返回 event_id；quiet 的事件失败了也无所谓 */
  send(ev, quiet) { if (!this.ready) return null; const event_id = (quiet ? QUIET : 'e_') + ++this.n; this.ws.send(JSON.stringify({ event_id, ...ev })); return event_id; }
  item(item) { return this.send({ type: 'conversation.item.create', item }); }
  drop(id) { this.send({ type: 'conversation.item.delete', item_id: id }, true); }
  message(role, content, id) { return this.item({ ...(id && { id }), type: 'message', role, content: typeof content === 'string' ? [{ type: 'input_text', text: content }] : content }); }

  /** 服务器不能恢复会话：把对话摘要、背景信息和画面交给新会话 */
  restore() {
    if (this.log.length) this.message('system', '（连接刚才中断过，现在接上了。以下是中断前的对话，接着聊，不要重新打招呼，也不要重复已经做过的事）\n' + this.log.map(l => `${l.who}：${l.text}`).join('\n'));
    const facts = this.facts; this.facts = []; for (const f of facts) this.context(f.text);
    for (const v of this.views.values()) if (v.url) this.place(v);
    if (this.want) this.respond();
  }
  note(who, text) { text = text.trim(); if (!text) return; this.log.push({ who, text: text.slice(0, 500) }); if (this.log.length > 30) this.log.shift(); }

  /* ---------- 服务器事件 ---------- */
  on(e) {
    const live = e.response_id && e.response_id === this.turn?.id && !this.turn.dead;
    switch (e.type) {
      case 'input_audio_buffer.speech_started': this.talking = true; this.cut(); break;
      case 'input_audio_buffer.speech_stopped': this.talking = false; break;
      case 'conversation.item.input_audio_transcription.delta': if (e.delta) { this.user.set(e.item_id, (this.user.get(e.item_id) || '') + e.delta); this.hooks.onUser?.(e.delta, { id: e.item_id, done: false }); } break;
      case 'conversation.item.input_audio_transcription.completed': {
        // 终稿可能与逐字稿略有出入；接口只传增量，所以只补上缺的尾巴
        const got = this.user.get(e.item_id) || '', all = e.transcript || got; this.user.delete(e.item_id); this.note('用户', all);
        this.hooks.onUser?.(all.startsWith(got) ? all.slice(got.length) : '', { id: e.item_id, done: true }); break;
      }
      case 'conversation.item.input_audio_transcription.failed': this.user.delete(e.item_id); this.hooks.onUser?.('', { id: e.item_id, done: true }); break;

      case 'response.created':
        this.creating = null; this.turn = { id: e.response.id, active: true, dead: false, calls: new Map(), epoch: this.epoch, ws: this.ws };
        if (this.abort) { this.abort = false; this.cancel(); }
        break;
      case 'response.output_audio.delta': if (live && !this.muted) this.play(e); break;
      case 'response.output_audio.done': { const a = this.audio.find(a => a.id === e.item_id); if (a) a.done = true; break; }
      case 'response.output_audio_transcript.delta': case 'response.output_text.delta': if (live) this.write(e.item_id, e.delta); break;
      case 'response.output_audio_transcript.done': case 'response.output_text.done': if (live) this.endLine(true); break;
      case 'response.output_item.done': if (e.item.type === 'function_call' && e.response_id === this.turn?.id) this.call(this.turn, e.item); break;
      case 'response.done': this.finish(e.response); break;
      case 'error': this.fault(e.error || {}); break;
    }
    this.refresh();
  }
  fault(er) {
    if (er.event_id?.startsWith(QUIET)) return;
    if (this.creating && (!er.event_id || er.event_id === this.creating)) { this.creating = null; this.abort = false; }
    if (/active.?response/i.test(`${er.code} ${er.message}`)) { if (this.asked === this.epoch) this.want = true; return; }        // VAD 恰好抢先自动回答了：等那个回答结束再补发；其间按过停止就算了
    if (/session_expired|maximum duration/i.test(`${er.code} ${er.message}`)) return;   // 60 分钟上限，随后会断开并自动重连
    this.report(apiError(er, this.key)); if (this.want) this.respond();                 // 失败的是上一问：后面排着的那一问还要答
  }
  report(err) { this.hooks.onError?.(err); if (err.fatal) this.close(); }

  refresh() {
    if (this.closed) return;
    this.set(!this.ready ? 'connecting' : this.speaker.playing ? 'speaking' : this.talking ? 'listening' : this.turn?.active || this.creating || this.jobs ? 'thinking' : 'listening');
  }

  /* ---------- 说 ---------- */
  write(id, delta) { if (this.line?.id !== id) { this.endLine(true); this.line = { id, text: '' }; } this.line.text += delta; this.hooks.onText?.(delta, { id, done: false }); }
  /** 结束当前这段字幕。被打断的那段由 onInterrupted 收尾，不再发 done */
  endLine(whole) { const l = this.line; if (!l) return; this.line = null; this.note('你', whole ? l.text : l.text + '（说到一半被打断）'); if (whole) this.hooks.onText?.('', { id: l.id, done: true }); }
  play(e) {
    const pcm = fromB64(e.delta), heard = this.speaker.playedMs; let a = this.audio[this.audio.length - 1]; const same = a?.id === e.item_id && a.part === e.content_index;
    // Speaker 放空之后 playedMs 从零重新计：队列跟着归零，还没说完的那条把已放完的长度记进 past
    if (!this.speaker.playing) { this.pushed = 0; this.audio = same ? [Object.assign(a, { from: 0, past: a.ms })] : []; }
    else if (!same) this.audio = this.audio.filter(x => x.from + x.ms - x.past > heard);
    if (!same) this.audio.push(a = { id: e.item_id, part: e.content_index, from: this.pushed, past: 0, ms: 0, done: false });
    const ms = pcm.length * 1000 / RATE; a.ms += ms; this.pushed += ms; this.speaker.push(pcm);
  }
  silence() { this.speaker.flush(); this.audio = []; this.pushed = 0; }
  /** 打断：停止播放，并把没听到的部分从服务器的对话里截掉，否则模型以为自己说过 */
  cut() {
    const heard = this.speaker.playedMs, spoken = this.speaker.playing || this.line?.text;
    for (const a of this.audio) {
      const ms = Math.floor(a.past + Math.max(0, Math.min(a.ms - a.past, heard - a.from)));   // 超过实际长度服务器会报错
      if (!a.done || a.ms - ms > 100) this.send({ type: 'conversation.item.truncate', item_id: a.id, content_index: a.part, audio_end_ms: ms }, true);
    }
    this.silence(); if (this.turn?.active) this.turn.dead = true;   // 已经在路上的音频和字幕一律丢弃
    this.endLine(false); if (spoken) this.hooks.onInterrupted?.();
  }
  /** 主动叫停（打字或按停止）。用户开口时服务器会自己取消，不走这里 */
  cancel() {
    if (this.creating) this.abort = true;                            // 请求已发出但还没有编号，等 created 再取消
    if (this.turn?.active && !this.turn.dead) this.send({ type: 'response.cancel', response_id: this.turn.id }, true);
    this.cut();
  }
  respond() { if (this.turn?.active || this.creating || !this.ready) this.want = true; else { this.want = false; this.asked = this.epoch; this.creating = this.send({ type: 'response.create' }); } }

  /* ---------- 工具 ---------- */
  /** output_item.done 和 response.done 都会带上同一个调用，只执行一次 */
  call(turn, { call_id, name, arguments: raw, status }) {
    if (turn.calls.has(call_id)) return;
    const reply = output => this.item({ type: 'function_call_output', call_id, output });
    if (name === WAIT.name) { turn.calls.set(call_id, null); turn.wait = true; reply(''); return; }
    if (turn.dead) { turn.calls.set(call_id, null); reply('被打断了，没有执行'); return; }
    let args; try { args = JSON.parse(raw || '{}'); } catch { /* 下面处理 */ }
    if (!args || status === 'incomplete') { turn.calls.set(call_id, Promise.resolve()); reply('参数不完整，没有执行'); return; }
    this.jobs++;
    turn.calls.set(call_id, (async () => {
      let out; try { out = String(await this.hooks.onTool({ id: call_id, name, args }) ?? ''); } catch (e) { out = '执行失败：' + (e?.hint || e?.message || '未知原因'); }
      this.jobs--; this.note('工具', `${name} → ${out}`.slice(0, 200));
      if (this.ws === turn.ws) return reply(out);
      this.context(`${name} 的结果：${out}`);              // 期间重连过，新会话不认识旧的 call_id
      if (turn.active && !turn.dead && turn.epoch === this.epoch) this.respond();   // 断线抢在 response.done 之前，finish 不会来了
    })());
  }
  async finish({ id, status, status_details: d, output = [] }) {
    const turn = this.turn; if (!turn || turn.id !== id) return;
    for (const it of output) if (it.type === 'function_call') this.call(turn, it);
    turn.active = false; if (!turn.dead) this.endLine(true);
    if (status === 'failed') { this.report(apiError(d?.error, this.key)); if (this.closed) return; }
    if (status === 'incomplete' && d?.reason === 'content_filter') this.report(new ProviderError('server', 'content_filter', '这次回答触发了 OpenAI 的内容安全限制，被截断了'));
    const jobs = [...turn.calls.values()].filter(Boolean);
    if (turn.dead || !jobs.length) { if (this.want) this.respond(); return; }
    await Promise.all(jobs); if (this.closed) return;
    // 全部结果都交回去之后，只要一次回答。不用再要的情况：已被叫停；模型自己选择安静；用户正在说话（说完自然会有回答）
    if (this.want || (!turn.wait && turn.epoch === this.epoch && !this.talking)) this.respond();
    this.refresh();
  }

  /* ---------- 对外接口 ---------- */
  /** 它自己的声音有多响，0..1，与麦克风的 level 同一把尺 */
  get level() { return this.speaker?.level || 0; }
  look({ canvas, caption, id = 'view' }) {
    const v = this.views.get(id) || { at: 0 }; this.views.delete(id); this.views.set(id, v);   // Map 的顺序即新旧顺序
    Object.assign(v, { canvas, caption });
    for (const [k, old] of this.views) { if (this.views.size <= KEEP_IMAGES) break; clearTimeout(old.timer); if (old.item) this.drop(old.item); this.views.delete(k); }
    // 上行堵着的时候先让语音过去
    const wait = this.ws?.bufferedAmount > 200000 ? LOOK_GAP : v.at + LOOK_GAP - Date.now();
    if (wait <= 0) this.shoot(v); else v.timer ||= setTimeout(() => this.shoot(v), wait);
  }
  shoot(v) {
    clearTimeout(v.timer); v.timer = 0; v.at = Date.now(); const { canvas, caption } = v; v.canvas = null;
    const im = encodeJpeg(canvas, { maxEdge: 1280, maxBytes: 600_000 });
    this.looking = this.looking.then(async () => { const { mime, b64 } = await im; if (this.closed || ![...this.views.values()].includes(v)) return; v.url = `data:${mime};base64,${b64}`; v.text = caption; this.place(v); })
      .catch(e => this.hooks.onError?.(new ProviderError('config', e?.message, '画面截图失败，这次没有发给模型')));
  }
  /** 条目 id 不确定能否重复使用，所以每次换新 id，再删掉旧的 */
  place(v) {
    if (!this.ready) return;
    const old = v.item; v.item = `view_${++this.n}`;
    this.message('user', [{ type: 'input_text', text: v.text }, { type: 'input_image', image_url: v.url, detail: 'high' }], v.item);
    if (old && v.ws === this.ws) this.drop(old);
    v.ws = this.ws;
  }
  /** 静默背景：只留最近几条 */
  context(text) {
    const f = { text, id: `fact_${++this.n}` }; this.facts.push(f); this.message('system', text, f.id);
    if (this.facts.length > KEEP_FACTS) this.drop(this.facts.shift().id);
  }
  async say(text) {
    const sys = text.startsWith(SYS); this.cancel(); this.note(sys ? '系统' : '用户', text);
    for (const v of this.views.values()) if (v.timer) this.shoot(v);
    await this.looking; if (this.closed) return;                    // 先让最新画面到位，再问
    this.message(sys ? 'system' : 'user', text); this.respond(); this.refresh();       // 正在重连时只记下 want，问题已在对话摘要里
  }
  setMic(mic) {
    this.off?.(); this.off = null;
    if (mic) { const to24k = resampler(mic.rate, RATE); this.off = mic.onPcm(pcm => { const x = this.ready && to24k(pcm); if (x?.length) this.send({ type: 'input_audio_buffer.append', audio: toB64(x) }, true); }); }
    else if (this.talking) { this.talking = false; this.send({ type: 'input_audio_buffer.commit' }, true); this.respond(); }   // 话没说完就关麦，VAD 等不到静音，替它收尾
  }
  /** 静音后改为只出文字：不念，也不为语音付费 */
  setMuted(muted) { this.muted = muted; if (muted && this.speaker) this.silence(); this.send({ type: 'session.update', session: { type: 'realtime', output_modalities: [muted ? 'text' : 'audio'] } }); }
  stop() { this.epoch++; this.want = false; this.cancel(); this.refresh(); }
  close() {
    if (this.closed) return; this.closed = true; this.off?.(); this.off = null; this.ready = false;
    for (const v of this.views.values()) clearTimeout(v.timer);
    this.settle?.(new ProviderError('aborted', 'closed', '已停止')); this.speaker?.flush(); this.speaker?.close(); this.set('closed');
  }
}

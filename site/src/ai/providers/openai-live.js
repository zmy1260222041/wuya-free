// GPT-Live（gpt-live-1.2）：WebRTC 真全双工，边听边说。没有“轮次”，也没有打断、截断这类事件，插话由模型自己处理，所以不会触发 onInterrupted（除非用户按停止）。
// 它自己没有工具：要动笔时发出委托（delegation），由 hooks.onDelegate 交给“脑”，结果再由它转述。
// 建会话的接口要由服务器调用，所以 cfg.base 必须是中转：中转地址 + /relay/openai。
import { ProviderError, httpError, netError } from '../errors.js';
import { RemoteLoudness } from './loudness.js';
import { Resilient, SYS, apiError, sleep } from './openai-realtime.js';

const W = 1088, H = 816;     // 4:3；不超过浏览器默认协商的 H.264 level 3.1 的单帧上限（3600 个宏块）
const GAP = 1500;            // 时间轴上停这么久算两句话
const LULL = 2500;           // 这么久没有新片段就收尾；片段本身可能跨近两秒
const FACTS = 3;             // 重连后补发的背景条数

// 标签沿用官方提示词模板的写法，模型靠这份清单决定什么时候委托
const POLICY = `Backchannel policy: 用户边想边说的时候，顶多轻声应一下，不抢话。
Interruption policy: 用户一开口就停下来听。
Delegation policy:
Backend tools:
- 画布搭档：看得见整张导图，保管着正在问的问题的答案和提示。能判断用户答得对不对、给提示、讲答案、在图上写字。
Delegate to the backend when:
- 用户在回答正在问的问题，或者说自己想通了。
- 用户要提示、说想不出来，或者明确要你直接讲答案。
- 用户问这张图有没有问题，或者要你写到图上。
Do not delegate to the backend when:
- 用户在自言自语、闲聊，问一个普通的事实或术语，或者让你重复刚才的结果。
Delegate before saying whether an answer is right or that anything has been written. Do not guess the result while waiting.`;

/** 每次 append 上限 500 token。本地没有分词器，按偏高的比例估算，尽量在句子边界切开 */
const cost = c => (/[\w ]/.test(c) ? 0.5 : c <= '\x7f' ? 1 : /[\u3000-\u9fff\uff00-\uffef]/.test(c) ? 1.2 : 3);
export function pieces(text, limit = 450) {
  const out = []; let cur = '', n = 0; const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; n = 0; };
  for (const s of text.match(/[^。！？；\n]+[。！？；\n]*|[。！？；\n]+/g) || []) {
    const chars = [...s]; if (n + chars.reduce((m, c) => m + cost(c), 0) > limit) flush();
    for (const c of chars) { if (n + cost(c) > limit) flush(); cur += c; n += cost(c); }
  }
  flush(); return out;
}

/** 不支持 trickle，要等候选地址收齐再发 offer。有些网络迟迟不报 complete；没配 STUN，本机地址都是立刻出来的，静默 300 毫秒就算收齐 */
const gathered = pc => new Promise(ok => {
  let t = setTimeout(ok, 5000);
  pc.addEventListener('icecandidate', e => { clearTimeout(t); if (e.candidate) t = setTimeout(ok, 300); else ok(); });
});

export class OpenAILive extends Resilient {
  // 声音走 WebRTC 音轨，sampleRate 只影响用不到的 PCM，取 24000 免得白白重采样
  static caps = { duplex: true, tools: false, textIn: true, images: true, sampleRate: 24000 };

  constructor(cfg, hooks) {
    super(cfg, hooks);
    Object.assign(this, { caps: OpenAILive.caps, base: (cfg.base || '').replace(/\/(v1\/?)?$/, ''), model: cfg.model || 'gpt-live-1.2', voice: cfg.voice || 'marin' });
    this.link = null; this.lines = {}; this.n = 0; this.jobs = 0; this.epoch = 0; this.loud = 0; this.gag = 0; this.muted = false; this.owed = [];
  }

  async connect({ system, mic = null }) {
    if (!this.base) throw new ProviderError('config', 'relay required', '全双工语音需要先在设置里填写中转地址');
    this.checkKey();
    if (!globalThis.RTCPeerConnection) throw new ProviderError('config', 'no RTCPeerConnection', '这个浏览器不支持 WebRTC（可能开着锁定模式），用不了全双工语音');
    this.system = system; this.mic = mic; this.set('connecting');
    this.out = new Audio(); this.out.autoplay = true; this.volume();
    this.screen = Object.assign(document.createElement('canvas'), { width: W, height: H }); this.pen = this.screen.getContext('2d'); this.pen.fillStyle = '#fff'; this.pen.fillRect(0, 0, W, H);
    try { await this.open(); } catch (e) { this.close(); throw e; }
    if (!this.closed) this.timer = setInterval(() => this.beat().catch(() => {}), 250);
  }

  async open() {
    const pc = new RTCPeerConnection(), me = this.link = { pc, dc: pc.createDataChannel('oai-events'), ctl: new AbortController(), ready: false };
    const quit = new Promise((_, no) => { me.fail = no; }), timer = setTimeout(() => me.fail(new ProviderError('network', 'timeout', '连接 OpenAI 超时，检查网络和中转')), 30000);
    try { await Promise.race([quit, this.shake(me)]); } catch (e) { this.hang(me); throw netError(e); } finally { clearTimeout(timer); }
    if (this.closed) throw new ProviderError('aborted', 'closed', '已停止');
    me.ready = true; this.since = Date.now();
    // 对方不收视频时如实关掉看图能力
    const seen = me.video?.currentDirection === 'sendonly'; this.caps = { ...OpenAILive.caps, images: seen };
    // 不等它完成：连接要是此刻断开，它按规范永远不会有结果，connect 就会挂住
    if (seen) { me.video.sender.replaceTrack(this.track()).catch(() => { if (this.link === me) this.caps.images = false; }); this.burst(); }
    for (const f of this.facts) this.append('thinking', f);
    for (const [kind, text] of this.owed.splice(0)) this.append(kind, text);
    this.refresh();
  }
  async shake(me) {
    const { pc, dc } = me, mic = this.mic?.track || this.silent();
    me.voice = pc.addTransceiver(mic, { direction: 'sendrecv', streams: [this.mic?.stream || new MediaStream([mic])] }); me.ear = new RemoteLoudness(me.voice.receiver);
    // 视频只能在第一次 offer 里协商，事后加不进去；服务器只收 H.264
    if (RTCRtpSender.getCapabilities('video').codecs.some(c => /h264/i.test(c.mimeType))) me.video = pc.addTransceiver('video', { direction: 'sendonly' });
    pc.ontrack = ({ track }) => {
      if (track.kind !== 'audio') return; this.out.srcObject = new MediaStream([track]);
      this.out.play().catch(() => this.closed || addEventListener('pointerup', () => this.out.play().catch(() => {}), { once: true, capture: true }));   // 自动播放被拦：等下一次触碰
    };
    pc.onconnectionstatechange = () => {
      const gone = () => this.broken(me, new ProviderError(me.ready ? 'closed' : 'network', `peer ${pc.connectionState}`, me.ready ? '和 OpenAI 的连接断了' : '连上了中转，但和 OpenAI 建不起语音通道，可能是网络拦了 UDP'));
      clearTimeout(me.limp); if (pc.connectionState === 'failed') gone(); else if (pc.connectionState === 'disconnected') me.limp = setTimeout(gone, 5000);   // 切换网络时常会自己恢复
    };
    const started = new Promise(ok => { me.started = ok; });
    dc.onmessage = m => { if (this.link !== me) return; let e; try { e = JSON.parse(m.data); } catch { return; } this.on(e, me); };
    dc.onclose = () => this.broken(me, new ProviderError('closed', 'data channel closed', '和 OpenAI 的连接断了'));

    const ice = gathered(pc); await pc.setLocalDescription(await pc.createOffer()); await ice;
    const r = await fetch(this.base + '/v1/live/sessions', {
      method: 'POST', signal: me.ctl.signal, redirect: 'error', headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: { model: this.model, instructions: `${this.system}\n\n${POLICY}`, speech_eagerness: 'low', audio: { output: { voice: this.voice } }, delegation: { type: 'client' }, ...this.history() },
        transport: { type: 'webrtc', sdp: pc.localDescription.sdp },
      }),
    });
    const body = await r.text(); if (!r.ok) throw httpError(r.status, body.replaceAll(this.key, '***'));
    let sdp; try { sdp = JSON.parse(body).transport.sdp; } catch { /* 下面处理 */ }
    if (!sdp) throw new ProviderError('config', 'unexpected relay response', '中转返回的内容不对，检查中转地址是否填对');
    // POST 本身已经启动会话，不能再发 session.start，只等 session.started
    await pc.setRemoteDescription({ type: 'answer', sdp }); await started;
  }
  /** 重连时把之前的对话作为历史交给新会话（最多 128 条、8192 token） */
  history() {
    const input = []; let n = 0;
    for (const l of this.log.slice().reverse()) { const text = l.text.trim(); if (!text) continue; n += [...text].reduce((m, c) => m + cost(c), 10); if (n > 7000) break; input.unshift({ type: 'message', role: l.who === 'user' ? 'user' : 'assistant', content: [{ type: l.who === 'user' ? 'input_text' : 'output_text', text }] }); }
    return input.length ? { input } : {};
  }
  hang(me) { clearTimeout(me.limp); me.ctl.abort(); me.pc.close(); if (this.link === me) this.link = null; }
  broken(me, err) { if (this.link !== me) return; if (!me.ready) return me.fail(err); this.hang(me); this.endLine('user'); this.endLine('ai'); this.lost(err); }

  /* ---------- 服务器事件 ---------- */
  on(e, me) {
    switch (e.type) {
      case 'session.started': me.started(); break;
      case 'session.input_transcript.delta': this.hear('user', e); break;
      case 'session.output_transcript.delta': if (!this.gag) this.hear('ai', e); break;
      case 'session.delegation.created': if (e.delegation.target === 'client') this.delegate(e.delegation.id, me); break;
      case 'session.closed':
        this.broken(me, e.reason === 'content' ? Object.assign(new ProviderError('server', 'content', '对话触发了 OpenAI 的内容安全限制，已经结束'), { fatal: true }) : new ProviderError('closed', e.reason, '和 OpenAI 的会话断开了')); break;
      case 'error': { const err = apiError(e.error, this.key); if (!me.ready || err.fatal) this.broken(me, err); else this.hooks.onError?.(err); break; }
    }
  }
  /** 转写片段没有编号，也没有“说完”事件，而且双方可以同时在说：各记一条，按停顿断句 */
  hear(who, { delta, start_ms = 0, end_ms = 0 }) {
    if (this.lines[who] && start_ms - this.lines[who].end > GAP) this.endLine(who);
    const l = this.lines[who] ||= this.write(who, '');
    l.text += delta; l.end = end_ms; clearTimeout(l.timer); l.timer = setTimeout(() => this.endLine(who), LULL);
    this.hooks[who === 'user' ? 'onUser' : 'onText']?.(delta, { id: l.id, done: false });
  }
  endLine(who) { const l = this.lines[who]; if (!l) return; this.lines[who] = null; clearTimeout(l.timer); this.hooks[who === 'user' ? 'onUser' : 'onText']?.('', { id: l.id, done: true }); }
  write(who, text) { const l = { who, text, used: 0, id: `${who}_${++this.n}` }; this.log.push(l); if (this.log.length > 40) this.log.shift(); return l; }

  /* ---------- 委托 ---------- */
  /** 委托事件里没有任务内容，要自己从转写里拼：上次委托之后用户的原话；助手的话放在括号里，因为“我把那一步写上去”也是任务的一部分 */
  recent() {
    const said = l => (l.who === 'user' ? l.text : `（语音助手说：${l.text}）`), out = [];
    for (const l of this.log.slice(-6)) { const text = l.text.slice(l.used).trim(); if (text) out.push(said({ ...l, text })); }
    for (const l of this.log) l.used = l.text.length;
    const last = this.log[this.log.length - 1];
    return (out.join('\n') || (last ? said(last) : '')).slice(-1200);
  }
  async delegate(id, me) {
    const epoch = this.epoch; this.jobs++; this.refresh();
    await sleep(400);                                      // 最后几个字的转写往往比委托事件晚到
    let out; if (!this.closed && epoch === this.epoch) try { out = await this.hooks.onDelegate?.(this.recent()); } catch (e) { out = `没有做成：${e?.hint || e?.message || '原因不明'}`; }
    this.jobs--; if (this.closed) return;
    const to = this.link === me ? id : null;               // 期间重连过，新会话不认识旧的委托编号
    if (epoch !== this.epoch) this.append('thinking', `用户刚才叫停了，这个结果不要念出来：${out || '没有改动'}`, to);
    else if (out) this.tell('commentary', out, to);
    else this.append('thinking', '这次没有在画布上做新的改动。', to);
    this.refresh();
  }
  /** commentary 说出来，thinking 只是知道，instructions 立即照做 */
  append(kind, text, delegation_id = null) { for (const content of pieces(text)) this.send({ type: `session.${kind}.append`, delegation_id, content }); }
  /** 要它开口的话不能丢：正在重连就先记下，接上以后再说 */
  tell(kind, text, id) { if (this.link?.ready) this.append(kind, text, id); else this.owed.push([kind, text]); }
  send(ev) { const me = this.link; if (me?.ready && me.dc.readyState === 'open') me.dc.send(JSON.stringify({ event_id: `e_${++this.n}`, ...ev })); }

  /* ---------- 画面 ---------- */
  track() { const t = this.screen.captureStream().getVideoTracks()[0]; this.tape?.stop(); this.tape = t; t.contentHint = 'detail'; return t; }   // detail：带宽不够时宁可降帧率，也不降分辨率
  look({ canvas, caption }) {
    if (!this.screen || this.closed || !this.caps.images) return;
    const k = Math.min(W / canvas.width, H / canvas.height), w = canvas.width * k, h = canvas.height * k;
    this.pen.fillRect(0, 0, W, H); this.pen.drawImage(canvas, (W - w) / 2, (H - h) / 2, w, h); this.burst();
    if (caption && caption !== this.shown) { this.shown = caption; this.context(`视频里是用户的画布：${caption}`); }
  }
  /** 画布轨只有重画才出帧，而编码器的第一帧很糊：每次更新后原样重画几遍，画面才会变清晰。之后不再出帧 */
  burst() { clearInterval(this.film); let n = 6; this.film = setInterval(() => { this.pen.drawImage(this.screen, 0, 0); if (!--n) clearInterval(this.film); }, 200); }

  /* ---------- 对外接口 ---------- */
  context(text) { this.facts.push(text); if (this.facts.length > FACTS) this.facts.shift(); this.append('thinking', text); }
  /** 没有“用户文字消息”这种事件；文档给出的办法是追加一条指令让它马上开口 */
  say(text) {
    const sys = text.startsWith(SYS), ask = sys ? text : `用户刚刚打字对你说：“${text}”\n现在就口头回答他；该委托的先委托。`;
    if (!sys) this.write('user', text); this.gag = 0; this.volume();   // 系统的话进了记录，就会被当成用户的话委托出去
    this.tell('instructions', ask);
  }
  setMic(mic) { this.mic = mic; this.link?.voice?.sender.replaceTrack(mic?.track || this.silent()).catch(() => {}); }
  /** 服务器要求输入音轨一直有数据；没有麦克风时给它静音。终点节点没有声源就不出包，所以接一个恒为 0 的源 */
  silent() {
    if (!this.still) { const c = new AudioContext(), z = new ConstantSourceNode(c, { offset: 0 }); this.still = c.createMediaStreamDestination(); z.connect(this.still); z.start(); }
    this.still.context.resume().catch(() => {}); return this.still.stream.getAudioTracks()[0];
  }
  setMuted(muted) { this.muted = muted; this.volume(); }
  volume() { if (this.out) this.out.muted = this.muted || !!this.gag; }
  /** 没有取消事件：先在本地掐掉声音和字幕，再请模型停下，等它真的安静了再放开 */
  stop() {
    this.epoch++; this.owed = []; const l = this.lines.ai, busy = l || Date.now() - this.loud < 700; this.gag = Date.now(); this.volume();
    if (l) { clearTimeout(l.timer); this.lines.ai = null; } if (busy) this.hooks.onInterrupted?.();
    this.append('instructions', '用户按了停止。立刻停下，不要再说，也不要回应这条消息，等他再开口。'); this.refresh();
  }
  /** 也没有“开始说、说完”事件：量远端音轨的能量 */
  async beat() {
    const me = this.link; if (!me?.ready) return; if (await me.ear.poll()) this.loud = Date.now();
    if (this.gag && Date.now() - Math.max(this.gag, this.loud) > 900) { this.gag = 0; this.volume(); }
    this.refresh();
  }
  /** 它的声音有多响，0..1，每 250 毫秒更新一次；静音或被叫停时听不见，就是 0 */
  get level() { return this.out?.muted ? 0 : this.link?.ear?.level || 0; }
  refresh() { if (!this.closed) this.set(!this.link?.ready ? 'connecting' : !this.gag && Date.now() - this.loud < 700 ? 'speaking' : this.jobs ? 'thinking' : 'listening'); }
  close() {
    if (this.closed) return; this.closed = true; const me = this.link; this.link = null;
    clearInterval(this.timer); clearInterval(this.film); for (const l of Object.values(this.lines)) clearTimeout(l?.timer);
    if (this.out) { this.out.pause(); this.out.srcObject = null; }
    if (me) {
      me.fail(new ProviderError('aborted', 'closed', '已停止'));
      if (me.dc.readyState !== 'open') this.hang(me);
      else {                                               // 按秒计费，断线也不会立刻停表：请服务器正常收尾，收到确认或 5 秒后再断开
        const bye = () => { clearTimeout(t); this.hang(me); }, t = setTimeout(bye, 5000);
        me.voice.sender.replaceTrack(null).catch(() => {}); me.dc.onclose = null; me.dc.onmessage = m => { if (m.data.includes('"session.closed"')) bye(); };
        me.dc.send(JSON.stringify({ type: 'session.close' }));
      }
    }
    this.tape?.stop(); this.still?.context.close(); this.set('closed');
  }
}

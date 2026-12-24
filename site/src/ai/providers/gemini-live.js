// Gemini 实时语音：Live Interactions + WebRTC，浏览器用用户自己的 key 直连。声音走 RTP，其余都是 DataChannel "events" 上的 JSON。
// - gemini-live-1        一问一答、可以插话，能调工具、收文字、中途换背景
// - gemini-live-duplex-1 真全双工，只收声音和画面；动作类工具会“嘴上说做了、实际没调用”（googleapis/python-genai#3577、#3589），
//   所以不声明工具，用户每说完一句就交给 onDelegate
import { ProviderError, httpError, netError } from '../errors.js';
import { encodeJpeg } from '../image.js';
import { RemoteLoudness } from './loudness.js';

const HOST = 'https://generativelanguage.googleapis.com';
const CAPS = { duplex: false, tools: true, textIn: true, images: true, sampleRate: 16000 };
const TIMEOUT = 20000;       // 一次建连的上限
const BEAT = 200;            // 心跳：量音量、发积压的画面和背景
const TAIL = 900;            // 听不到声音多久算说完
const PAUSE = 1500;          // 全双工没有“轮次”，转写停这么久就当一句
const FRAME_GAP = 1000;      // 服务端每路画面每秒只收一张，多的会被悄悄丢掉
const FRAME_MAX = 46 * 1024; // base64 之后仍要塞进 64 KiB 的 DataChannel 消息
const SYNC_GAP = 3000;       // 换系统指令会让服务端缓存失效，别太勤
const NOTES = 6000;          // 背景信息最多保留的字数
const STOP = '（系统消息）用户按了停止。立刻停下，不要回应这条消息，等他再开口。';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const bytes = s => new TextEncoder().encode(s).length;

export class GeminiLive {
  static caps = CAPS;          // gemini-live-1 的能力；具体以实例的 this.caps 为准

  constructor({ key, base, model, voice, lang }, hooks) {
    this.key = (key || '').trim(); this.hooks = hooks; this.model = model || 'gemini-live-1'; this.voice = voice || 'Fola';
    this.api = (base || HOST).replace(/\/+$/, '').replace(/\/v\d\w*$/, '') + '/v1beta';     // 实时接口只在 v1beta
    this.lang = /^zh(-CN|-Hans.*)?$/i.test(lang || '') ? 'cmn-CN' : lang;
    const duplex = /duplex/.test(this.model); this.caps = { ...CAPS, duplex, tools: !duplex, textIn: !duplex };
    this.ctl = new AbortController(); this.closed = false; this.on = false; this.fails = 0; this.openedAt = 0;
    this.id = null; this.epoch = 0; this.seq = 0; this.queue = []; this.lines = new Map(); this.frames = new Map();
    this.job = Promise.resolve(); this.notes = []; this.log = []; this.recap = ''; this.dirty = false; this.syncAt = 0;
    this.busy = this.asked = false; this.heard = 0; this.deaf = 0; this.cut = 0; this.hush = false;
    // 用 <audio srcObject> 放远端音轨：iOS 上它和麦克风走同一个语音处理单元，回声消除才有参考信号；AudioContext 输出没有
    this.audio = new Audio(); this.audio.autoplay = true;
  }

  async connect({ system, tools = [], mic }) {
    this.system = system; this.tools = this.caps.tools ? tools : []; this.mic = mic; this.#state('connecting');
    try {
      // 带着换行或中文的 key 会让 fetch 直接抛 TypeError，而且 Safari 的报错里就是 key 原文
      if (!/^[!-~]+$/.test(this.key)) throw new ProviderError('auth', 'malformed key', 'API key 没填或格式不对：里面不能有空格、换行或中文');
      await this.#create(); await this.#attach();
    }
    catch (e) { e = this.closed ? new ProviderError('aborted', 'aborted', '已停止') : netError(e); this.close(); throw e; }
  }

  /* ---------- 输入 ---------- */
  look({ canvas, caption = '', id = 'view' }) {
    if (this.closed) return;
    let f = this.frames.get(id); if (!f) this.frames.set(id, f = { at: 0, sent: '' });
    f.canvas = canvas; if (f.caption !== caption) { f.caption = caption; this.dirty = true; }
    this.#show(id, f);
  }
  /** 静默背景。gemini-live-1 有文档的办法是整体替换系统指令；全双工中途什么文字都不收，只能留到重建会话时带上 */
  context(text) {
    if (this.closed || !text) return;
    this.notes.push(clip(text, NOTES)); while (this.notes.length > 1 && this.notes.join('').length > NOTES) this.notes.shift();
    this.dirty = true;
  }
  async say(text) {
    if (this.closed || !this.caps.textIn || !text) return;
    this.told = null; if (bytes(JSON.stringify(text)) > this.#cap() - 512) return this.#tell(new ProviderError('config', 'input too long', '这段话太长，语音模型一次收不下，请分几次发'));
    this.#uncut();
    const run = async () => {
      this.#sync(); const content = [];
      // 被限频压住的最新画面随这句话一起发，保证答的是眼前这张
      for (const f of this.frames.values()) if (f.canvas) {
        const c = f.canvas; f.canvas = null; const b64 = await this.#jpeg(c, bytes(JSON.stringify(text + f.caption)));
        if (!b64) f.canvas ||= c;                                        // 话太长塞不下图：留给画面流单独发
        else if (b64 !== f.sent) { f.sent = b64; content.push({ type: 'text', text: f.caption || '画面' }, { type: 'image', mime_type: 'image/jpeg', data: b64 }); break; }
      }
      this.#send({ event_type: 'input', content: [...content, { type: 'text', text }] }, true);
      this.busy = this.asked = true; this.#pulse();
    };
    await (this.job = this.job.then(run, run));                          // 和画面排同一条队：连着说几句也不会后发先至
  }
  setMic(mic) { this.mic = mic; this.tx?.replaceTrack(mic?.track ?? null).catch(e => this.closed || this.hooks.onError?.(new ProviderError('mic', e.message, '切换麦克风失败'))); }
  /** 只关声音，字幕照常 */
  setMuted(b) { this.hush = b; this.#volume(); }

  /** 协议里没有“取消本次回答”（interaction.cancel 会结束整个会话）：先本地静音，gemini-live-1 再发一条 immediate 输入让服务端真正停下 */
  stop() {
    const now = Date.now(); if (this.closed || this.cut || !(this.busy && this.asked || now - this.heard < 2500)) return;
    this.cut = now; this.#volume(); this.#discard(); this.asked = false;
    this.queue = this.queue.filter(e => e.event_type !== 'input');       // 断线期间打的字还没发出去，也一并作废
    this.busy = this.caps.textIn && this.#send({ event_type: 'input', mode: 'immediate', content: [{ type: 'text', text: STOP }] });
    this.#pulse();
  }

  close() {
    if (this.closed) return; this.closed = true; this.on = false; this.ctl.abort(); clearInterval(this.timer);
    for (const t of this.lines.values()) clearTimeout(t.timer);
    this.tx?.replaceTrack(null).catch(() => {}); this.audio.muted = true;
    const { pc, dc } = this, bye = this.bye = () => { pc?.close(); this.audio.srcObject = null; };
    // 只断开连接不算结束，会话还会挂着；要等 interaction.completed，等不到也不久留
    if (dc?.readyState === 'open') { try { dc.send('{"event_type":"interaction.complete"}'); setTimeout(bye, 1500); } catch { bye(); } } else bye();
    this.#state('closed');
  }

  /* ---------- 建连 ---------- */
  async #post(path, body, signal = AbortSignal.any([this.ctl.signal, AbortSignal.timeout(TIMEOUT)])) {
    // 信令也直接用 key 签：key 本来就在这台设备上，而换成临时 token 会过期，还不许发 interaction.update
    let res, text;
    try { res = await fetch(this.api + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key }, body: JSON.stringify(body), signal, redirect: 'error' }); text = await res.text(); }
    catch (e) { throw netError(e); }
    // key 不对时 Google 回的是 400，不是 401
    if (!res.ok) throw /API_KEY_INVALID|valid API key/i.test(text) ? new ProviderError('auth', 'API key not valid', 'API key 无效或没有权限') : httpError(res.status, text.replaceAll(this.key, '***'));      // 403 的正文里会写 Consumer 'api_key:…'
    try { return JSON.parse(text); } catch { throw new ProviderError('server', 'not json', '服务端返回了看不懂的内容'); }
  }
  #instruction() {
    const caps = [...this.frames].filter(([, f]) => f.caption).map(([id, f]) => `${id}：${f.caption}`);
    return [this.system, caps.length && '【画面流】\n' + caps.join('\n'), this.notes.length && '【背景信息】越靠后越新，不需要回应。\n' + this.notes.join('\n\n'), this.recap].filter(Boolean).join('\n\n');
  }
  async #create() {
    const speech = { voice: this.voice, ...(this.lang && { language: this.lang }) };
    const body = { model: this.model, store: false, system_instruction: this.#instruction(), generation_config: { thinking_level: 'low', speech_config: [speech] } };
    if (this.tools.length) body.tools = this.tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters }));
    let r;
    try { r = await this.#post('/interactions', body); }
    catch (e) {
      // 没有资料证实这个接口认 cmn-CN：被拒就去掉语言再试，由服务端自动识别
      if (e.code === 'config' && this.lang) { this.lang = ''; return this.#create(); }
      throw e;
    }
    if (!r.id) throw new ProviderError('server', 'no interaction id', '服务端没有返回会话编号');
    this.id = r.id; this.epoch++; this.lines.clear(); this.dirty = false; this.fresh = true;
    this.queue = this.queue.filter(e => e.event_type === 'input');       // 旧会话的工具结果在新会话里没有意义
  }
  async #attach() {
    if (!globalThis.RTCPeerConnection) throw new ProviderError('config', 'no RTCPeerConnection', '这个浏览器不支持 WebRTC，用不了实时语音');
    const pc = this.pc = new RTCPeerConnection(), signal = AbortSignal.any([this.ctl.signal, AbortSignal.timeout(TIMEOUT)]);
    const dead = () => new ProviderError('network', 'webrtc failed', '语音通道建立不了：当前网络可能拦截了 WebRTC，换个网络或改用别的语音服务');
    try {
      const up = new Promise((ok, no) => {
        const bind = ch => {
          ch.binaryType = 'arraybuffer';
          ch.onopen = () => { if (this.pc === pc) { this.dc = ch; ok(); } };
          ch.onmessage = e => { if (this.pc === pc) this.#receive(e.data); };
          ch.onclose = () => { if (this.pc === pc && this.dc === ch) this.#recover(); no(dead()); };
          if (ch.readyState === 'open') ch.onopen();
        };
        bind(pc.createDataChannel('events'));                            // 必须在 offer 之前建，名字固定
        pc.ondatachannel = e => { if ((e.channel.label || 'events') === 'events') bind(e.channel); };
        pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') { no(dead()); if (this.pc === pc) this.#recover(); } };
        signal.addEventListener('abort', () => no(dead()));
      });
      up.catch(() => {});
      pc.ontrack = e => { if (e.track.kind === 'audio' && this.pc === pc) this.#play(e); };
      // 没有麦克风也协商成 sendrecv，之后 setMic 才不用重连
      const track = this.mic?.track;
      this.tx = pc.addTransceiver(track || 'audio', { direction: 'sendrecv', ...(track && { streams: [this.mic.stream] }) }).sender;
      pc.addTransceiver('video', { direction: 'recvonly' });             // 官方 SDK 总会带上这一路；画面不走视频轨
      // 连接中途被 close，createOffer / set*Description 的 promise 会永远悬着（Chromium 实测），所以和 up 赛跑
      await Promise.race([up, (async () => {
        await pc.setLocalDescription(await pc.createOffer());
        const { answer_sdp } = await this.#post(`/interactions/${encodeURIComponent(this.id)}:webrtc`, { offer_sdp: pc.localDescription.sdp }, signal);
        if (!answer_sdp) throw new ProviderError('server', 'no answer_sdp', '服务端没有返回语音通道信息');
        await pc.setRemoteDescription({ type: 'answer', sdp: answer_sdp });
        await up;
      })()]);
    } catch (e) { pc.close(); if (this.pc === pc) this.pc = this.dc = this.tx = null; throw e; }
    this.on = true; this.openedAt = Date.now(); this.limp = 0; this.busy = false; this.err = null; this.timer = setInterval(() => this.#beat(), BEAT);
    if (this.fresh) { this.fresh = false; for (const [id, f] of this.frames) if (f.sent && this.#send(this.#frame(id, f.sent))) f.at = Date.now(); }
    if (this.queue.length) this.#sync();                                 // 断线期间的提问也要排在最新背景后面
    for (const e of this.queue.splice(0)) this.#send(e, true);
    this.#pulse();
  }
  #play({ track, receiver }) {
    const a = this.audio; this.ear = new RemoteLoudness(receiver); a.srcObject = new MediaStream([track]);
    // 没开麦克风时浏览器可能不让自动出声，等下一次触屏再放
    a.play()?.catch(e => { if (e.name === 'NotAllowedError') addEventListener('pointerup', () => a.play().catch(() => {}), { once: true, capture: true }); });
  }

  /** 断线续接：先回到同一个 interaction；服务端已经没有它了就带着对话摘要新开一个。连续 3 次不成才放弃 */
  async #recover() {
    if (!this.on || this.closed) return; this.on = false; clearInterval(this.timer); this.#state('connecting');
    const { pc, dc } = this; this.pc = this.dc = this.tx = this.ear = null;
    try { if (dc?.readyState === 'open') dc.send('{"event_type":"interaction.disconnect"}'); } catch { /* 反正要断 */ }
    pc.close();
    for (const t of this.lines.values()) if (!t.over) this.#finish(t);     // 说到一半的话就此收尾：它的 stop 可能已经丢在旧连接里；真有下文会另起一句
    // 刚连上就掉也算一次失败，免得原地打转
    for (this.fails = Date.now() - this.openedAt < 10000 ? this.fails + 1 : 0; this.fails < 3; this.fails++) {
      if (this.fails) await sleep(1000 * 3 ** (this.fails - 1));
      while (!this.closed && (globalThis.document?.hidden || navigator.onLine === false)) await sleep(500);    // 切到后台或没网时先等着
      if (this.closed) return;
      try {
        if (!this.id) {
          this.recap = this.log.length ? '【断线前的对话】语音刚恢复，接着聊，不要重新打招呼。\n' + this.log.join('\n') : '';
          await this.#create();
        }
        return await this.#attach();
      } catch (e) {
        if (this.closed) return; this.err = netError(e);
        // 过期的会话具体回什么状态码没有资料：4xx 或第二次还不成，都当它没了
        if (['config', 'auth'].includes(this.err.code) || this.fails) this.id = null;
      }
    }
    this.hooks.onError?.(this.err || new ProviderError('closed', 'connection lost', '语音连接反复断开，请稍后再打开')); this.close();
  }

  /* ---------- 发送 ---------- */
  #cap() { return this.pc?.sctp?.maxMessageSize || 65536; }
  #send(ev, keep) {
    if (this.closed) return false; const s = JSON.stringify(ev);         // interaction.complete 之后不能再有别的
    if (this.dc?.readyState !== 'open') { if (keep) this.queue.push(ev); return false; }
    if (bytes(s) > this.#cap()) return false;
    try { this.dc.send(s); } catch { return false; }
    if (ev.event_type === 'input' && !ev.mode) this.#note({ user: true, text: ev.content.at(-1).text });     // 打的字没有转写事件，自己记进断线摘要
    return true;
  }
  #frame(stream_id, data) { return { event_type: 'input.video.append', mime_type: 'image/jpeg', data, stream_id }; }
  async #jpeg(canvas, reserve = 0) {
    const maxBytes = Math.min(FRAME_MAX, Math.floor((this.#cap() - 512 - reserve) * 3 / 4)); if (reserve && maxBytes < FRAME_MAX / 2) return '';     // 宁可单独发，也不塞一张看不清的
    try { const r = await encodeJpeg(canvas, { maxEdge: 1280, maxBytes }); return r.bytes <= maxBytes ? r.b64 : ''; }
    catch (e) { this.#tell(new ProviderError('config', e.message, '画面编码失败，语音模型暂时看不到画布')); return ''; }      // 不能连累排在后面的文字
  }
  #show(id, f) {
    if (!f.canvas || !this.on || Date.now() - f.at < FRAME_GAP || this.dc.bufferedAmount > FRAME_MAX) return;
    const c = f.canvas, was = f.at; f.canvas = null; f.at = Date.now();
    const run = async () => {
      const b64 = await this.#jpeg(c), fresh = b64 && b64 !== f.sent;    // 没变化就不发：全双工按收到的帧计费
      if (fresh && this.#send(this.#frame(id, b64))) { f.sent = b64; return; }
      f.at = was; if (fresh) f.canvas ||= c;
    };
    this.job = this.job.then(run, run);                                  // 排队，say() 要等它发完，免得问题跑到画面前面
  }
  #sync() { if (this.dirty && this.caps.textIn && this.#send({ event_type: 'interaction.update', system_instruction: this.#instruction() })) { this.dirty = false; this.syncAt = Date.now(); } }

  /* ---------- 接收 ---------- */
  #receive(data) {
    let m; try { m = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    for (const ev of m.events || [m]) this.#event(ev);
    this.#pulse();
  }
  #event(ev) {
    const type = ev.event_type;
    if (this.closed) { if (type === 'interaction.completed') this.bye(); return; }
    if (type?.startsWith('output.transcript.')) return this.#transcript(type.slice(18), ev);
    switch (type) {
      case 'output.interrupted': if (!this.cut) { this.#discard(); this.busy = false; } break;
      case 'function_call': this.#call(ev); break;
      // 没资料说明刚连上时是否就报 in_progress，所以要用户问过才算“在想”；全双工没有轮次，不看这个
      case 'interaction.status_update': this.busy = !this.caps.duplex && /^(in_progress|requires_action)$/.test(ev.status); if (!this.busy) this.asked = false; break;
      case 'interaction.requires_reconnection': this.#recover(); break;
      case 'interaction.completed': case 'interaction.cancelled': case 'interaction.canceled': this.id = null; this.#recover(); break;
      case 'error': {
        const { code = '' } = ev.error || {}, message = String(ev.error?.message ?? '').replaceAll(this.key, '***'), quota = /quota|rate_limit|too_many/i.test(code); this.busy = false;
        this.err = new ProviderError(quota ? 'quota' : 'server', message, quota ? '额度用完或请求太频繁，稍后再试' : `Gemini 报错：${clip(message || code, 160)}`);
        this.#tell(this.err);
      }
    }
  }
  /** 只有 start 带说话人，靠 transcript_id 记住；final 是增量，interim 是会反悔的尾巴，不往外给 */
  #transcript(kind, ev) {
    let t = this.lines.get(ev.transcript_id);
    if (!t || kind === 'start') { if (t) this.#finish(t); this.lines.set(ev.transcript_id, t = { user: ev.source === 'user', id: ++this.seq, text: '' }); }
    if (t.over || kind === 'start') return;
    if (kind === 'stop') { this.#finish(t); t.over = true; return; }
    if (!t.user) this.heard = Date.now(); else { this.asked = true; if (!t.text) { this.told = null; this.#uncut(); } }
    if (ev.transcription_type === 'interim' || !ev.text || !t.user && this.cut) return;
    t.text += ev.text; this.#emit(t, ev.text, false);
    if (this.caps.duplex) { clearTimeout(t.timer); t.timer = setTimeout(() => this.#finish(t), PAUSE); }
  }
  #emit(t, delta, done) { this.hooks[t.user ? 'onUser' : 'onText']?.(delta, { id: 'g' + t.id, done }); }
  #finish(t) {
    clearTimeout(t.timer); const text = t.text.trim(); if (!t.text) return;
    this.#emit(t, '', true); this.#note(t); t.text = ''; t.id = ++this.seq;
    if (t.user && !this.caps.tools && /[\p{L}\p{N}]/u.test(text)) this.#delegate(text);
  }
  #note(t) { this.log.push((t.user ? '用户：' : '你：') + clip(t.text.trim(), 200)); if (this.log.length > 12) this.log.shift(); }
  /** 画布上的结果模型下一帧就能看见；文字结果只能进背景 */
  async #delegate(text) { try { this.context(await this.hooks.onDelegate?.(text)); } catch (e) { this.hooks.onError?.(netError(e)); } }
  async #call({ call_id, name, arguments: args = {} }) {
    const epoch = this.epoch; let result, is_error = false;
    try {
      if (typeof args === 'string') args = JSON.parse(args);
      result = { output: this.cut ? '用户刚按了停止，没有执行' : clip(String(await this.hooks.onTool({ id: call_id, name, args }) ?? ''), 8000) };
    } catch (e) { is_error = true; result = { error: e.hint || e.message }; }
    if (epoch === this.epoch) this.#send({ event_type: 'function_result', call_id, name, is_error, result }, true);
  }

  /* ---------- 状态 ---------- */
  #state(s) { if (s !== this.st) { this.st = s; this.hooks.onState?.(s); } }
  /** 同一条错误只报一次，直到用户再开口或打字 */
  #tell(e) { if (this.closed || this.told === e.message) return; this.told = e.message; this.hooks.onError?.(e); }
  #volume() { this.audio.muted = this.hush || !!this.cut || this.closed; }
  #uncut() { if (this.cut) { this.cut = 0; this.#volume(); } }
  /** 正在说的这句作废：迟到的字不再显示 */
  #discard() {
    for (const t of this.lines.values()) if (!t.user && !t.over) {
      clearTimeout(t.timer); if (t.text) { t.text += '（被打断）'; this.#note(t); }
      t.text = ''; t.id = ++this.seq; t.over = !this.caps.duplex;                  // 全双工的一条转写可能贯穿始终，只跳过这一段
    }
    this.heard = 0; this.deaf = Date.now() + 400;                        // 抖动缓冲里还有一点尾音，不算
    this.hooks.onInterrupted?.();
  }
  /** 事件给不出“声音放完了没有”，所以量远端音轨的能量。Chromium 静音时能量恒为 0，那时靠转写刷新 heard */
  async #measure() { if (await this.ear?.poll() && Date.now() > this.deaf) this.heard = Date.now(); }
  /** 它的声音有多响，0..1，每 BEAT 更新一次；静音或被叫停时听不见，就是 0 */
  get level() { return this.audio.muted ? 0 : this.ear?.level || 0; }
  #beat() {
    const now = Date.now();
    if (this.pc.connectionState !== 'disconnected') this.limp = 0; else if (now - (this.limp ||= now) > 4000) return this.#recover();
    this.#measure().then(() => this.#pulse(), () => {});
    for (const [id, f] of this.frames) this.#show(id, f);
    if (this.st === 'listening' && now - this.syncAt > SYNC_GAP) this.#sync();
  }
  #pulse() {
    if (!this.on || this.closed) return; const quiet = Date.now() - Math.max(this.heard, this.cut);
    if (this.cut && quiet > (this.busy ? 2500 : 1200)) this.#uncut();     // 被叫停的那句已经过去，下一句正常出声
    this.#state(!this.cut && quiet < TAIL ? 'speaking' : this.busy && this.asked && !this.cut ? 'thinking' : 'listening');
  }
}

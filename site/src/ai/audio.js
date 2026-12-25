// 声音的进出：麦克风采集、PCM 播放、端点检测、系统听写与朗读、切句。
// 全应用只有一个 AudioContext（采集和播放共用，一次点击就能解锁）和一条麦克风流（iPadOS 上第二次 getUserMedia 会让第一条静音）。
import { ProviderError, netError } from './errors.js';
import { meter } from './providers/loudness.js';

const RATE = 24000;    // 各家实时语音都输出 24 kHz，播放端因此不必重采样；与硬件采样率的换算由浏览器做
const FRAME = 0.04;    // 采集帧长（秒）
const NEED_HTTPS = '这个页面不能使用麦克风，需要通过 https 打开';     // 浏览器只在 https（和本机地址）下给麦克风和 AudioWorklet

/* ---------- 音频线程 ---------- */
const WORKLET = `
registerProcessor('wuya-mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.round(sampleRate * ${FRAME}); this.buf = new Float32Array(this.size); this.n = 0; this.live = true; this.port.onmessage = () => { this.live = false; }; }
  process([[x]], [[out]]) {
    for (let i = 0; i < out.length; i++) {
      this.buf[this.n++] = x ? x[i] : 0;          // 没有输入时补静音，节拍不断
      if (this.n === this.size) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(this.size); this.n = 0; }
    }
    return this.live;
  }
});
registerProcessor('wuya-speaker', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = []; this.at = 0; this.left = 0;      // 待播块、队首偏移、剩余样本数
    this.on = false; this.gain = 0; this.played = 0; this.gen = 0; this.waited = 0; this.hitch = false;
    this.pre = 0.08 * sampleRate;                 // 预缓冲：断流一次就加大，顺畅一轮就减小
    this.ramp = Math.round(0.006 * sampleRate); this.tail = []; this.live = true;
    this.port.onmessage = ({ data: d }) => { if (d.pcm) this.add(d); else { this.cut(); if (d.close) this.live = false; } };
  }
  next() { const c = this.q[0], v = c[this.at++]; this.left--; if (this.at === c.length) { this.q.shift(); this.at = 0; } return v; }
  add({ gen, pcm }) {
    if (gen !== this.gen) { this.gen = gen; this.played = 0; if (!this.hitch) this.pre = Math.max(0.04 * sampleRate, this.pre * 0.8); this.hitch = false; }
    else if (!this.on && !this.left) { this.pre = Math.min(0.4 * sampleRate, this.pre * 1.6); this.hitch = true; }
    if (!this.left) this.waited = 0;
    this.q.push(pcm); this.left += pcm.length;
  }
  cut() {                                          // 清空队列，但把接下来几毫秒淡出播完，避免咔哒声
    const n = this.on ? Math.min(this.left, this.ramp) : 0;
    if (n) this.tail = Array.from({ length: n }, (_, i) => this.next() * this.gain * (1 - (i + 1) / n));
    this.q = []; this.at = this.left = 0; this.on = false; this.gain = 0;
  }
  tell(frame) { this.port.postMessage({ gen: this.gen, on: this.on, frame, played: this.played }); }
  process(_, [[out]]) {
    if (!this.on && this.left && (this.left >= this.pre || (this.waited += out.length) >= this.pre)) { this.on = true; this.tell(currentFrame); }
    for (let i = 0; i < out.length; i++) {
      let v = this.tail.length ? this.tail.shift() : 0;
      if (this.on) {
        this.gain = Math.min(1, this.gain + 1 / this.ramp, this.left / this.ramp);   // 开头淡入；快播空时淡出
        v += this.next() * this.gain; this.played++;
        if (!this.left) { this.on = false; this.gain = 0; this.tell(currentFrame + i + 1); }
      }
      out[i] = v;
    }
    return this.live || this.tail.length > 0;
  }
});`;

/* ---------- 共用的上下文 ---------- */
let ctx = null, modules = null, parkTimer = 0, primed = false;
let capture = null;                 // { ready: Promise<{stream,track,source}>, n: 使用者数 }
let ears = null;                    // 正在运行的 BrowserEars
const mics = new Set(), speakers = new Set();
const busy = () => !!capture || speakers.size > 0;

function context() {
  if (ctx) return ctx;
  ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
  // 来电、Siri、切换应用会让状态变成 suspended / interrupted：状态变化、回到前台、下一次触碰时都试着恢复
  ctx.addEventListener('statechange', wake);
  document.addEventListener('visibilitychange', wake);
  for (const t of ['pointerdown', 'pointerup']) document.addEventListener(t, wake, { capture: true, passive: true });
  return ctx;
}
function wake() { if (ctx && busy() && !document.hidden && ctx.state !== 'running') ctx.resume().catch(() => {}); }
/** 切到后台再回来，偶尔会“在运行”却没有声音：看时钟走不走，不走就停一下再开 */
globalThis.document?.addEventListener('visibilitychange', () => {
  if (!ctx || document.hidden || !busy()) return; const t = ctx.currentTime;
  setTimeout(() => { if (busy() && !document.hidden && ctx.state === 'running' && ctx.currentTime === t) ctx.suspend().then(() => ctx.resume()).catch(() => {}); }, 700);
});
function loaded() {
  // 必须是失败的 promise 而不是同步抛错：打字、提问的按钮都先调 unlockAudio，不能被没有麦克风连累
  if (!ctx.audioWorklet) return Promise.reject(new ProviderError('mic', 'no AudioWorklet', NEED_HTTPS));
  if (!modules) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    modules = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    modules.catch(() => { modules = null; });
  }
  return modules;
}
/** iOS 音频会话：只放音时用 playback，否则静音键会让它没声；收音时必须是 play-and-record */
function route() {
  const s = globalThis.navigator?.audioSession; if (!s) return;
  try { s.type = capture || ears ? 'play-and-record' : speakers.size ? 'playback' : 'auto'; } catch { /* 被策略禁止时保持默认 */ }
}
/** 没人用了就停掉音频线程省电 */
function park(ms = 300) { clearTimeout(parkTimer); parkTimer = setTimeout(() => { if (!busy()) ctx.suspend().catch(() => {}); }, ms); }
/** 样本从渲染到真正出声的延迟（秒）；Safari 18.4 之前没有 outputLatency */
const latency = () => (ctx.baseLatency || 0) + (ctx.outputLatency || 0);

export function unlockAudio() {
  context().resume().catch(() => {}); park(15000);
  loaded().catch(() => {});
  if (!primed && SynthMouth.supported) {           // 朗读也要在手势里先调一次；空句子不出声，随即清掉以免占住队列
    primed = true; speechSynthesis.speak(new SpeechSynthesisUtterance('')); speechSynthesis.cancel(); synth.cancelled = performance.now();
  }
}

/* ---------- 样本处理 ---------- */
const rmsOf = x => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length || 1)); };
const toFloat = x => Float32Array.from(x, v => v / 32768);
const toInt16 = x => Int16Array.from(x, v => Math.round(Math.max(-1, Math.min(1, v)) * 32767));

/** 流式重采样：多相窗化 sinc。降采样时顺带滤掉会混叠的高频；跨块连续，接缝处无杂音 */
class Resampler {
  constructor(from, to) {
    let a = from, b = to; while (b) [a, b] = [b, a % b];
    this.up = to / a; this.down = from / a; if (from === to) return;
    const fc = Math.min(1, to / from) * 0.92, half = Math.ceil(16 / fc);
    this.taps = Array.from({ length: this.up }, (_, p) => {
      const h = Float64Array.from({ length: half * 2 }, (_, k) => {
        const t = k - half + 1 - p / this.up, u = Math.PI * t / half, s = Math.PI * fc * t;
        return (s ? Math.sin(s) / s : 1) * (0.42 + 0.5 * Math.cos(u) + 0.08 * Math.cos(2 * u));
      }), sum = h.reduce((m, v) => m + v);
      return h.map(v => v / sum);
    });
    this.reset();
  }
  reset() { if (this.taps) { this.hist = new Float32Array(this.taps[0].length / 2 - 1); this.phase = 0; } }
  run(input) {
    if (!this.taps) return input;
    const x = new Float32Array(this.hist.length + input.length); x.set(this.hist); x.set(input, this.hist.length);
    const n = this.taps[0].length, out = []; let i = 0;
    while (i + n <= x.length) {
      const h = this.taps[this.phase]; let s = 0; for (let k = 0; k < n; k++) s += h[k] * x[i + k];
      out.push(s); this.phase += this.down; i += Math.floor(this.phase / this.up); this.phase %= this.up;
    }
    this.hist = x.slice(i);
    return Float32Array.from(out);
  }
}

/* ---------- 麦克风 ---------- */
function micError(e) {
  if (e instanceof ProviderError) return e;
  const hint = { NotAllowedError: globalThis.navigator?.standalone ? '没有麦克风权限：再点一次对话按钮，弹出询问时点“允许”' : '没有麦克风权限：请在浏览器或系统设置里允许使用麦克风', NotFoundError: '没有找到可用的麦克风', NotReadableError: '麦克风正被别的应用占用，关掉它再试', AbortError: '麦克风没能启动，请再试一次' }[e?.name];
  return new ProviderError('mic', e?.message || e?.name, hint || '麦克风打不开，请再试一次');
}
function startCapture() {
  const cap = { n: 0 };
  cap.ready = (async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new ProviderError('mic', 'mediaDevices unavailable', NEED_HTTPS);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => { if (capture === cap) { capture = null; route(); } });   // 设备被拔掉或系统收回：下次重新申请
    return cap.parts = { stream, track, source: ctx.createMediaStreamSource(stream) };
  })();
  return cap;
}
function release(cap) {
  if (--cap.n) return;
  if (capture === cap) capture = null;
  const off = ({ stream, source }) => { source.disconnect(); for (const t of stream.getTracks()) t.stop(); };
  if (cap.parts) off(cap.parts); else cap.ready.then(off, () => {});   // 尽量同步停掉，紧接着的重新申请才不会和旧流撞上
  route(); park();
}

class Mic {
  #cap; #source; #node; #cbs = new Set(); #rms = 0; #at = 0;
  enabled = true;
  constructor(cap, { stream, track, source }, rate) {
    this.stream = stream; this.track = track; this.rate = rate; this.#cap = cap; this.#source = source;
    const rs = new Resampler(ctx.sampleRate, rate);
    this.#node = new AudioWorkletNode(ctx, 'wuya-mic', { channelCount: 1, channelCountMode: 'explicit' });
    this.#node.port.onmessage = ({ data }) => {
      const pcm = toInt16(rs.run(data)); if (!this.enabled) pcm.fill(0);   // 静音时照常出零帧，服务端靠它判断说完了
      this.#rms = rmsOf(pcm) / 32768; this.#at = performance.now();
      for (const cb of this.#cbs) cb(pcm);
    };
    source.connect(this.#node).connect(ctx.destination);   // 自身输出为静音；接到终点才能保证每个浏览器都驱动它
    mics.add(this); track.enabled = true;
  }
  onPcm(cb) { this.#cbs.add(cb); return () => this.#cbs.delete(cb); }
  get level() { return performance.now() - this.#at < 250 ? meter(this.#rms) : 0; }
  /** 只切换轨道，不重新申请，避免再次弹出授权框 */
  setEnabled(b) { this.enabled = !!b; this.track.enabled = [...mics].some(m => m.track === this.track && m.enabled); }
  close() {
    if (!mics.delete(this)) return;
    this.#cbs.clear(); this.#node.port.onmessage = null; this.#node.port.postMessage(0); this.#source.disconnect(this.#node); this.#node.disconnect();
    release(this.#cap);
  }
}

export async function openMic({ rate = 16000 } = {}) {
  ears?.stop();                                    // 系统听写和 getUserMedia 不能同时开，会互相静音
  const cap = capture ??= (context(), startCapture()); cap.n++;
  route(); wake();                                 // 以上都在第一个 await 之前，仍算在用户手势里
  try {
    const [parts] = await Promise.all([cap.ready, loaded()]);
    wake();                                        // 收音期间 WebKit 允许无手势启动
    return new Mic(cap, parts, rate);
  } catch (e) { release(cap); throw micError(e); }
}

/* ---------- 播放 ---------- */
export class Speaker {
  #node = null; #scope = null; #rs; #cbs = new Set(); #wait = [];
  #gen = 0; #fresh = true; #sent = 0; #log = [];   // 当前这一轮：编号、是否等新一轮、已送样本数、起止事件
  /** 还有声音没放完（含刚推入、尚在预缓冲的） */
  playing = false;
  constructor({ rate = RATE } = {}) {
    this.#rs = new Resampler(rate, context().sampleRate); speakers.add(this); route(); wake();
    loaded().then(() => {
      if (!speakers.has(this)) return;
      this.#node = new AudioWorkletNode(ctx, 'wuya-speaker', { numberOfInputs: 0, outputChannelCount: [1] });
      this.#node.port.onmessage = ({ data }) => this.#mark(data);
      this.#scope = new AnalyserNode(ctx, { fftSize: 1024 }); this.#node.connect(this.#scope).connect(ctx.destination);
      for (const m of this.#wait.splice(0)) this.#node.port.postMessage(m);
    }, e => { console.warn('音频模块加载失败', e); this.close(); });
  }
  push(pcm) {
    if (!pcm.length || !speakers.has(this)) return;
    if (this.#fresh) { this.#fresh = false; this.#gen++; this.#sent = 0; this.#log = []; this.#rs.reset(); }
    const x = this.#rs.run(toFloat(pcm)); if (!x.length) return;
    this.#sent += x.length; this.#post({ gen: this.#gen, pcm: x }); this.#set(true);
  }
  /** 立刻停声并归零；要拿 playedMs 做截断，得在它之前读 */
  flush() { this.#wait = []; this.#post({}); this.#fresh = true; this.#log = []; this.#set(false); }
  /** 自上次 flush / 播完以来，用户真正听到的毫秒数：扣除断流空档和输出延迟，不会超过已推入的时长 */
  get playedMs() {
    const t = (ctx.currentTime - latency()) * ctx.sampleRate; let n = 0;
    for (const e of this.#log) { if (e.frame > t) break; n = e.on ? e.played + t - e.frame : e.played; }
    return Math.floor(Math.min(n, this.#sent) / ctx.sampleRate * 1000);
  }
  get level() {
    if (!this.playing || !this.#scope || ctx.state !== 'running') return 0;
    const x = new Float32Array(1024); this.#scope.getFloatTimeDomainData(x); return meter(rmsOf(x));
  }
  /** cb('speaking' | 'idle') → off */
  onState(cb) { this.#cbs.add(cb); return () => this.#cbs.delete(cb); }
  close() {
    if (!speakers.has(this)) return;
    this.flush(); this.#post({ close: true }); speakers.delete(this); this.#cbs.clear();
    setTimeout(() => this.#scope?.disconnect(), 100);   // 等淡出放完
    route(); park();
  }
  #post(m) { if (this.#node) this.#node.port.postMessage(m); else if (m.pcm) this.#wait.push(m); }
  #mark(e) {
    if (e.gen !== this.#gen || this.#fresh) return;    // flush 之前的旧消息
    this.#log.push(e);
    // 播空后稍等：网络抖动时后续数据还会来，算同一轮
    if (!e.on) setTimeout(() => { if (e.gen === this.#gen && !this.#fresh && e.played === this.#sent) { this.#fresh = true; this.#set(false); } }, latency() * 1000 + 250);
  }
  #set(on) { if (on === this.playing) return; this.playing = on; for (const cb of this.#cbs) cb(on ? 'speaking' : 'idle'); }
}

/* ---------- 系统朗读 ---------- */
// 朗读走系统自己的音频通道，网页的回声消除管不到它，所以朗读期间和余音里两种耳朵都不收
const synth = { on: false, until: 0, cancelled: -1e9 };
export const hushed = () => synth.on || synth.hold || performance.now() < synth.until;
/** 先不收音，等他读完“会发给谁”。和朗读时的 hush 分开记，念完一句不会把它冲掉 */
export function hold(on) { synth.hold = on; }
export function hush(on) { synth.on = on; if (!on) synth.until = performance.now() + 300; }

const ODD = /^(Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)\b/, langOf = v => (v.lang || '').replace('_', '-').toLowerCase();
/** 用哪个声音念，按先后排好。全是本机声音的（Safari）和列表还没到的，交给系统：用的是他在系统里选的那个。
 *  混着联网声音的（Chrome、Edge）先挑本机的：“Google 普通话”要连 Google，连不上时不出声，也不报错 */
export function voicesFor(lang, all = globalThis.speechSynthesis?.getVoices?.() || []) {
  const L = lang.toLowerCase(), same = all.filter(v => langOf(v) === L), mine = same.length ? same : all.filter(v => langOf(v).split('-')[0] === L.split('-')[0]);
  if (!mine.length || all.every(v => v.localService)) return [null];
  const score = v => (v.localService ? 8 : 0) - (ODD.test(v.name) ? 4 : 0) + (v.default ? 2 : 0) + (/premium|enhanced|高音质|优化音质/i.test(v.name) ? 1 : 0);
  return mine.sort((x, y) => score(y) - score(x));
}
/** 这么久还没开始就当念不出来，有别的声音就换一个；只有这一个声音，或者是要联网的声音，多等一会儿：有的要两三秒才出声。连着两句没出声，歇一会儿再试。LONG：开始以后最多念这么久；念完得比 LEAST_MS 还快，等于没念 */
const START = 2000, PATIENT = 6000, REST = 60e3, LONG = n => 3000 + 400 * n, LEAST_MS = n => 40 * n;
export class SynthMouth {
  static get supported() { return typeof globalThis.speechSynthesis === 'object' && !!speechSynthesis; }
  /** 每句念完说一声结果：{ ok 有没有真的出声, wait 多久才开始, ms 念了多久 }。被叫停的不说 */
  lang = 'zh-CN'; speaking = false; onSaid = null;
  #q = []; #run = 0; #busy = false; #cbs = new Set(); #cut = null; #mute = new Set(); #dead = 0; #rest = 0; #now = '';
  speak(sentence) { const s = sentence.trim(); if (!s) return; if (performance.now() < this.#rest && !(synth.good > this.#rest - REST)) { this.onSaid?.({ ok: false, wait: 0, ms: 0 }); return; } this.#q.push(s); this.#set(true); if (!this.#busy) this.#loop(); }
  stop() { this.#q = []; this.#now = ''; this.#run++; this.#busy = false; this.#cut?.(); this.#set(false); }
  /** 他开口了：还没出声的收回来，等他说完再念。已经在出声的不动，返回空的 */
  take() { if (!this.speaking || synth.on) return []; const L = [this.#now, ...this.#q].filter(Boolean); this.#now = ''; this.stop(); return L; }
  /** cb('speaking' | 'idle') → off */
  onState(cb) { this.#cbs.add(cb); return () => this.#cbs.delete(cb); }
  async #loop() {
    const run = this.#run, mine = () => run === this.#run; this.#busy = true;
    while (this.#q.length) {
      const text = this.#now = this.#q.shift(); let r = null;
      for (let k = 0; k < 2 && !r?.ok && !(r?.hung && voicesFor(this.lang).length < 2); k++) {        // 没出声就换个声音再念一次。只有这一个声音、又是等不来的，不再等第二遍
        for (let w; mine() && (w = synth.who && synth.who !== this ? 60 : synth.cancelled + 250 - performance.now()) > 0;) await new Promise(f => setTimeout(f, w));      // 另一张嘴（试听）正念着就等它念完：排在它后面的话，等的工夫会被当成没出声。iPadOS 27 之前，cancel 之后紧接着的 speak 会被一起丢掉
        if (!mine()) return; r = await this.#say(text).catch(() => ({ ok: false, wait: 0, ms: 0 })); if (!mine()) return;      // 哪一步抛错都当没念出来：不接住的话，嘴会一直“忙着”，以后再也不出声
      }
      this.#now = ''; this.#dead = r.ok ? 0 : this.#dead + 1; if (this.#dead >= 2) { this.#rest = performance.now() + REST; this.#q = []; } this.onSaid?.(r);
    }
    this.#busy = false; this.#set(false);
  }
  #say(text) {
    const L = voicesFor(this.lang), v = L.find(v => !this.#mute.has(v?.name)) ?? L[0], t0 = performance.now(); let at = 0, timer = 0;
    return new Promise(res => {
      const u = this.u = new SpeechSynthesisUtterance(text); synth.who = this;      // 留着引用，否则可能被回收而收不到 end
      const done = (ok, cut) => { clearTimeout(timer); synth.who = null; u.onstart = u.onboundary = u.onend = u.onerror = this.#cut = null; if (cut) { speechSynthesis.cancel(); synth.cancelled = performance.now(); } if (ok) { synth.on = false; synth.good = performance.now(); synth.until = performance.now() + 800; } else this.#off(); if (ok) this.#mute.delete(v?.name); else if (ok === false) this.#mute.add(v?.name); if (this.#mute.size >= L.length) this.#mute.clear(); res({ ok: !!ok, hung: !!cut, wait: (at || performance.now()) - t0, ms: at ? performance.now() - at : 0 }); };
      u.lang = v?.lang || this.lang; try { if (v) u.voice = v; } catch { /* 用系统的 */ } this.#cut = () => done(null, true);
      u.onstart = u.onboundary = () => { if (at) return; at = performance.now(); synth.on = true;      // 真的出了声才把耳朵堵上：还没出声、卡住了，他说的话照样要听见
        clearTimeout(timer); timer = setTimeout(() => done(true, true), LONG(text.length)); };      // 进后台等情况下 end 可能永远不来
      u.onend = () => done(performance.now() - (at || t0) > LEAST_MS(text.length)); u.onerror = () => done(at > 0 && performance.now() - at > LEAST_MS(text.length));
      timer = setTimeout(() => done(false, true), L.length > 1 && v?.localService ? START : PATIENT); if (speechSynthesis.paused) speechSynthesis.resume(); try { speechSynthesis.speak(u); } catch { done(false); }      // 从后台回来可能停在暂停上
    });
  }
  /** 声音停了：再等一小会儿让余音过去，耳朵就打开 */
  #off() { if (synth.on && !synth.who) { synth.on = false; synth.until = performance.now() + 300; } }
  #set(on) {
    if (on === this.speaking) return;
    this.speaking = on; if (!on) { this.#off(); synth.until = Math.min(synth.until, performance.now() + 300); }
    for (const cb of this.#cbs) cb(on ? 'speaking' : 'idle');
  }
}

/* ---------- 系统听写 ---------- */
const Recognition = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
const FATAL = {
  'not-allowed': '没有语音识别权限：请允许使用麦克风和语音识别', 'service-not-allowed': '系统听写现在用不了。可以打字，或在设置里换成 Gemini、OpenAI 的语音',
  'audio-capture': '没有找到可用的麦克风', 'language-not-supported': '语音识别不支持当前语言',
};

/** 回调不会在 start() 返回前触发，stop() 之后也不再触发 */
/** iPadOS 27 的毛病：同一个页面里第二次起听写就收不到声音，也不报错（WebKit 326069）。分不清是坏了还是他没说话，只提醒一次 */
const goesDeaf = () => navigator.maxTouchPoints > 1 && /Version\/27\./.test(navigator.userAgent);
export class BrowserEars {
  static get supported() { return !!Recognition(); }
  #h = null; #r = null; #clock = 0; #from = 0; #last = 0; #retry = 0; #fails = 0; #heard = false; #done = 0; #interim = ''; #ever = false; #mute = 0;
  start(h) {
    this.stop(); this.#h = h;
    if (capture || !BrowserEars.supported) { setTimeout(() => this.#fail(h, 'mic', capture ? 'microphone in use' : 'unsupported', capture ? '麦克风正在被实时语音使用，先关掉它' : '这个浏览器没有语音识别')); return; }
    ears?.stop(); ears = this; route(); this.#fails = this.#retry = 0;
    this.#clock = setInterval(() => this.#tick(), 200); this.#tick();   // 首次启动要在用户手势里
  }
  stop() {
    this.#h = null; clearInterval(this.#clock); this.#detach();
    if (ears === this) { ears = null; route(); }
  }
  #fail(h, code, msg, hint) { if (this.#h !== h) return; this.stop(); h.onError?.(new ProviderError(code, msg, hint)); }
  #detach() { const r = this.#r; this.#r = null; if (r) { r.onresult = r.onerror = r.onend = null; try { r.abort(); } catch { /* 已经结束 */ } } }
  #tick() {
    const now = performance.now(), want = !document.hidden && !hushed();
    if (!this.#r) { if (want && now >= this.#retry) this.#open(now); return; }
    // WebKit 有时放过声音后就不再给结果，也不报错不结束，只能定时重开
    if (!want || now - this.#last > 15000) { if (want && this.#ever && !this.#heard && ++this.#mute === 2 && goesDeaf()) this.#h.onDeaf?.(); this.#detach(); this.#settle(); this.#retry = now + 300; }
    else if (this.#interim && now - this.#last > 2000) { this.#last = now; this.#r.stop(); }   // 迟迟不给最终结果：主动收尾
  }
  #open(now) {
    const r = new (Recognition())(), h = this.#h; let code = '';
    this.#r = r; this.#from = this.#last = now; this.#heard = false; this.#done = 0; this.#interim = '';
    r.lang = h.lang || 'zh-CN'; r.continuous = r.interimResults = true;
    r.onresult = e => {
      if (hushed()) return;
      this.#last = performance.now(); this.#heard = this.#ever = true; this.#mute = 0; let final = '', interim = '';
      for (let i = this.#done; i < e.results.length; i++) { const t = e.results[i][0]?.transcript || ''; if (e.results[i].isFinal) { final += t; this.#done = i + 1; } else interim += t; }
      this.#interim = interim.trim();
      if (final.trim()) h.onFinal(final.trim());
      if (this.#interim && this.#r === r) h.onPartial?.(this.#interim);
    };
    const over = () => {
      if (this.#r !== r) return; this.#r = null; this.#settle(); if (this.#h !== h) return;
      // 没听到话而结束不算失败；一开就断则逐次放慢，连续 5 次放弃
      const ok = this.#heard || document.hidden || (code !== 'network' && performance.now() - this.#from > 1500);
      this.#fails = ok ? 0 : this.#fails + 1;
      if (this.#fails >= 5) return code === 'network' ? this.#fail(h, 'network', code, '语音识别服务连不上，请检查网络') : this.#fail(h, 'mic', code || 'ended', '语音识别反复中断，请重新打开或改用实时语音');
      this.#retry = performance.now() + (ok ? 200 : 200 * 2 ** this.#fails);
    };
    r.onend = over;
    // 不是 https 时系统听写也报“没有权限”，可用户怎么允许都没用，要说真正的原因
    r.onerror = e => { code = e.error; if (FATAL[code]) this.#fail(h, 'mic', code, globalThis.isSecureContext === false && /not-allowed/.test(code) ? NEED_HTTPS : FATAL[code]); else over(); };   // WebKit 出错后不一定再发 end
    try { r.start(); } catch (e) { code = e.name; over(); }
  }
  /** 会话断了但还有没定稿的文字：当作最终结果交出去，不丢话 */
  #settle() { const t = this.#interim; this.#interim = ''; if (t && !hushed()) this.#h?.onFinal(t); }
}

/* ---------- 端点检测 + 云端转写 ---------- */
// 以 40 ms 帧计：预录 6 帧，连续 3 帧响算开口，静默 14 帧（560 ms）算说完，响声不足 6 帧（240 ms）丢弃，最长 300 帧（12 s）。断早了不要紧：他接着说，前后几段会拼在一起再问
const PRE = 6, ONSET = 3, HANG = 14, LEAST = 6, MOST = 300;
/** 听写最多等这么久：太久没回来就当没听成，请他再说一遍，比让他干等一分钟强 */
const SLOW = s => 10e3 + 1200 * s, NOISY = 3, SPARSE = 5000;      // 连着 NOISY 段都没听出话：多半是一直有响声，这时每 SPARSE 毫秒才送一次，中间的攒在一起，一段都不丢
// 响不响：先滤掉 150 Hz 以下的嗡嗡声；底噪取最近 4 秒里排在一成处的那一帧。他说着的时候，还得有他自己音量的一成：旁边的人声、风扇声小得多，不算他还在说
const HP = .945, FLOOR = .1, ON = 3.2, KEEP = 2, NEAR = .1;

export function wav16k(frames, rate) {
  const all = new Int16Array(frames.reduce((n, f) => n + f.pcm.length, 0)); let at = 0; for (const f of frames) { all.set(f.pcm, at); at += f.pcm.length; }
  const pcm = rate === 16000 ? all : toInt16(new Resampler(rate, 16000).run(toFloat(all)));
  const head = new DataView(new ArrayBuffer(44)), str = (o, s) => { for (let i = 0; i < 4; i++) head.setUint8(o + i, s.charCodeAt(i)); }, u32 = (o, v) => head.setUint32(o, v, true), u16 = (o, v) => head.setUint16(o, v, true);
  str(0, 'RIFF'); u32(4, 36 + pcm.byteLength); str(8, 'WAVE'); str(12, 'fmt '); u32(16, 16); u16(20, 1); u16(22, 1); u32(24, 16000); u32(28, 32000); u16(32, 2); u16(34, 16); str(36, 'data'); u32(40, pcm.byteLength);
  return new Blob([head, pcm], { type: 'audio/wav' });
}

/**
 * 确认有人在说话时回调 onPartial('')（此时还没有文字），随后必有一次 onFinal（没听清时为空串）或 onError。
 * mic 归它所有：stop() 会关掉麦克风，之后不再回调；要重新听就新建一个。
 */
export class VadEars {
  #mic; #transcribe; #h = null; #off = null; #jobs = Promise.resolve();
  #buf = []; #floor = []; #talking = false; #told = false; #wait = 0; #empty = 0; #sentAt = -1e9; #saved = []; #said = 0; #later = 0; #base = 0; #past = [0, 0];
  /** 定稿就是一句说完了：已经静了半秒多，又等了一趟听写。不用再等他是不是还有话 */
  ends = true;
  constructor({ mic, transcribe }) { this.#mic = mic; this.#transcribe = transcribe; }
  start(h) {
    this.#halt(); h = this.#h = { ...h, ctl: new AbortController() };          // 每次 start 是独立的一轮，旧一轮的转写结果回来时作废
    this.#buf = []; this.#floor = [0.005]; this.#talking = this.#told = false;
    const { track } = this.#mic, lost = () => { if (this.#h === h) { this.stop(); h.onError?.(new ProviderError('mic', 'track ended', '麦克风断开了，请重新打开')); } };
    const off = this.#mic.onPcm(pcm => this.#frame(pcm)); track.addEventListener('ended', lost);
    this.#off = () => { off(); track.removeEventListener('ended', lost); };
    if (track.readyState === 'ended') setTimeout(lost);
  }
  get level() { return this.#mic.level; }
  stop() { this.#halt(); this.#mic.close(); }
  #halt() { this.#h?.ctl.abort(); this.#h = null; this.#off?.(); this.#off = null; this.#buf = []; this.#saved = []; this.#wait = this.#empty = this.#said = 0; clearTimeout(this.#later); }
  /** 滤掉低频以后有多响。声音一停，滤波器会拖一点尾巴：每帧开头那几毫秒不算，不然两下短响会算成三帧 */
  #loud(p) { let [a, y] = this.#past, s = 0; const skip = p.length >> 2; for (let i = 0; i < p.length; i++) { y = HP * (y + p[i] - a); a = p[i]; if (i >= skip) s += y * y; } this.#past = [a, y]; return Math.sqrt(s / (p.length - skip)) / 32768; }
  /** 他这一句大概多响：响的那些帧里排在八成处的。刚开口还说不准，算 0 */
  #voice() { const v = this.#buf.filter(f => f.loud).map(f => f.rms).sort((a, b) => a - b); return v.length < 8 ? 0 : v[Math.floor(v.length * .8)]; }
  #frame(pcm) {
    const rms = this.#loud(pcm), deaf = !this.#mic.enabled || hushed();
    if (!deaf && (rms || this.#floor.length > 1)) { this.#floor.push(rms); if (this.#floor.length > 100) this.#floor.shift(); }
    // 他说着的时候，底噪用开口那一刻的：拿他自己的声音来估，一句说得平一点，没说完就会当他停了。响了四秒还不停，才重新估：多半是开了风扇
    const base = this.#talking && this.#buf.length < 100 ? this.#base : this.#base = this.#floor.slice().sort((a, b) => a - b)[Math.floor(this.#floor.length * FLOOR)], loud = !deaf && rms > Math.max(this.#talking ? 0.0013 : 0.002, base) * (this.#talking ? KEEP : ON) && (!this.#talking || rms > NEAR * this.#voice());
    const b = this.#buf; b.push({ pcm, rms, loud });
    if (!this.#talking) {
      if (b.length >= ONSET && b.slice(-ONSET).every(f => f.loud)) { this.#talking = true; for (const f of b.slice(0, -ONSET)) f.loud = false; }      // 之前零星响的几下不算在他头上
      else if (b.length >= PRE + ONSET) b.shift();
      return;
    }
    const quiet = b.length - 1 - b.findLastIndex((f, i) => f.loud && (b[i - 1]?.loud || b[i + 1]?.loud));      // 孤零零响一下的（敲键盘、放杯子）不算他还在说
    if (!this.#told && b.slice(0, b.length - quiet + PRE).filter(f => f.loud).length >= LEAST) { this.#told = true; this.#h.onPartial?.(''); if (!this.#h) return; }      // 只数真会送出去的那一段：报过“有人在说话”，就一定有下文
    if (quiet >= HANG) { this.#emit(b.length - quiet + PRE, quiet); this.#buf = b.slice(-PRE); this.#talking = false; }
    else if (b.length >= MOST) {                    // 太长：在最后 3 秒里最安静的地方断开，不切碎字
      let cut = b.length - 75; for (let i = cut; i < b.length; i++) if (b[i].rms < b[cut].rms) cut = i;
      this.#emit(cut);
    }
  }
  #emit(n, quiet = 0) {
    const frames = this.#buf.splice(0, n), h = this.#h, end = performance.now() - quiet * FRAME * 1000, ms = Math.round((frames.findLastIndex(f => f.loud) - frames.findIndex(f => f.loud) + 1) * FRAME * 1000), told = this.#told; this.#told = false;
    if (frames.filter(f => f.loud).length < LEAST && !told) return;
    clearTimeout(this.#later); const rest = this.#sentAt + SPARSE - performance.now(); this.#saved.push(...frames); this.#said += ms;
    if (this.#empty >= NOISY && rest > 0 && this.#saved.length < MOST) { this.#later = setTimeout(() => { if (this.#h === h) this.#send(h, end); }, rest); return; } this.#send(h, end);
  }
  /** 送去听写。每句说完马上送，不排队等前一句：前一句卡住了，不能把后面的都堵着；交出去还是先说的在前 */
  #send(h, end) {
    const frames = this.#saved.splice(0), ms = this.#said; this.#said = 0; this.#sentAt = performance.now(); this.#wait++; h.onSent?.(); let t; const late = new Promise((_, no) => { t = setTimeout(() => no(new ProviderError('server', 'dictation too slow', '听写太慢')), SLOW(frames.length * FRAME)); });
    const got = Promise.race([(async () => this.#transcribe(wav16k(frames, this.#mic.rate), h.lang, h.ctl.signal))(), late]).then(x => [String(x || '').trim(), null], e => ['', netError(e)]).finally(() => clearTimeout(t));
    const job = async () => {
      const [text, err] = await got; if (this.#h !== h) return; this.#wait--; this.#empty = text ? 0 : this.#empty + 1;
      if (err) (h.onMiss || h.onError)?.(err, this.#told || this.#wait > 0); else h.onFinal(text, this.#told || this.#wait > 0, { ms, ago: Math.max(0, performance.now() - end), by: 'net' });      // 第二个：他已经在说下一句了
    };
    this.#jobs = this.#jobs.then(job, job);
  }
}

/* ---------- 切句 ---------- */
const ABBR = /(?:^|[^A-Za-z])(?:[A-Za-z]|e\.g|i\.e|etc|vs|cf|fig|eq|approx|mr|mrs|ms|dr|prof)$/i;
/** 去掉念出来会很怪的 Markdown 记号、网址和表情 */
const speakable = s => s
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/[^\s，。；！？）]+/g, '')
  .replace(/^\s*(?:(?:#{1,6}|>|[-+*])\s+)+/, '').replace(/\*\*|__|~~|`+/g, '')
  .replace(/([\w)])(\s?)\*\2(?=[\w(])/g, '$1×').replace(/\*|(?<!\w)_|_(?!\w)/g, '').replace(/\s*\|\s*/g, '，')
  .replace(/\p{Extended_Pictographic}[\u200d\ufe0f]*/gu, '').replace(/\s+/g, ' ')
  .replace(/^[\s”’」』）)，,、。；;：:!?！？…]+|[\s，,]+$/g, '');

/** 流式切句：push 任意碎片，凑成一句就回调一次；end() 交出剩余并复位。第二个参数是给人看的：从逗号断开的，逗号还在 */
export function sentencer(onSentence) {
  let buf = '';
  const cut = last => {
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i], next = buf[i + 1] ?? ''; let end = false;
      if ((c === '.' || c === ',') && !next && !last) return;          // 3.14 还是句号，要看下一个字符
      if ('。！？；\n'.includes(c)) end = true;
      else if ('!?;'.includes(c)) end = !/[\w=&/]/.test(next);          // != 、网址参数不断
      else if (c === '.') end = (!next || /[\s"')\]”’」』）\u3000-\u9fff\uff00-\uffef]/.test(next)) && !/^\s*\d+$/.test(buf.slice(0, i)) && !ABBR.test(buf.slice(0, i));
      else if (i >= 24) end = c === '，' || (c === ',' && !/\d/.test(next));
      if (!end) continue;
      while (/^[。！？!?…”’」』）)"']/.test(buf.slice(i + 1))) i++;      // 连续标点和收尾引号归前一句
      const s = speakable(buf.slice(0, i + 1)), c1 = buf[i] === '，' ? '，' : buf[i] === ',' ? ', ' : ''; buf = buf.slice(i + 1); i = -1;
      if (/[\p{L}\p{N}]/u.test(s)) onSentence(s, s + c1);
    }
  };
  return {
    push(delta) { buf += delta; cut(false); },
    end() { cut(true); const s = speakable(buf); buf = ''; if (/[\p{L}\p{N}]/u.test(s)) onSentence(s); },
  };
}

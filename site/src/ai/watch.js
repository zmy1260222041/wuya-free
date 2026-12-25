// 问出一句之后，看他在做什么，估计他想到哪了，决定下一步。没有按钮，动笔、停笔、说话、不出声就是他的回答。
// 只看行为，不看内容：内容由“脑”在他停下来以后读一次。纯逻辑，不碰界面、画布和网络，换平台可以原样搬走。
//
// 在写、在说 → 他在想，不出声。写完停一会儿 → 读一次。一笔没动、也没说话 → 问他要展示还是先放下。
// 写过又停住的，先回应他写的，不急着问要不要展示。征询之后还是没动静 → 先放下，他接着写就再捡回来。

/** 起始值（毫秒）。依据和把握见 docs/guiding.md；调节奏就改这里 */
export const WAIT = {
  owe: 8000,         // 打开时图还是空的：等他画了几样、停这么久，补看第一眼
  intro: 6000,       // 第一次用免费模型：先让他看清内容会发给谁，再看图
  see: 2000, glyph: 250,      // 读题：先看到要 2 秒，再按每个字 1/4 秒算。下面几个都从读完起算
  offer: 25e3,                // 一直没动静，多久去问一声。沉默不等于不会，所以只是问，不当成答错
  hard: 12e3,                 // 图上推不出来的（没学过的事实），干等没有用
  wrote: 40e3,                // 写过几笔又停住的，多等一会儿
  cap: 120e3,                 // 一直在平移、缩放找线索，最多等这么久
  steady: 1500,               // 画面还在动就先不出声
  drop: 40e3,                 // 征询之后多久没回应算先放下
  told: 45e3,                 // 展示完，读完之后再留这么久给他琢磨
  read: 3500,                 // 写完停多久才去读：更短的停顿多半是在想下一个字
  reply: 1500,                // 征询之后只写了一两个字：多半是答复，早点读
  late: 180e3,                // 没回应而放下的，这么久之内又写到旁边来，自动接上
  offers: 2,                  // 同一问最多征询几次
};
/** 口令（“展示”15 笔、“放下”11 笔、“？”2 笔）是一口气写的短短一串 */
const CMD = { strokes: 30, gap: 1800, slow: 3500 };      // slow：刚征询过，两个字之间想得久一点也算一口气

export class Watch {
  constructor(now = () => performance.now()) { this.now = now; this.last = now(); this.c = 0; this.end(); }
  /** 一句话摆到他面前了。len：几个字；hard：图上推不出来的；told：已经展示了，等他自己写 */
  begin(id, { len = 0, hard = false, told = false } = {}) {
    if (this.id !== id) { this.end(); this.t0 = this.now(); }
    Object.assign(this, { id, hard, told, start: this.c + WAIT.see + len * WAIT.glyph, out: -1e9, eye: -1e9, offered: 0, reply: false, was: false, unread: 0, again: 0, slow: 1, mum: false, nudge: '', wrote1: 0, burst: [], lastAt: -1e9 });
  }
  end() { Object.assign(this, { id: null, ids: new Set(), burst: [], lastAt: -1e9, wrote: 0, wrote1: 0, erased: 0, bursts: 0, pause: 0, offers: 0, reads: 0, others: 0, first: 0, unread: 0, offered: 0, reply: false, nudge: '', slow: 1 }); }
  /** 他的钟：导师在说、在读，他手上正画着、嘴里正说着，页面不在眼前，都不走。每次最多走 1.5 秒：设备睡了一觉不算他沉默 */
  tick(held) { const t = this.now(), d = Math.min(1500, t - this.last); this.last = t; if (!held) this.c += d; }
  /** 离开了一阵又回来：从头等 */
  fresh() { if (this.id) { this.start = Math.max(this.start, this.c); this.out = Math.min(this.out, this.c); this.eye = this.c; if (this.offered) this.offered = Math.max(this.c, 1); } }

  /** 落了一笔新的 */
  ink(id) {
    if (!this.id) return; const n = this.now(), gap = n - this.lastAt; if (!this.first) this.first = n;
    if (gap > (this.reply || this.was ? CMD.slow : CMD.gap)) { this.burst = []; this.bursts++; if (this.wrote && this.lastAt > 0) this.pause = Math.max(this.pause, gap); }
    this.lastAt = n; this.burst.push(id); this.ids.add(id); this.wrote++; this.wrote1++; this.unread++; this.mum = false; this._act();
  }
  /** 擦、移动、撤销，或者开口说话、打字：在想，但没有新写的可读 */
  edit() { if (this.id) { this.erased++; this._act(); } }
  speak() { this.mum = false; if (this.id) { this.wrote1++; this._act(); } }
  _act() { if (!this.first) this.first = this.now(); this.out = Math.max(this.c, 1); this.nudge = ''; if (this.offered) { this.offered = 0; this.reply = true; } }
  look() { this.eye = this.c; }
  /** 他说“让我再想想” */
  wait() { this.mum = true; this.offered = 0; this.reply = false; this.slow = 2; this.out = Math.max(this.c, 1); }
  offer() { this.offered = Math.max(this.c, 1); this.offers++; this.reply = false; this.nudge = ''; }
  /** 刚写下的这一小串，如果短到可能是口令，就是哪几笔。has：图上现有的，已经撤销的不算 */
  cmd(has) { const L = has ? this.burst.filter(i => has.has(i)) : this.burst; return L.length && L.length <= CMD.strokes ? L.slice() : null; }
  /** 读的时候他又接着写了，那次不作数：下次多等一会儿再读，边写边停的人才等得到回音 */
  redo() { this.again = Math.min(2.4, this.again + 1); this.unread = Math.max(1, this.unread); this.reply ||= this.was; }
  /** 没读成（断网、限流）：他写的还没人看过 */
  missed() { if (this.id) { this.unread = Math.max(1, this.unread); this.reply ||= this.was; } }
  /** 交给“脑”去读了：之前写的算看过 */
  took() { this.unread = 0; this.reads++; const r = this.was = this.reply; this.reply = false; return r; }

  /** 现在该做什么：read 读他写的 | nudge 说出上次读完留着的那句 | offer 征询 | drop 先放下 | end 展示之后收尾 | '' 接着等 */
  due() {
    if (!this.id) return ''; const c = this.c, W = WAIT;
    if (this.unread) return c - this.out >= (this.mum ? W.offer : this.reply && this.cmd() ? W.reply : W.read * (1 + this.again)) ? 'read' : '';
    const from = Math.max(this.start, this.out, this.offered), idle = c - from, seen = c - Math.max(from, this.eye);
    if (this.offered) return seen >= W.drop || idle >= W.drop * 3 ? 'drop' : ''; if (seen < W.steady) return '';
    const n = this.told ? W.told : (this.wrote1 ? W.wrote : this.hard ? W.hard : W.offer) * this.slow; if (seen < (this.nudge ? W.offer : n) && idle < W.cap) return '';
    return this.nudge ? 'nudge' : this.told ? 'end' : this.offers >= W.offers ? 'drop' : 'offer';
  }
  /** 说给“脑”听的行为摘要 */
  describe() {
    const s = ms => Math.round(ms / 1000), L = [`问出来 ${s(this.now() - this.t0)} 秒了`]; if (this.first) L.push(`${s(this.first - this.t0)} 秒后开始有动静`);
    if (this.wrote) L.push(`新写了 ${this.wrote} 笔，分 ${this.bursts} 段${this.pause > 3000 ? `，中间最长停过 ${s(this.pause)} 秒` : ''}`); if (this.erased) L.push(`擦改过 ${this.erased} 次`); return L.join('，');
  }
}

/* ---------- 一听就懂的短句，不用再问模型 ---------- */
const FILL = /[\s，。、；：？！…,.;:?!~～·"“”'‘’「」]|^(?:好的?[，,、 ]|嗯+|呃+|额+|啊+|哦+|噢+|唉+|哎+|那个?|就|你|请|麻烦|还是|要不|那就|我想|我要|我选|可以)+|(?:吧|啊|呀|哦|嘛|了|啦|呢|好了|一下|谢谢)+$/g;
export const bare = t => { let s = String(t ?? '').trim().toLowerCase(), p; do { p = s; s = s.replace(FILL, ''); } while (s !== p && s); return s; };
const has = (L, s) => L.some(x => x.test(s));
const THINK = '(?:想想?|想一想|想一会儿?|想会儿?|试试?|试一试|考虑考虑|来)';
const WAITS = [new RegExp(`^(?:先)?(?:别|不要?|不用)(?:急|讲|说|展示|告诉我?|放下|剧透)(?:着)?(?:先?让?我?(?:自己)?再?${THINK})?$`), new RegExp(`^(?:不用|不要|别)?(?:先)?(?:等等?|等一?等|等我(?:一会儿?|${THINK})?|稍等|慢着|且慢|(?:让我|我|再|自己|让我再|让我自己|让我先|我再|我自己|我先|我自己再)${THINK})(?:看)?$`), /^(?:想想|想一想|试试|试一试)$/];
const SHOW = [/^(?:要|需要|想要?)?(?:直接)?(?:给我|帮我|为我|跟我|和我)?(?:直接)?(?:展示|演示|揭晓|公布|揭晓答案|公布答案|讲|讲讲|讲解|说|解释|告诉|show|showme)(?:给我|给我看|给我听|我|答案|这个|出来|来看看|看看)*$/, /^(?:给我)?(?:看|要|听|想看|直接看|直接要)?答案(?:是什么)?$/, /^(?:我)?(?:没|还没)(?:学|听|见)过(?:这个|这些)?$/];
const SKIP = [/^不想(?:想|答|做|管|弄)?(?:这个|它)?$/, /^(?:先|暂时)?(?:把)?(?:这个(?:知识点)?|它)?(?:先)?(?:放下|放着|放一放|放一边|搁着|跳过|略过|pass|skip)(?:这个(?:知识点)?|它|不管)?$/, /^(?:先)?不管(?:它|这个)?$/, /^(?:算|过)$/, /^(?:以后|回头|待会儿?|等会儿?|晚点|下次)(?:再)?(?:想|看)$/], LATER = /^(?:以后|回头|待会儿?|等会儿?|晚点|下次)(?:再)?说$/;
const HINT = [/^(?:给我?)?(?:一?点|一?个|再给?点|再给?个|来点|来个|要)?(?:提示|线索|hint)$/, /^(?:我)?(?:不知道|不会|不懂|想不(?:出来?|到|起来|通|明白)|没想法|没思路|没头绪|卡住)$/];
// “好”“行”“嗯”答的是哪一半说不清，又可能是跟旁人说的；答案说出去收不回来，这些交给“脑”看上下文
const YES = /^(?:要|需要|展|yes)$/, NO = /^(?:(?:不|不用|不要|不需要|不必)(?:直接)?(?:展示|讲|说|告诉我?)?|没必要|no)$/;
// 整句看着像指令，其实是他要开口、正说到一半、在推算，在反问，或在答“会不会”
const NOT = /^(?:我?(?:想要?|要)(?:说|讲|讲讲|解释)(?:一下)?|还是说|可以(?:说|讲|解释)|(?:说|讲)好了|不会吧|算了?一下|过一下|要不|要不要.*|你(?:说|讲|觉得)呢)$/;
// 听写常把两个字的口令写成同音字：“展示”成了“战士”“战施”。只在刚问过他、整句就这么两个字时才这么认
const alike = s => s.replace(/^(直接)?[展战占站沾盏斩崭湛绽][示是事视式试市势施师士世誓适实时]$/, '$1展示').replace(/^(先)?[方房访防仿放][夏吓霞]$/, '$1放下');
/** 肯定是跟导师说的（“喂喂喂”常被听写成“呜呜呜”“为为为”），模型看走了眼当成旁人，程序也要替它回。只收整句就是这个意思的：打招呼、试麦克风、叫它、说不懂。
 *  “你好你好，请坐”“妈，你听得到我说话吗”“导师说明天开会”是跟别人说的，不算。拿不准的都不收，听模型的 */
const EAR = '(?:你|导师)?(?:现在|还)?(?:能|可以)?听(?:得|不|能)?(?:到|见|清)(?:楚)?(?:我(?:说话|说的话?|的声音)?|声音)?(?:了)?(?:吗|没有?|不|么)|(?:你)?(?:能|可以)?听不听得(?:到|见)(?:我(?:说话)?)?';
const HI = new RegExp(`^[嗯啊呃诶哎，,、。.！!？?~～\\s]*(?:(?:喂|餵|[呜为威微未唯味]{2,}|你好|您好|哈[喽啰罗咯]|嗨[喽咯]?|嘿|hello|hi|导师|老师|你?(?:还)?在(?:吗|不在)|有人(?:在)?吗|${EAR})[呀啊吗呢，,、。.！!？?~～\\s]*)+$`, 'i');
const MUTE = /^(?:你|导师)?(?:怎么|为什么)?(?:还是|一直|又)?(?:没(?:有)?(?:声音|反应|动静)|听不(?:到|见)(?:你(?:说话|的声音)?|声音)|不(?:理我|回我|回答我?|说话|出声))[了啊呀呢吗]*[。.！!？?]*$/, LOST = /^(?:我)?(?:还是|真的?|完全|有点|也|都)*(?:不|没)(?:太)?(?:懂|明白|理解)[了啊呀]?[。.！!？?]*$/;
/** 整句只有一串“呜呜呜”“为为为”：是“喂喂喂”听写走了样 */
export const WEI = /^[呜为威微未唯味]{2,}[。.，,！!？?]*$/;
/** 单单一声招呼，说不准是在招呼谁 */
export const GREET = /^(?:喂{1,2}|你好|您好|[，,。！!\s])+$/;
/** 在试麦克风、问它在不在：答“我在，听得到” */
export const hail = t => { const s = String(t ?? '').trim(); return HI.test(s) || MUTE.test(s); };
export const sure = t => { const s = String(t ?? '').trim(); return hail(s) || /(?:^|[，,。！!？?、\s])导师(?:$|[，,。！!？?、\s~～]|你|我(?!们)|请|教我|帮我看)/.test(s) || LOST.test(s) || /^为什么[呢啊呀]?[。.！!？?]*$/.test(s); };
/** 模型开口前先写的判断：“答：”是跟它说的，去掉再念。“答案……”是正文，不动 */
export const ANSWER = /^[\s【\[“"「]*答(?:[】\]”"」]*[：:]|[】\]”"」]|\s|$)\s*/;
/** 模型说“这句是跟旁边的人说的”的记号（“旁”，也认“旁人”）。后面带了标点、解释，只写了半个，或写成“这句像在跟旁边的人说”，也算 */
export const ASIDE = /^[\s“"「『（(【*]*旁人?(?![\p{L}\p{N}])|^.{0,12}(?:跟|和|对)(?:旁边的?|身边的?|别)人(?:在)?(?:说|讲|聊)/u;
/** 像是冲着导师说的：旁人聊天时放慢了，这样的句子也马上送去问模型。宁可多问，回不回由模型定。asked：正问着他，“我觉得……”“因为……”就是在答 */
export const toMe = (t, asked) => sure(t) || asked && /^[嗯呃啊哦那，,、\s]*(?:我(?:觉得|想|猜|认为|感觉|看)|应该|可能|大概|也许|因为|是不是|会不会|难道|答案)/.test(String(t ?? '')) || /导师|老师|你(?:好|能|会|在|是|看|觉得|怎么|知道|说呢|听)|听(?:得|不|能)?(?:到|见)|(?:帮|教|告诉|问)我|我(?:想|要)(?:学|问|知道|了解|弄懂|搞懂|画)|(?:不|没)(?:太)?(?:懂|明白|理解)|(?:这|那|我的?)(?:张|个|幅)?图|什么意思|为什么|什么是|是(?:什么|怎么)(?!时候)|怎么(?:形成|来的|回事|理解|算出)|需不需要|有什么(?:区别|用|关系)|没(?:有)?(?:声音|反应|动静|听见|听到)|不(?:理我|回我|说话|出声)/.test(String(t ?? ''));
/** 他这句短话是不是给导师的指令：show 展示 | skip 放下 | hint 要提示 | wait 让他自己再想 | next 换一个问 | null 不是，交给“脑”。offered：刚征询过 */
export function intent(text, offered = false) {
  const raw = String(text ?? '').trim(); if ([...raw].length > 16) return null; const s = (offered ? alike : String)(bare(raw.replace(/^(?:好[啊呀的]?|行|对|是的?|嗯)[，,、 ]\s*/, ''))), t = raw.replace(/[\s，。、；：？！…,.;:?!~～]/g, '').replace(/^[嗯呃啊那]+/, ''); if (NOT.test(t) || /^(?:不会|说|讲)$/.test(t) && !offered) return null;
  if (/^[嗯呃啊，,、\s]*(?:让|等)?我?(?:先|再)?(?:想(?:想|一想|一下|一会儿?|会儿)|等(?:下|一?会儿?))[。.]?$/.test(raw.replace(/^好[啊的]?[，,、 ]\s*/, ''))) return 'wait';
  { const P = raw.split(/[\s，,、。.！!]+/).filter(Boolean); if (P.length > 1 && P.every(p => intent(p) === 'wait')) return 'wait'; }
  { const u = t.replace(/^(?:导师|老师)/, '').replace(/^(.{2,}?)\1+$/, '$1'); if (u && u !== t && intent(u) === 'wait' || /^你?先?(?:(?:别|不要|不用)(?:说话|讲话|出声|吵|问我?)了?|停(?:停*|一?下|一停)|安静(?:点|一?下|一会儿?)?|闭嘴)$/.test(u)) return 'wait'; }      // “等一下等一下”“导师先别说”：听写常常不写标点
  if (!s) return offered && /^(?:我|那)?就?(?:想?要|需要)/.test(raw) ? 'show' : null;
  if (offered && NO.test(s)) return 'skip'; if (has(WAITS, s)) return 'wait'; if (/^(?:先)?(?:下一[个题]|换一?[个题]|换个问题|问我?(?:一个|别的|下一个)|再(?:问我?)?(?:来)?一个)(?:问题)?$/.test(s)) return 'next';
  if (!offered && /^(?:那)?(?:还是)?你(?:来)?说[吧呀啊]?$/.test(t)) return null; if (LATER.test(s)) return offered ? 'skip' : null;      // “你说”“回头再说”跟旁边的人也这么说：刚征询过才当口令
  if (has(SHOW, s)) return 'show'; if (has(SKIP, s)) return 'skip'; if (offered && YES.test(s)) return 'show';
  if (has(HINT, s)) return offered && !/提示|线索|hint/.test(s) ? 'show' : 'hint'; return null;
}

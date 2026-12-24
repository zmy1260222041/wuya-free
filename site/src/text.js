import { uid } from './board.js';

export const FONT = '"LXGW WenKai TC","Kaiti SC","STKaiti","KaiTi",serif';
const LH = 1.42;
let mctx;
const measure = (t, fs) => { mctx ||= document.createElement('canvas').getContext('2d'); mctx.font = `${fs}px ${FONT}`; return mctx.measureText(t).width; };

/** s 开头最多能放几个字符不超过 maxW（至少 1 个）。先翻倍再折半，不必把后面一大段也量一遍 */
function fit(s, fs, maxW) {
  let a = 1, b = 2; while (b < s.length && measure(s.slice(0, b), fs) <= maxW) { a = b; b *= 2; }
  for (b = Math.min(b, s.length); b - a > 1;) { const m = (a + b) >> 1; if (measure(s.slice(0, m), fs) <= maxW) a = m; else b = m; }
  return a;
}
/** 中西文混排断行：中文逐字、英文按词，避头标点 */
export function wrap(text, fs, maxW) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    const tk = para.match(/[A-Za-z0-9_@#$%&'’.\-+/=:²³°]+|\s+|[^\s]/gu) || [''];
    let cur = '', w = 0;      // w：cur 的宽度，逐段累加。每加一个字就重量整行的话，一行几万字会卡死
    for (const t of tk) {
      const d = measure(t, fs); let v = w + d; if (Math.abs(v - maxW) < fs * 3) v = measure(cur + t, fs);   // 快到边上时才量准（字距、连写的表情）
      if (cur && v > maxW && !/^[，。、；：？！）》」』”’,.;:?!)\]%]$/.test(t)) { const q = /[（「『“‘《(\[]$/.test(cur) && cur.length > 1 ? cur.slice(-1) : ''; lines.push((q ? cur.slice(0, -1) : cur).trimEnd()); cur = /^\s+$/.test(t) ? '' : q + t; w = cur ? d + (q ? measure(q, fs) : 0) : 0; }
      else { cur += t; w = v; }
      while (w > maxW * 1.35 && cur.length > 4) { const h = cur.slice(0, fit(cur, fs, maxW)); lines.push(h); cur = cur.slice(h.length); w -= measure(h, fs); }
    }
    lines.push(cur.trimEnd());
  }
  return lines;
}
export function layout(o) {
  if (o._k !== o.text + '|' + o.w + '|' + o.fs) {
    o._lines = wrap(o.text, o.fs, o.w); o._k = o.text + '|' + o.w + '|' + o.fs;
    const w = Math.max(...o._lines.map(l => measure(l, o.fs)), o.fs);
    o.bb = [-o.fs * 0.2, -o.fs * 0.1, w + o.fs * 0.2, o._lines.length * o.fs * LH + o.fs * 0.1];
  }
  return o;
}
export function relayout(o) { o._k = null; return layout(o); }

/** 这个倍数下画不画：太小看不清，太大满屏只剩一笔 */
export const legible = (o, k) => k * o.fs >= 0.6 && k * o.fs <= 1600;

/** 文字物体：origin 世界坐标为左上角 */
export function makeText(origin, s, text, { w = 260, fs = 19, c = 'ink', ...x } = {}) {
  return layout({ id: uid(), k: 'text', x: origin.x, xl: origin.xl, y: origin.y, yl: origin.yl, s, r: 0, z: 0, c, text, w, fs, bb: [0, 0, 0, 0], ...x });
}

/** reveal: 只显示前若干字，用于流式“书写” */
export function drawText(ctx, o, v, color, dpr, reveal = Infinity) {
  if (!legible(o, v.k)) return;
  layout(o);
  ctx.setTransform(v.a * dpr, v.b * dpr, -v.b * dpr, v.a * dpr, v.tx * dpr, v.ty * dpr);
  ctx.fillStyle = color; ctx.font = `${o.fs}px ${FONT}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  let left = reveal;
  o._lines.forEach((l, i) => {
    if (left <= 0) return;
    ctx.fillText(left >= l.length ? l : l.slice(0, Math.floor(left)), 0, (i + 0.5) * o.fs * LH);
    left -= l.length;
  });
}

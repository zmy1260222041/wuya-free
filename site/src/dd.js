// 双倍双精度（double-double）加减法。
// 物体锚点和相机中心用 hi+lo 两个 double 表示，约 31 位有效数字，
// 所以在画布上任何位置都能连续放大/缩小上万亿倍而不抖动。

/** (h,l) + x → [h,l] */
export function ddAdd(h, l, x) {
  const s = h + x;
  const bb = s - h;
  const e = (h - (s - bb)) + (x - bb) + l;
  const hi = s + e;
  return [hi, e - (hi - s)];
}

/** (ah,al) - (bh,bl) → double */
export function ddSub(ah, al, bh, bl) {
  const s = ah - bh;
  const bb = s - ah;
  const e = (ah - (s - bb)) - (bh + bb);
  return s + (e + (al - bl));
}

/** (h,l) / 2^k 的小数部分，用于网格相位；2 的幂除法是精确的 */
export function ddFrac(h, l, pow2) {
  const a = h / pow2, b = l / pow2;
  let f = (a - Math.floor(a)) + (b - Math.floor(b));
  return f - Math.floor(f);
}

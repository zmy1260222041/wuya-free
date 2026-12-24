import { ddAdd, ddSub } from './dd.js';

export const Z_MIN = 1e-12, Z_MAX = 1e12;
const clampZ = z => Math.min(Z_MAX, Math.max(Z_MIN, z));

/** 相机：屏幕中心对应的世界坐标（双倍双精度）+ 缩放（CSS 像素 / 世界单位） */
export class Camera {
  constructor(o = {}) {
    this.x = o.x || 0; this.xl = o.xl || 0;
    this.y = o.y || 0; this.yl = o.yl || 0;
    this.z = clampZ(o.z || 1);
    this.w = o.w || 1; this.h = o.h || 1;
  }
  clone() { return new Camera(this); }
  set(o) { this.x = o.x; this.xl = o.xl; this.y = o.y; this.yl = o.yl; this.z = clampZ(o.z); return this; }
  same(o) { return this.z === o.z && this.x === o.x && this.xl === o.xl && this.y === o.y && this.yl === o.yl && this.w === o.w && this.h === o.h; }
  toJSON() { return { x: this.x, xl: this.xl, y: this.y, yl: this.yl, z: this.z }; }

  /** 世界（双倍双精度）→ 屏幕 */
  sx(x, xl) { return ddSub(x, xl, this.x, this.xl) * this.z + this.w / 2; }
  sy(y, yl) { return ddSub(y, yl, this.y, this.yl) * this.z + this.h / 2; }

  /** 屏幕 → 世界，返回 {x,xl,y,yl} */
  world(px, py) {
    const [x, xl] = ddAdd(this.x, this.xl, (px - this.w / 2) / this.z);
    const [y, yl] = ddAdd(this.y, this.yl, (py - this.h / 2) / this.z);
    return { x, xl, y, yl };
  }
  /** 按屏幕像素平移（内容跟着手指走） */
  pan(dx, dy) {
    [this.x, this.xl] = ddAdd(this.x, this.xl, -dx / this.z);
    [this.y, this.yl] = ddAdd(this.y, this.yl, -dy / this.z);
  }
  /** 以屏幕点 (px,py) 为不动点缩放 */
  zoomAt(px, py, k) {
    const z0 = this.z, z1 = clampZ(z0 * k);
    if (z1 === z0) return;
    const f = 1 / z0 - 1 / z1;
    [this.x, this.xl] = ddAdd(this.x, this.xl, (px - this.w / 2) * f);
    [this.y, this.yl] = ddAdd(this.y, this.yl, (py - this.h / 2) * f);
    this.z = z1;
  }
  /** 把以 (x,y) 为中心、宽高 bw×bh（世界单位）的区域放进视口 */
  static fit(c, bw, bh, w, h, pad = 0.82, zMax = Z_MAX) {
    const z = Math.min((w * pad) / Math.max(bw, 1e-300), (h * pad) / Math.max(bh, 1e-300), zMax);
    return new Camera({ ...c, z, w, h });
  }
}

/** 物体（局部坐标）→ 屏幕 的仿射参数。k: 局部单位对应的屏幕像素 */
export function objView(o, cam) {
  const k = o.s * cam.z;
  return { tx: cam.sx(o.x, o.xl), ty: cam.sy(o.y, o.yl), k, a: k * Math.cos(o.r), b: k * Math.sin(o.r) };
}

/** 物体在屏幕上的轴对齐包围盒 [x0,y0,x1,y1] */
export function screenBox(o, cam) {
  const { tx, ty, a, b } = objView(o, cam), B = o.bb;
  if (b === 0) return [tx + B[0] * a, ty + B[1] * a, tx + B[2] * a, ty + B[3] * a];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 4; i++) {
    const lx = B[i & 1 ? 2 : 0], ly = B[i & 2 ? 3 : 1];
    const X = tx + lx * a - ly * b, Y = ty + lx * b + ly * a;
    if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
  }
  return [x0, y0, x1, y1];
}

/** van Wijk 平滑飞行：远距离先拉远再推近。返回 t∈[0,1] → Camera */
export function flight(from, to) {
  const rho = 1.35, r2 = rho * rho, r4 = r2 * r2;
  // 以放得更大的一端为参考点，保证落点/起点亚像素精确
  const ref = to.z >= from.z ? to : from;
  const w0 = from.w / from.z, w1 = to.w / to.z;
  const dx = ddSub(to.x, to.xl, from.x, from.xl), dy = ddSub(to.y, to.yl, from.y, from.yl);
  const u1 = Math.hypot(dx, dy);
  let S, at; // at(t) → [视野宽度, 离起点的位移比例, 离终点的位移比例]
  if (u1 < 1e-9 * Math.min(w0, w1)) {
    const k = Math.log(w1 / w0); S = Math.abs(k) / rho;
    at = t => [w0 * Math.exp(k * t), t, t - 1];
  } else {
    const L = Math.max(w0, w1, u1), a0 = w0 / L, a1 = w1 / L, u = u1 / L;
    const q0 = -Math.asinh((a1 * a1 - a0 * a0 + r4 * u * u) / (2 * a0 * r2 * u));
    const q1 = -Math.asinh((a1 * a1 - a0 * a0 - r4 * u * u) / (2 * a1 * r2 * u));
    S = (q1 - q0) / rho;
    at = t => {
      const s = t * S, c = Math.cosh(rho * s + q0);
      // 两端各用一个没有相消误差的公式，深层缩放时起止帧都不抖
      return [w0 * Math.cosh(q0) / c, (a0 / r2) * Math.sinh(rho * s) / c / u, -(a1 / r2) * Math.sinh(rho * (S - s)) / c / u];
    };
  }
  const ms = Math.min(1600, Math.max(260, S * 420));
  return {
    ms,
    at(t) {
      if (t >= 1) return to.clone();
      const [w, f0, f1] = at(t);
      const c = from.clone();
      const g = ref === to ? f1 : f0;
      [c.x, c.xl] = ddAdd(ref.x, ref.xl, dx * g);
      [c.y, c.yl] = ddAdd(ref.y, ref.yl, dy * g);
      c.z = clampZ(from.w / w);
      return c;
    },
  };
}

/** 缩放倍数的人类可读写法 */
export function zoomLabel(z) {
  const p = z * 100;
  if (p >= 1 && p < 10000) return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
  const e = Math.floor(Math.log10(z) + 1e-9), m = z / 10 ** e;
  const sup = String(Math.abs(e)).replace(/\d/g, d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[d]);
  if (e >= 0 && e < 5) return `×${Math.round(z).toLocaleString('en-US')}`;
  return `×${m.toFixed(1)}·10${e < 0 ? '⁻' : ''}${sup}`;
}

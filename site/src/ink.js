// 墨迹几何：Catmull-Rom 中心线 + 逐点半径。
// 所有子路径都保持同向（正面积），一次 nonzero fill 得到精确并集：没有接缝、半透明不叠色。

const TOL = 0.22;            // 屏幕像素级展平误差
const DIRECT = 48;           // 放大超过此倍数后改为按视口裁剪直接绘制
const LOD = 4;

/** 局部包围盒：取每段贝塞尔控制多边形 ± 半径，保证不小于真实范围 */
export function inkBox(p) {
  const n = p.length / 3, B = new Float64Array(10);
  let x0 = p[0] - p[2], y0 = p[1] - p[2], x1 = p[0] + p[2], y1 = p[1] + p[2];
  for (let i = 0; i < n - 1; i++) {
    segBez(p, i, B);
    const r = Math.max(B[8], B[9]);
    for (let j = 0; j < 8; j += 2) {
      if (B[j] - r < x0) x0 = B[j] - r; if (B[j] + r > x1) x1 = B[j] + r;
      if (B[j + 1] - r < y0) y0 = B[j + 1] - r; if (B[j + 1] + r > y1) y1 = B[j + 1] + r;
    }
  }
  return [x0, y0, x1, y1];
}

/** 第 i 段（点 i → i+1）的三次贝塞尔 [x0,y0,x1,y1,x2,y2,x3,y3,r0,r1]，切线按弦长限幅避免打结 */
export function segBez(p, i, out = new Float64Array(10)) {
  const n = p.length / 3, a = Math.max(0, i - 1) * 3, b = i * 3, c = (i + 1) * 3, d = Math.min(n - 1, i + 2) * 3;
  const bx = p[b], by = p[b + 1], cx = p[c], cy = p[c + 1];
  const l0 = Math.hypot(bx - p[a], by - p[a + 1]), l1 = Math.hypot(cx - bx, cy - by), l2 = Math.hypot(p[d] - cx, p[d + 1] - cy);
  // 非均匀 Catmull-Rom 切线
  let t1x = cx - bx, t1y = cy - by, t2x = t1x, t2y = t1y;
  if (l0 > 0 && l1 > 0) {
    const w = l0 + l1;
    t1x = ((bx - p[a]) / l0 * l1 + (cx - bx) / l1 * l0) / w * l1;
    t1y = ((by - p[a + 1]) / l0 * l1 + (cy - by) / l1 * l0) / w * l1;
  }
  if (l2 > 0 && l1 > 0) {
    const w = l1 + l2;
    t2x = ((cx - bx) / l1 * l2 + (p[d] - cx) / l2 * l1) / w * l1;
    t2y = ((cy - by) / l1 * l2 + (p[d + 1] - cy) / l2 * l1) / w * l1;
  }
  out[0] = bx; out[1] = by; out[2] = bx + t1x / 3; out[3] = by + t1y / 3;
  out[4] = cx - t2x / 3; out[5] = cy - t2y / 3; out[6] = cx; out[7] = cy;
  out[8] = p[b + 2]; out[9] = p[c + 2];
  return out;
}
export function bezAt(B, t) {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * B[0] + b * B[2] + c * B[4] + d * B[6], a * B[1] + b * B[3] + c * B[5] + d * B[7], B[8] + (B[9] - B[8]) * t];
}
const bend = B => Math.max(Math.hypot(B[0] - 2 * B[2] + B[4], B[1] - 2 * B[3] + B[5]), Math.hypot(B[2] - 2 * B[4] + B[6], B[3] - 2 * B[5] + B[7]));

/** 展平成 [x,y,r,...]，scale 为局部→屏幕倍数 */
export function flatten(p, scale) {
  const n = p.length / 3, out = [p[0], p[1], p[2]], B = new Float64Array(10);
  const skip = 0.45 / scale;
  let lx = p[0], ly = p[1];
  for (let i = 0; i < n - 1; i++) {
    segBez(p, i, B);
    const m = Math.min(32, Math.max(1, Math.ceil(Math.sqrt(0.75 * bend(B) * scale / TOL))));
    for (let j = 1; j <= m; j++) {
      const q = bezAt(B, j / m), last = i === n - 2 && j === m;
      if (!last && Math.hypot(q[0] - lx, q[1] - ly) < skip) continue;
      out.push(q[0], q[1], q[2]); lx = q[0]; ly = q[1];
    }
  }
  return out;
}

const TAU = Math.PI * 2;
/** 把展平后的折线轮廓写入 path（局部坐标） */
export function outline(path, f, scale) {
  const n = f.length / 3;
  const disc = i => { const r = Math.max(f[i * 3 + 2], 0.05 / scale); path.moveTo(f[i * 3] + r, f[i * 3 + 1]); path.arc(f[i * 3], f[i * 3 + 1], r, 0, TAU); path.closePath(); };
  if (n === 1) { disc(0); return path; }
  // 单位法线（左侧）
  const nx = new Float64Array(n - 1), ny = new Float64Array(n - 1), len = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = f[i * 3 + 3] - f[i * 3], dy = f[i * 3 + 4] - f[i * 3 + 1], l = Math.hypot(dx, dy);
    len[i] = l; nx[i] = l ? -dy / l : 0; ny[i] = l ? dx / l : 0;
  }
  disc(0);
  let i = 0;
  while (i < n - 1) {
    if (!len[i]) { i++; continue; }
    // 从 i 起尽量延长一条带子：转角小、且内侧不翻折
    const L = [], R = [];
    let k = i, ax = nx[i], ay = ny[i];
    L.push(f[k * 3] + ax * f[k * 3 + 2], f[k * 3 + 1] + ay * f[k * 3 + 2]);
    R.push(f[k * 3] - ax * f[k * 3 + 2], f[k * 3 + 1] - ay * f[k * 3 + 2]);
    for (;;) {
      const e = k + 1, ex = f[e * 3], ey = f[e * 3 + 1], er = f[e * 3 + 2];
      const next = e < n - 1 && len[e] > 0 ? e : -1;
      let mx = nx[k], my = ny[k], cont = false;
      if (next > 0) {
        const cos = nx[k] * nx[next] + ny[k] * ny[next];
        // 内侧位移 ≈ r·tan(θ/2)，必须小于两侧线段长度，四边形才不会自交
        const half = Math.sqrt(Math.max(0, (1 - cos) / (1 + cos + 1e-12)));
        if (cos > 0.86 && er * half < 0.45 * Math.min(len[k], len[next])) {
          mx = nx[k] + nx[next]; my = ny[k] + ny[next];
          const l = Math.hypot(mx, my), g = 1 / Math.max(0.5, (l * l) / 2 / l); mx = mx / l * Math.min(g, 1.1); my = my / l * Math.min(g, 1.1);
          cont = true;
        }
      }
      L.push(ex + mx * er, ey + my * er); R.push(ex - mx * er, ey - my * er);
      k = e;
      if (!cont) break;
    }
    // R 正向 + L 反向 = 正面积（y 向下坐标系，与 arc 默认方向一致）
    path.moveTo(R[0], R[1]);
    for (let j = 2; j < R.length; j += 2) path.lineTo(R[j], R[j + 1]);
    for (let j = L.length - 2; j >= 0; j -= 2) path.lineTo(L[j], L[j + 1]);
    path.closePath();
    disc(k);
    i = k;
  }
  return path;
}

/** 按 LOD 缓存 Path2D；k 为屏幕倍数 */
export function inkPath(o, k) {
  const lv = Math.max(-8, Math.ceil(Math.log(k) / Math.log(LOD)));
  if (o._lv !== lv || !o._path) {
    const s = LOD ** lv;
    o._path = outline(new Path2D(), flatten(o.pts, s), s); o._lv = lv;
  }
  return o._path;
}

/* ---------- 深度放大时的直接绘制 ---------- */

/** 凸多边形裁剪到 [0-m,w+m]×[0-m,h+m]，返回扁平坐标数组 */
export function clipPoly(P, w, h, m) {
  const edges = [[0, -m, 1], [0, w + m, -1], [1, -m, 1], [1, h + m, -1]];
  for (const [ax, v, sg] of edges) {
    const out = [], n = P.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n, di = (P[i + ax] - v) * sg, dj = (P[j + ax] - v) * sg;
      if (di >= 0) out.push(P[i], P[i + 1]);
      if ((di >= 0) !== (dj >= 0)) {
        const t = di / (di - dj);
        out.push(P[i] + (P[j] - P[i]) * t, P[i + 1] + (P[j + 1] - P[i + 1]) * t);
      }
    }
    P = out; if (!P.length) return P;
  }
  return P;
}
function addPoly(path, P) {
  if (P.length < 6) return;
  path.moveTo(P[0], P[1]);
  for (let i = 2; i < P.length; i += 2) path.lineTo(P[i], P[i + 1]);
  path.closePath();
}
/** 圆盘是否盖满视口 */
function covers(x, y, r, w, h) { const fx = Math.max(Math.abs(x), Math.abs(x - w)), fy = Math.max(Math.abs(y), Math.abs(y - h)); return r > 0 && fx * fx + fy * fy <= r * r; }
/** 圆盘；半径极大时只生成视口附近的一段弧。返回 true 表示盖满视口 */
function addDisc(path, x, y, r, w, h) {
  if (!(r > 0)) return false;       // 半径是负数时 arc 会抛错，整个画面就停在那里
  const nx = Math.max(-x, 0, x - w), ny = Math.max(-y, 0, y - h);
  if (nx * nx + ny * ny > r * r) return false;
  if (covers(x, y, r, w, h)) return true;
  const rho = Math.hypot(w, h) / 2 + 8;
  if (r < Math.max(2000, 2 * rho + 1)) { path.moveTo(x + r, y); path.arc(x, y, r, 0, TAU); path.closePath(); return false; }
  const dx = w / 2 - x, dy = h / 2 - y, d = Math.hypot(dx, dy), ph = Math.atan2(dy, dx), del = Math.asin(Math.min(1, rho / d)) * 1.01;
  const step = Math.sqrt(8 * TOL / r), n = Math.min(400, Math.max(2, Math.ceil(2 * del / step)));
  const ri = Math.max(0, d - 2.2 * rho), P = [];
  for (let i = 0; i <= n; i++) { const t = ph - del + 2 * del * i / n; P.push(x + r * Math.cos(t), y + r * Math.sin(t)); }
  P.push(x + ri * Math.cos(ph + del), y + ri * Math.sin(ph + del), x + ri * Math.cos(ph - del), y + ri * Math.sin(ph - del));
  addPoly(path, P);
  return false;
}

/** 直接在屏幕坐标绘制可见部分。v = objView(o,cam)。返回 'full' | path | null */
export function directInk(o, v, w, h) {
  const p = o.pts, n = p.length / 3, { tx, ty, a, b, k } = v, path = new Path2D();
  let any = false, full = false;
  const S = (x, y) => [tx + x * a - y * b, ty + x * b + y * a];
  const disc = (x, y, r) => { any = true; if (addDisc(path, x, y, r, w, h)) full = true; };
  if (n === 1) { const [x, y] = S(p[0], p[1]); disc(x, y, p[2] * k); return full ? 'full' : path; }
  const B = new Float64Array(10);
  const quad = (x0, y0, r0, x1, y1, r1) => {
    const dx = x1 - x0, dy = y1 - y0, l = Math.hypot(dx, dy);
    disc(x1, y1, r1); if (!l || full) return;
    const ux = -dy / l, uy = dx / l;
    const P = clipPoly([x0 - ux * r0, y0 - uy * r0, x1 - ux * r1, y1 - uy * r1, x1 + ux * r1, y1 + uy * r1, x0 + ux * r0, y0 + uy * r0], w, h, 6);
    addPoly(path, P);
  };
  const visit = (X, r0, r1, depth, head) => {
    if (full) return;
    const x0 = Math.min(X[0], X[2], X[4], X[6]), x1 = Math.max(X[0], X[2], X[4], X[6]), y0 = Math.min(X[1], X[3], X[5], X[7]), y1 = Math.max(X[1], X[3], X[5], X[7]);
    // 离画面比笔宽还远的整段跳过。要按直线距离算：放得很大时笔宽有上亿像素，横竖分开比几乎什么都跳不过，会卡死
    const R = Math.max(r0, r1) + 2, dx = Math.max(x0 - w, -x1, 0), dy = Math.max(y0 - h, -y1, 0); if (dx * dx + dy * dy > R * R) return;
    if (covers(X[0], X[1], r0, w, h)) { any = full = true; return; }
    const d = 0.75 * bend(X), eps = 1e-15 * Math.max(-x0, x1, -y0, y1);   // eps：坐标大到双精度也分不出更细时，就不必再分
    if (d <= TOL + eps || depth > 40) { if (head) disc(X[0], X[1], r0); quad(X[0], X[1], r0, X[6], X[7], r1); return; }
    const m = (i, j, q) => (q[i] + q[j]) / 2;
    const ax = m(0, 2, X), ay = m(1, 3, X), bx = m(2, 4, X), by = m(3, 5, X), cx = m(4, 6, X), cy = m(5, 7, X);
    const px = (ax + bx) / 2, py = (ay + by) / 2, ex = (bx + cx) / 2, ey = (by + cy) / 2, fx = (px + ex) / 2, fy = (py + ey) / 2, rm = (r0 + r1) / 2;
    visit([X[0], X[1], ax, ay, px, py, fx, fy], r0, rm, depth + 1, head);
    visit([fx, fy, ex, ey, cx, cy, X[6], X[7]], rm, r1, depth + 1, true);
  };
  for (let i = 0; i < n - 1 && !full; i++) {
    segBez(p, i, B);
    const X = [...S(B[0], B[1]), ...S(B[2], B[3]), ...S(B[4], B[5]), ...S(B[6], B[7])];
    visit(X, B[8] * k, B[9] * k, 0, true);
  }
  return full ? 'full' : any ? path : null;
}

/** 绘制一条墨迹到 ctx（ctx 的基础变换为 dpr 缩放） */
export function drawInk(ctx, o, v, w, h, color, dpr) {
  ctx.fillStyle = color;
  if (v.k > DIRECT) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const p = directInk(o, v, w, h);
    if (p === 'full') ctx.fillRect(0, 0, w, h); else if (p) ctx.fill(p, 'nonzero');
    return;
  }
  ctx.setTransform(v.a * dpr, v.b * dpr, -v.b * dpr, v.a * dpr, v.tx * dpr, v.ty * dpr);
  ctx.fill(inkPath(o, v.k), 'nonzero');
}

/* ---------- 输入整理 ---------- */

/** 抹掉手抖：每点向两侧均值靠拢，但最多挪 lim（屏幕像素级），所以转折和小字的形状不变 */
export function steady(p, lim = 0.6) {
  const n = p.length / 3, out = Float64Array.from(p); if (n < 4) return out;
  for (let pass = 0; pass < 3; pass++) {
    const q = out.slice();
    for (let i = 1; i < n - 1; i++) {
      const a = i * 3; let x = (q[a - 3] + 2 * q[a] + q[a + 3]) / 4 - p[a], y = (q[a - 2] + 2 * q[a + 1] + q[a + 4]) / 4 - p[a + 1]; const d = Math.hypot(x, y); if (d > lim) { x *= lim / d; y *= lim / d; }
      out[a] = p[a] + x; out[a + 1] = p[a + 1] + y; out[a + 2] = (q[a - 1] + 2 * q[a + 2] + q[a + 5]) / 4;
    }
  }
  return out;
}
/** 去掉多余采样点（Ramer-Douglas-Peucker，半径也算一维） */
export function simplify(p, tol = 0.12) {
  const n = p.length / 3; if (n < 3) return Float32Array.from(p);
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  const st = [[0, n - 1]];
  while (st.length) {
    const [i, j] = st.pop(); if (j - i < 2) continue;
    const ax = p[i * 3], ay = p[i * 3 + 1], ar = p[i * 3 + 2], dx = p[j * 3] - ax, dy = p[j * 3 + 1] - ay, dr = p[j * 3 + 2] - ar, L = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let q = i + 1; q < j; q++) {
      const t = L ? Math.max(0, Math.min(1, ((p[q * 3] - ax) * dx + (p[q * 3 + 1] - ay) * dy) / L)) : 0;
      const e = Math.hypot(p[q * 3] - ax - dx * t, p[q * 3 + 1] - ay - dy * t, (p[q * 3 + 2] - ar - dr * t) * 0.8);
      if (e > best) { best = e; bi = q; }
    }
    // 间距上限让样条仍贴合原笔迹
    if (best > tol || L > 60 * 60) { keep[bi] = 1; st.push([i, bi], [bi, j]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
  return Float32Array.from(out);
}

/* ---------- 擦除 ---------- */

/** 点到线段距离 */
export function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/**
 * 用胶囊体（A→B，半径 R，局部坐标）切割墨迹。
 * 返回 null（没碰到）或剩余片段数组（可能为空）。
 */
export function cutInk(p, ax, ay, bx, by, R) {
  const n = p.length / 3;
  const hit = q => distSeg(q[0], q[1], ax, ay, bx, by) < R + q[2];
  if (n === 1) return hit([p[0], p[1], p[2]]) ? [] : null;
  const B = new Float64Array(10), runs = []; let cur = null, touched = false;
  const put = q => { if (!cur) { cur = []; runs.push(cur); } const l = cur.length; if (l && cur[l - 3] === q[0] && cur[l - 2] === q[1]) return; cur.push(q[0], q[1], q[2]); };
  const X0 = Math.min(ax, bx) - R, X1 = Math.max(ax, bx) + R, Y0 = Math.min(ay, by) - R, Y1 = Math.max(ay, by) + R;
  for (let i = 0; i < n - 1; i++) {
    segBez(p, i, B);
    const r = Math.max(B[8], B[9]);
    if (Math.max(B[0], B[2], B[4], B[6]) + r < X0 || Math.min(B[0], B[2], B[4], B[6]) - r > X1 || Math.max(B[1], B[3], B[5], B[7]) + r < Y0 || Math.min(B[1], B[3], B[5], B[7]) - r > Y1) {
      put([p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]); put([p[i * 3 + 3], p[i * 3 + 4], p[i * 3 + 5]]); continue;
    }
    // 自适应找出参数区间上的“命中/未命中”边界
    const len = Math.hypot(B[2] - B[0], B[3] - B[1]) + Math.hypot(B[4] - B[2], B[5] - B[3]) + Math.hypot(B[6] - B[4], B[7] - B[5]);
    const need = Math.max((R + Math.min(B[8], B[9])) * 0.3, len * 1e-7);
    const cuts = []; // {a,b: 叶区间, ha,hb: 首末命中参数}
    const add = (t0, t1, ha, hb) => { const l = cuts[cuts.length - 1]; if (l && l.b >= t0 - 1e-12) { l.b = t1; l.hb = hb; } else cuts.push({ a: t0, b: t1, ha, hb }); };
    const scan = (t0, t1, d) => {
      const tm = (t0 + t1) / 2, q = bezAt(B, tm), half = len * (t1 - t0) / 2;
      const gap = distSeg(q[0], q[1], ax, ay, bx, by) - R - q[2];
      const slack = half * 3 + Math.abs(B[9] - B[8]) * (t1 - t0);
      if (gap > slack) return;
      if (gap < -slack) return add(t0, t1, t0, t1);
      if (half * 2 <= need && d > 1) { const h = [t0, tm, t1].filter(t => hit(bezAt(B, t))); if (h.length) add(t0, t1, h[0], h[h.length - 1]); return; }
      scan(t0, tm, d + 1); scan(tm, t1, d + 1);
    };
    scan(0, 1, 0);
    if (!cuts.length) { put([p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]); put([p[i * 3 + 3], p[i * 3 + 4], p[i * 3 + 5]]); continue; }
    touched = true;
    // 二分精修边界
    const refine = (tin, tout) => { if (hit(bezAt(B, tout))) return tout; for (let k = 0; k < 20; k++) { const m = (tin + tout) / 2; if (hit(bezAt(B, m))) tin = m; else tout = m; } return tout; };
    const keepSpan = (a, b) => { if (b - a <= 1e-9) return; const at = t => t === 0 ? [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]] : t === 1 ? [p[i * 3 + 3], p[i * 3 + 4], p[i * 3 + 5]] : bezAt(B, t); put(at(a)); if (b - a > 0.2) put(at((a + b) / 2)); put(at(b)); };
    let t = 0;
    for (const c of cuts) { keepSpan(t, refine(c.ha, c.a)); cur = null; t = refine(c.hb, c.b); }
    keepSpan(t, 1);
  }
  if (!touched) return null;
  // 丢掉比笔宽还短的碎屑
  return runs.filter(q => {
    let L = 0, rm = 0;
    for (let i = 0; i < q.length; i += 3) { rm = Math.max(rm, q[i + 2]); if (i) L += Math.hypot(q[i] - q[i - 3], q[i + 1] - q[i - 2]); }
    return q.length >= 6 && L > rm * 0.35;
  }).map(q => Float32Array.from(q));
}

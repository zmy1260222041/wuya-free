// 指针路由：Pencil 用工具；手指平移/缩放；没有 Pencil 时单指也能画。

const TAP_MS = 280, SLOP = 9;
const PALM_MS = 500;       // 抬笔后这段时间里的轻点，多半是手掌弹了一下
const PINCH = 8;           // 两指动了这么多才开始缩放：手掌先落下时总会蹭动一点

export class Input {
  /**
   * @param el 接收事件的元素
   * @param h { tool:{down,move,up,cancel,hover}, cam, moved(), undo(), redo(), doubleTap(x,y), fingerDraws():bool, sawPen() }
   */
  constructor(el, h) {
    this.el = el; this.h = h;
    this.touch = new Map(); this.palm = new Set();
    this.act = null;          // {id,type,t0,moved} 正在使用工具的指针
    this.nav = null; this.vel = null; this.space = false; this.penUp = -1e9; this.multi = null; this.lastTap = null;
    const on = (t, f, o) => el.addEventListener(t, f, { passive: false, ...o });
    on('pointerdown', e => this.down(e)); on('pointermove', e => this.move(e));
    on('pointerup', e => this.up(e)); on('pointercancel', e => this.up(e, true));
    on('pointerleave', e => { if (e.pointerType !== 'touch' && !this.act) h.tool.hover(null); });
    on('wheel', e => this.wheel(e));
    // iPadOS：阻止系统放大镜、双击缩放、随手写
    for (const t of ['touchstart', 'touchmove', 'touchend', 'contextmenu', 'selectstart', 'dragstart']) on(t, e => e.preventDefault());
    let gz = 1;
    on('gesturestart', e => { e.preventDefault(); gz = e.scale; });
    on('gesturechange', e => { e.preventDefault(); if (this.touch.size) return; const r = el.getBoundingClientRect(); h.cam.zoomAt(e.clientX - r.left, e.clientY - r.top, e.scale / gz); gz = e.scale; h.moved(); });
    on('gestureend', e => e.preventDefault());
    addEventListener('blur', () => { this.space = false; this.abort(); });
  }
  pt(e) {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure, type: e.pointerType, t: e.timeStamp };
  }
  abort() { if (this.act) { this.act = null; this.h.tool.cancel(); } this.touch.clear(); this.palm.clear(); this.nav = null; }
  stopInertia() { this.vel = null; }

  down(e) {
    e.preventDefault(); this.stopInertia();
    const a = document.activeElement; if (a !== document.body) a?.blur();   // 上一行也拦住了浏览器自己的失焦：不放开的话键盘一直盖着画布，快捷键也打进输入框
    try { this.el.setPointerCapture(e.pointerId); } catch { /* 合成事件没有可捕获的指针 */ }
    const p = this.pt(e);
    if (e.pointerType === 'pen') {
      this.h.sawPen();
      for (const id of this.touch.keys()) this.palm.add(id);   // 笔落下时已经在屏幕上的触点都是手掌
      this.touch.clear(); this.nav = null; this.multi = null;
      if (this.act) this.h.tool.cancel();
      this.act = { id: e.pointerId, type: 'pen', t0: e.timeStamp, x: p.x, y: p.y, d: 0 };
      this.h.tool.down(p, e); return;
    }
    if (e.pointerType === 'mouse') {
      if (e.button === 1 || e.button === 2 || this.space) { this.nav = { mouse: e.pointerId, x: p.x, y: p.y }; return; }
      if (e.button || this.act) return;
      this.act = { id: e.pointerId, type: 'mouse', t0: e.timeStamp, x: p.x, y: p.y, d: 0 }; this.h.tool.down(p, e); return;
    }
    if (this.act?.type === 'pen') { this.palm.add(e.pointerId); return; }
    this.touch.set(e.pointerId, { ...p, x0: p.x, y0: p.y, t0: e.timeStamp });
    const n = this.touch.size;
    if (n === 1) {
      this.multi = { t0: e.timeStamp, n: 1, slop: 0 };
      if (this.h.fingerDraws()) { this.act = { id: e.pointerId, type: 'touch', t0: e.timeStamp, x: p.x, y: p.y, d: 0 }; this.h.tool.down(p, e); }
      else this.nav = { solo: e.pointerId, armed: e.timeStamp - this.penUp > 250, x: p.x, y: p.y, on: false };
    } else {
      if (this.multi) this.multi.n = Math.max(this.multi.n, n);
      if (this.act?.type === 'touch') {
        // 第二指很快落下 → 用户想缩放；已经画了一段则继续画、忽略新手指
        if (e.timeStamp - this.act.t0 < 260 || this.act.d < 18) { this.act = null; this.h.tool.cancel(); }
        else { this.touch.delete(e.pointerId); this.palm.add(e.pointerId); return; }
      }
      if (n >= 2) this.startPinch(e.timeStamp);
    }
  }
  startPinch(t) {
    const [a, b] = [...this.touch.values()];
    this.nav = { pinch: true, on: false, t0: t, armed: t - this.penUp > 250, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1, hist: [] };
  }
  move(e) {
    const p = this.pt(e);
    if (this.act?.id === e.pointerId) {
      const L = e.getCoalescedEvents?.() || [], P = e.getPredictedEvents?.() || [];
      this.act.d += Math.hypot(p.x - this.act.x, p.y - this.act.y); this.act.x = p.x; this.act.y = p.y;
      this.h.tool.move(L.length ? L.map(q => this.pt(q)) : [p], P.slice(0, 3).map(q => this.pt(q))); return;
    }
    if (e.pointerType !== 'touch') {
      if (this.nav?.mouse === e.pointerId) { this.h.cam.pan(p.x - this.nav.x, p.y - this.nav.y); this.nav.x = p.x; this.nav.y = p.y; this.h.moved(); return; }
      if (!e.buttons) this.h.tool.hover(p); return;
    }
    const q = this.touch.get(e.pointerId); if (!q) return;
    const dx = p.x - q.x, dy = p.y - q.y; Object.assign(q, p);
    if (this.multi) this.multi.slop = Math.max(this.multi.slop, Math.hypot(p.x - q.x0, p.y - q.y0));
    const N = this.nav; if (!N) return;
    if (N.solo === e.pointerId) {
      if (!N.on) { if (Math.hypot(p.x - q.x0, p.y - q.y0) < SLOP || !N.armed && e.timeStamp - q.t0 < 120) return; N.on = true; N.hist = []; N.x = p.x; N.y = p.y; return; }
      this.h.cam.pan(dx, dy); this.track(N, dx, dy, 0, e.timeStamp, p.x, p.y); this.h.moved();
    } else if (N.pinch) {
      const [a, b] = [...this.touch.values()]; if (!b) return;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      if (!N.on) { if (Math.abs(d - N.d) < PINCH && Math.hypot(cx - N.cx, cy - N.cy) < PINCH || !N.armed && e.timeStamp - N.t0 < 120) return; N.on = true; N.cx = cx; N.cy = cy; N.d = d; return; }
      const mx = cx - N.cx, my = cy - N.cy, k = d / N.d;
      this.h.cam.pan(mx, my); this.h.cam.zoomAt(cx, cy, k);
      N.cx = cx; N.cy = cy; N.d = d; this.track(N, mx, my, Math.log(k), e.timeStamp, cx, cy); this.h.moved();
    }
  }
  track(N, dx, dy, dz, t, x, y) { N.hist.push([t, dx, dy, dz]); while (N.hist.length && t - N.hist[0][0] > 90) N.hist.shift(); N.lx = x; N.ly = y; }

  up(e, cancelled) {
    const p = this.pt(e);
    if (e.pointerType === 'pen') this.penUp = e.timeStamp;
    if (this.act?.id === e.pointerId) {
      const tap = !cancelled && this.act.type === 'touch' && this.multi?.n === 1;
      const A = this.act; this.act = null; this.touch.delete(e.pointerId); if (tap) this.multi = null;
      if (!cancelled) this.h.tool.up(p, e); else if (A.type === 'pen' && A.d > 20) this.h.tool.up({ ...p, x: A.x, y: A.y }, e); else this.h.tool.cancel(); return;      // 系统中途把笔抢走（角落手势、随手写）：已经写出来的留着
    }
    if (this.nav?.mouse === e.pointerId) { this.nav = null; return; }
    if (this.palm.delete(e.pointerId)) return;
    if (!this.touch.delete(e.pointerId)) return;
    const N = this.nav, M = this.multi;
    if (this.touch.size === 0) {
      this.nav = null; this.multi = null;
      if (!cancelled && M && M.t0 - this.penUp > PALM_MS && e.timeStamp - M.t0 < TAP_MS + 60 * (M.n - 1) && M.slop < SLOP + 4) {
        if (M.n === 2) return this.h.undo(); if (M.n === 3) return this.h.redo();
        if (M.n === 1 && N?.solo != null) {
          const T = this.lastTap;
          if (T && e.timeStamp - T.t < 330 && Math.hypot(T.x - p.x, T.y - p.y) < 30) { this.lastTap = null; return this.h.doubleTap(p.x, p.y); }
          this.lastTap = { t: e.timeStamp, x: p.x, y: p.y }; return this.h.tap?.(p.x, p.y);
        }
      }
      if (N?.hist?.length && !cancelled) this.fling(N, e.timeStamp);
    } else if (this.touch.size === 1 && N?.pinch) {
      // 先抬起一指：记住缩放惯性，剩下的手指不再触发平移跳变
      if (N.hist.length) this.fling(N, e.timeStamp);
      this.nav = { idle: true };
    } else if (this.touch.size >= 2) this.startPinch(e.timeStamp);
  }
  fling(N, t) {
    const H = N.hist.filter(h => t - h[0] < 90); if (H.length < 2) return;
    const T = Math.max(16, t - H[0][0]), sum = i => H.reduce((a, h) => a + h[i], 0) / T;
    const v = { x: sum(1), y: sum(2), z: sum(3), px: N.lx, py: N.ly, t: performance.now() };
    if (Math.hypot(v.x, v.y) < 0.12) v.x = v.y = 0; if (Math.abs(v.z) < 0.0006) v.z = 0;
    if (!v.x && !v.y && !v.z) return;
    this.vel = v;
    const step = () => {
      if (this.vel !== v) return;
      const now = performance.now(), dt = Math.min(40, now - v.t); v.t = now;
      this.h.cam.pan(v.x * dt, v.y * dt); this.h.cam.zoomAt(v.px, v.py, Math.exp(v.z * dt)); this.h.moved();
      const f = Math.exp(-dt / 240), g = Math.exp(-dt / 130); v.x *= f; v.y *= f; v.z *= g;
      if (Math.hypot(v.x, v.y) < 0.015 && Math.abs(v.z) < 0.0001) { this.vel = null; return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  wheel(e) {
    e.preventDefault(); this.stopInertia();
    const p = this.pt(e), u = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey || e.altKey) this.h.cam.zoomAt(p.x, p.y, Math.exp(-Math.max(-60, Math.min(60, e.deltaY * u)) * 0.011));
    else this.h.cam.pan(-e.deltaX * u, -e.deltaY * u);
    this.h.moved();
  }
}

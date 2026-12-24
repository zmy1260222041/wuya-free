import { Z_MAX, Z_MIN, zoomLabel } from './camera.js';

/** 缩放尺：对数刻度，横向拖动即可跨数量级缩放；圆点标出哪些深度写了东西 */
export class Ruler {
  constructor(cv, { cam, zoom, tap, depths }) {
    Object.assign(this, { cv, cam, zoom, tap, depths }); this.U = 46; // 每个数量级的像素宽
    let d = null;
    cv.addEventListener('pointerdown', e => { e.preventDefault(); try { cv.setPointerCapture(e.pointerId); } catch { /* 合成事件 */ } d = { x: e.clientX, m: 0 }; });
    cv.addEventListener('pointermove', e => { if (!d) return; const dx = e.clientX - d.x; d.m += Math.abs(dx); d.x = e.clientX; if (d.m > 4) this.zoom(10 ** (-dx / this.U)); });
    const up = e => { if (d && d.m <= 4 && e.type === 'pointerup') this.tap(); d = null; };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('keydown', e => { const k = { ArrowRight: 1.25, ArrowUp: 1.25, ArrowLeft: 0.8, ArrowDown: 0.8, PageUp: 10, PageDown: 0.1 }[e.key]; if (k) { e.preventDefault(); this.zoom(k); } else if (e.key === 'Enter') this.tap(); });
  }
  draw(dark, dpr) {
    const w = this.cv.clientWidth, h = this.cv.clientHeight, c = this.cv.getContext('2d'); if (!w) return;
    if (this.cv.width !== Math.round(w * dpr)) { this.cv.width = Math.round(w * dpr); this.cv.height = Math.round(h * dpr); }
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
    const l = Math.log10(this.cam.z), ink = dark ? '236,231,219' : '27,26,24', lo = Math.log10(Z_MIN), hi = Math.log10(Z_MAX);
    const X = v => w / 2 + (v - l) * this.U, fade = x => Math.max(0, 1 - Math.abs(x - w / 2) / (w / 2)) ** 0.7;
    c.lineWidth = 1.4;
    for (let d = Math.max(lo, Math.floor(l - w / this.U)); d <= Math.min(hi, l + w / this.U); d++) for (const m of [1, 2, 5]) {
      const v = d + Math.log10(m), x = X(v); if (x < 0 || x > w || v > hi) continue;
      c.strokeStyle = `rgba(${ink},${(m === 1 ? 0.75 : 0.35) * fade(x)})`; c.beginPath(); c.moveTo(x, h - 4); c.lineTo(x, h - (m === 1 ? 15 : 10)); c.stroke();
    }
    c.fillStyle = `rgba(${ink},.9)`;
    for (const z of this.depths()) { const x = X(Math.log10(z)), f = fade(x); if (x < 4 || x > w - 4) continue; c.globalAlpha = 0.35 + 0.65 * f; c.beginPath(); c.arc(x, h - 20.5, 2.6, 0, 7); c.fill(); }
    c.globalAlpha = 1; c.beginPath(); c.moveTo(w / 2, h - 2); c.lineTo(w / 2, h - 18); c.strokeStyle = `rgb(${ink})`; c.lineWidth = 2.4; c.stroke();
    const t = zoomLabel(this.cam.z); c.font = '600 15px -apple-system,system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillStyle = `rgb(${ink})`; c.fillText(t, w / 2, 11);
    this.cv.setAttribute('aria-valuetext', t); this.cv.setAttribute('aria-valuenow', l.toFixed(2)); this.cv.setAttribute('aria-valuemin', lo); this.cv.setAttribute('aria-valuemax', hi);
  }
}

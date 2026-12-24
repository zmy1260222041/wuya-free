import { inkBox } from './ink.js';

let n = 0;
export const uid = () => Date.now().toString(36) + (n++ % 46656).toString(36).padStart(3, '0') + Math.random().toString(36).slice(2, 5);

/** 可持久化字段；下划线开头的是运行时缓存 */
const KEEP = ['id', 'k', 'x', 'xl', 'y', 'yl', 's', 'r', 'z', 'c', 'pts', 'bb', 'text', 'w', 'fs', 'ai'];
export function plain(o) { const q = {}; for (const f of KEEP) if (o[f] !== undefined) q[f] = o[f]; return q; }

/** 新建墨迹物体。origin 为世界坐标，pts 为局部坐标 [x,y,r]* */
export function makeInk(origin, s, pts, c, extra) {
  return { id: uid(), k: 'ink', x: origin.x, xl: origin.xl, y: origin.y, yl: origin.yl, s, r: 0, z: 0, c, pts, bb: inkBox(pts), ...extra };
}

/** 画布文档：有序物体 + 可逆操作 */
export class Board {
  constructor() { this.objs = []; this.map = new Map(); this.undoS = []; this.redoS = []; this.subs = new Set(); this.rev = 0; }
  on(f) { this.subs.add(f); return () => this.subs.delete(f); }
  emit(e) { this.rev++; for (const f of this.subs) f(e); }
  topZ() { return this.objs.length ? this.objs[this.objs.length - 1].z + 1 : 1; }

  load(objs) {
    this.objs = objs.slice().sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1));
    this.map = new Map(this.objs.map(o => [o.id, o])); this.undoS = []; this.redoS = [];
    this.emit({ type: 'load', op: { add: [], del: [], upd: [] } });
  }
  _insert(o) {
    const A = this.objs; this.map.set(o.id, o);
    let lo = 0, hi = A.length;
    if (hi && A[hi - 1].z <= o.z) { A.push(o); return; }
    while (lo < hi) { const m = (lo + hi) >> 1; if (A[m].z <= o.z) lo = m + 1; else hi = m; }
    A.splice(lo, 0, o);
  }
  _run(op, type) {
    if (op.del.length) { const S = new Set(op.del.map(o => o.id)); for (const id of S) this.map.delete(id); this.objs = this.objs.filter(o => !S.has(o.id)); }
    for (const o of op.add) this._insert(o);
    for (const u of op.upd) { const o = this.map.get(u.id); if (o) Object.assign(o, u.b); }
    this.emit({ type, op });
  }
  /** 执行并记入撤销栈。op: {add?,del?,upd?:[{id,a,b}]} */
  do(op, { merge = false } = {}) {
    op = { add: op.add || [], del: op.del || [], upd: op.upd || [] };
    if (!op.add.length && !op.del.length && !op.upd.length) return;
    if (merge && this.undoS.length) mergeOp(this.undoS[this.undoS.length - 1], op);
    else { this.undoS.push(op); if (this.undoS.length > 300) this.undoS.shift(); }
    this.redoS = []; this._run(op, 'do');            // 先记入撤销栈再广播，界面才能看到最新状态
  }
  static inverse(op) { return { add: op.del, del: op.add, upd: op.upd.slice().reverse().map(u => ({ id: u.id, a: u.b, b: u.a })) }; }
  undo() { const op = this.undoS.pop(); if (!op) return false; this.redoS.push(op); this._run(Board.inverse(op), 'undo'); return true; }
  redo() { const op = this.redoS.pop(); if (!op) return false; this.undoS.push(op); this._run(op, 'redo'); return true; }
}

/** 把同一手势内的连续操作并成一步（擦除一次 = 撤销一次） */
function mergeOp(a, b) {
  for (const o of b.del) {
    const i = a.add.findIndex(q => q.id === o.id);
    if (i >= 0) a.add.splice(i, 1); else a.del.push(o);
  }
  a.add.push(...b.add);
  a.upd.push(...b.upd);
}

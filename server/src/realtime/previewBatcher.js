// Ephemeral fan-out batching. Cursors, in-progress strokes and drag previews
// are high-frequency and loss-tolerant: they are coalesced per room and sent
// as one volatile `previews` message per tick (~30/s). With 50 users moving
// cursors at 20 Hz this turns ~1000 messages/s per client into ~30.

const MAX_POINTS = 400;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

export class PreviewBatcher {
  constructor(io, { intervalMs = 33 } = {}) {
    this.io = io;
    this.intervalMs = intervalMs;
    this.rooms = new Map();
    this.timer = null;
  }

  static sanitize(p) {
    switch (p.kind) {
      case 'cursor':
        return num(p.x) && num(p.y) ? { kind: 'cursor', x: p.x, y: p.y } : null;
      case 'stroke': {
        if (typeof p.id !== 'string' || p.id.length > 64 || !Array.isArray(p.points)) return null;
        const points = p.points.slice(0, MAX_POINTS).filter(num);
        return {
          kind: 'stroke',
          id: p.id,
          points,
          append: !!p.append,
          stroke: typeof p.stroke === 'string' ? p.stroke.slice(0, 9) : '#000000',
          strokeWidth: num(p.strokeWidth) ? Math.min(p.strokeWidth, 200) : 2,
        };
      }
      case 'drag':
        if (typeof p.id !== 'string' || p.id.length > 64) return null;
        return {
          kind: 'drag',
          id: p.id,
          ...(num(p.x) && { x: p.x }),
          ...(num(p.y) && { y: p.y }),
          ...(num(p.width) && { width: p.width }),
          ...(num(p.height) && { height: p.height }),
          ...(num(p.rotation) && { rotation: p.rotation }),
        };
      case 'end':
        return typeof p.id === 'string' && p.id.length <= 64 ? { kind: 'end', id: p.id } : null;
      default:
        return null;
    }
  }

  push(roomId, item) {
    let q = this.rooms.get(roomId);
    if (!q) {
      q = { cursors: new Map(), drags: new Map(), list: [] };
      this.rooms.set(roomId, q);
    }
    // Coalesce: only the latest cursor / drag position per user/element matters.
    if (item.kind === 'cursor') q.cursors.set(item.userId, item);
    else if (item.kind === 'drag') q.drags.set(item.id, item);
    else q.list.push(item);
    this.schedule();
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.intervalMs);
  }

  flush() {
    this.timer = null;
    for (const [roomId, q] of this.rooms) {
      const batch = [...q.list, ...q.drags.values(), ...q.cursors.values()];
      try {
        if (batch.length) this.io.to(roomId).volatile.emit('previews', batch);
      } catch {
        // previews are best-effort (e.g. adapter connection closing)
      }
    }
    this.rooms.clear();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.rooms.clear();
    this.push = () => {};
  }
}

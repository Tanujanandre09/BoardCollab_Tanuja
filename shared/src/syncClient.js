// Client half of the OT protocol (Jupiter / ShareDB style).
//
// State kept here:
//   confirmed : the document at revision `rev`, exactly as the server has it
//   pending   : local ops not yet acknowledged, in order. pending[0] may be
//               in flight. The visible document is confirmed + pending.
//
// Protocol:
//   * Only one op is in flight at a time and it carries `baseRev`. The server
//     transforms it against everything committed after baseRev, commits it and
//     acks with { rev, op } (the transformed op).
//   * Every committed op (our acks and other users' broadcasts) has a rev.
//     Messages are applied strictly in rev order through a reorder buffer, so
//     out-of-order delivery across server instances is harmless.
//   * When a remote op arrives, pending ops are transformed over it ('left':
//     they will be sequenced later, so they win ties) and the remote op is
//     transformed over the pending ops ('right') before it is shown. Local
//     edits are therefore never visually reverted by concurrent edits.
//   * Undo/redo are requests: the server computes the op from the user's
//     stack and returns it; it is then handled like a remote op.
//
// Transport is injected (`emit(event, payload, ack)`), which keeps this class
// pure and lets the convergence fuzz test drive it without sockets.

import { applyOp, transform } from './ot.js';

let counter = 0;
const newOpId = (clientId) => `${clientId}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

export class SyncClient {
  /**
   * @param {object} o
   * @param {string} o.roomId
   * @param {string} o.clientId     stable per tab, used in op ids
   * @param {(event:string, payload:object, ack:Function)=>void} o.emit
   * @param {(op:Array, meta:object)=>void} o.onApply   apply op to the view
   * @param {(elements:object)=>void} o.onReset          replace the whole view
   * @param {(info:object)=>void} [o.onEvent]            status/conflict notices
   */
  constructor({ roomId, clientId, emit, onApply, onReset, onEvent = () => {}, gapTimeoutMs = 3000, joinExtra = {}, ackTimeoutMs = 10000 }) {
    this.ackTimeoutMs = ackTimeoutMs;
    this.ackTimer = null;
    this.joinExtra = joinExtra; // e.g. { code } for private rooms
    this.roomId = roomId;
    this.clientId = clientId;
    this.emit = emit;
    this.onApply = onApply;
    this.onReset = onReset;
    this.onEvent = onEvent;
    this.gapTimeoutMs = gapTimeoutMs;

    this.confirmed = {};
    this.rev = 0;
    this.epoch = null; // server-side room incarnation; a new epoch forces a snapshot
    this.pending = [];
    this.inflight = null;
    this.buffer = new Map();
    this.connected = false;
    this.joined = false;
    this.gapTimer = null;
  }

  // ------------------------------------------------------------ lifecycle
  /** Restore state persisted while offline (IndexedDB) before joining. */
  restore({ rev, epoch, confirmed, pending }) {
    this.rev = rev || 0;
    this.epoch = epoch || null;
    this.confirmed = confirmed || {};
    this.pending = (pending || []).map((p) => ({ ...p }));
    this.onReset(this.visibleDocument());
  }

  setConnected(connected) {
    this.connected = connected;
    if (!connected) {
      this.joined = false;
      this.inflight = null; // will be re-sent (idempotent by opId) after rejoin
    }
  }

  join(extra = {}) {
    this.joined = false;
    this.inflight = null;
    const knownRev = this.epoch ? this.rev : undefined;
    this.emit('join-room', { roomId: this.roomId, knownRev, epoch: this.epoch || undefined, ...this.joinExtra, ...extra }, (res) =>
      this.handleJoin(res)
    );
  }

  handleJoin(res) {
    if (!res || res.error) {
      this.onEvent({ type: 'join-error', error: res?.error || 'join failed' });
      return;
    }
    if (this.epoch && res.epoch !== this.epoch) this.buffer.clear(); // different room incarnation
    if (res.mode === 'ops') {
      // Catch up from the op log. One of these may be our in-flight op whose
      // ack was lost when the connection dropped: match it by opId.
      for (const msg of res.ops) this.processCommitted(msg);
    } else {
      this.confirmed = res.elements || {};
      this.rev = res.rev;
      this.onReset(this.visibleDocument());
    }
    this.epoch = res.epoch || null;
    for (const r of [...this.buffer.keys()]) if (r <= this.rev) this.buffer.delete(r);
    this.joined = true;
    this.drain();
    this.onEvent({ type: 'joined', rev: this.rev, mode: res.mode, user: res.user });
    this.flush();
  }

  // ------------------------------------------------------------ local input
  /** @param {string} [event] wire event name; strokes use 'draw-stroke'. */
  submit(op, event = 'op') {
    if (!op || !op.length) return null;
    const item = { kind: 'op', opId: newOpId(this.clientId), op, event };
    this.pending.push(item);
    this.onApply(op, { local: true });
    this.flush();
    return item.opId;
  }

  undo() {
    this.pending.push({ kind: 'undo', opId: newOpId(this.clientId) });
    this.flush();
  }

  redo() {
    this.pending.push({ kind: 'redo', opId: newOpId(this.clientId) });
    this.flush();
  }

  get pendingCount() {
    return this.pending.filter((p) => p.kind === 'op').length;
  }

  flush() {
    if (this.inflight || !this.connected || !this.joined || !this.pending.length) return;
    const item = this.pending[0];
    this.inflight = item;
    item.sentAt = Date.now();
    const payload = { roomId: this.roomId, opId: item.opId, baseRev: this.rev };
    if (item.kind === 'op') payload.op = item.op;
    const event = item.kind === 'op' ? item.event || 'op' : item.kind;
    this.emit(event, payload, (ack) => this.handleAck(item, ack));
    // A half-open connection can swallow frames without a disconnect event.
    // If the ack doesn't arrive in time, tell the transport to reconnect;
    // the op is re-sent after rejoin and de-duplicated by opId on the server.
    clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => {
      if (this.inflight === item) this.onEvent({ type: 'stalled', opId: item.opId });
    }, this.ackTimeoutMs);
  }

  // ------------------------------------------------------------ server input
  handleAck(item, ack) {
    if (this.inflight !== item) return; // stale ack from a previous connection
    clearTimeout(this.ackTimer);
    if (!ack || ack.error) {
      const error = ack?.error || 'no ack';
      if (error === 'resync') {
        this.inflight = null;
        this.join();
        return;
      }
      // Rejected op: drop it and roll the view back to confirmed + rest.
      this.inflight = null;
      this.pending.shift();
      this.onEvent({ type: 'rejected', error, kind: item.kind });
      this.onReset(this.visibleDocument());
      this.flush();
      return;
    }
    if (ack.noop) {
      // Undo/redo with nothing (applicable) to do: no revision was consumed.
      this.inflight = null;
      this.pending.shift();
      this.onEvent({ type: 'noop', kind: item.kind, reason: ack.reason });
      this.flush();
      return;
    }
    if (item.kind !== 'op' || ack.skipped) {
      this.onEvent({ type: 'applied', kind: item.kind, skipped: ack.skipped || 0, latency: Date.now() - item.sentAt });
    } else {
      this.onEvent({ type: 'ack', latency: Date.now() - item.sentAt });
    }
    this.enqueue({ rev: ack.rev, op: ack.op, opId: item.opId, own: true });
  }

  /** Broadcast from the server: another user's committed op. */
  receive(msg) {
    // Broadcasts that race ahead of the join reply are buffered, not dropped.
    this.enqueue(msg);
  }

  enqueue(msg) {
    if (msg.rev <= this.rev) return; // duplicate
    this.buffer.set(msg.rev, msg);
    if (this.joined) this.drain();
  }

  drain() {
    while (this.buffer.has(this.rev + 1)) {
      const msg = this.buffer.get(this.rev + 1);
      this.buffer.delete(this.rev + 1);
      this.processCommitted(msg);
    }
    clearTimeout(this.gapTimer);
    if (this.buffer.size) {
      // A revision is missing (lost message). Give it a moment, then resync.
      this.gapTimer = setTimeout(() => {
        if (this.buffer.size) {
          this.onEvent({ type: 'gap', expected: this.rev + 1 });
          this.join();
        }
      }, this.gapTimeoutMs);
    }
  }

  processCommitted(msg) {
    if (msg.rev <= this.rev) return;
    const head = this.pending[0];
    const isOwn = head && msg.opId && msg.opId === head.opId;

    if (isOwn && head.kind === 'op') {
      // Our op came back. The visible document already contains it (pending
      // ops are kept transformed), so only the confirmed state moves.
      applyOp(this.confirmed, msg.op);
      this.pending.shift();
      if (this.inflight === head) this.inflight = null;
    } else {
      if (isOwn) {
        // Undo/redo result: not shown yet locally, treat like a remote op.
        this.pending.shift();
        if (this.inflight === head) this.inflight = null;
      }
      applyOp(this.confirmed, msg.op);
      let incoming = msg.op;
      for (const p of this.pending) {
        if (p.kind !== 'op') continue;
        const pOld = p.op;
        p.op = transform(pOld, incoming, 'left');
        incoming = transform(incoming, pOld, 'right');
      }
      if (incoming.length) this.onApply(incoming, { remote: !isOwn, own: isOwn, userId: msg.userId, kind: msg.kind });
    }
    this.rev = msg.rev;
    this.onEvent({ type: 'rev', rev: this.rev, pending: this.pendingCount });
    this.flush();
  }

  /** confirmed + pending, as a fresh map (used for resets and persistence). */
  visibleDocument() {
    const doc = JSON.parse(JSON.stringify(this.confirmed));
    for (const p of this.pending) if (p.kind === 'op') applyOp(doc, p.op);
    return doc;
  }

  /** Serializable snapshot for offline persistence. */
  snapshot() {
    return {
      roomId: this.roomId,
      rev: this.rev,
      epoch: this.epoch,
      confirmed: this.confirmed,
      pending: this.pending.filter((p) => p.kind === 'op').map(({ kind, opId, op }) => ({ kind, opId, op })),
    };
  }

  dispose() {
    clearTimeout(this.gapTimer);
    clearTimeout(this.ackTimer);
  }
}

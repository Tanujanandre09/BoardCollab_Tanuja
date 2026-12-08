// The authoritative OT sequencer. Transport-agnostic: the Socket.IO layer
// calls these methods and passes a `broadcast(msg)` callback that is invoked
// while the room lock is still held, so commits are published in rev order
// even across server instances.

import {
  validateOp,
  transformAgainst,
  touchedIds,
  applyOp,
  buildUndoEntry,
  undoEntryToOp,
  LIMITS,
} from '@boardcollab/shared';

export class OpError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export class RoomService {
  constructor({ store, repos, logger, flusher = null, maxElements = LIMITS.MAX_ELEMENTS_PER_ROOM }) {
    this.store = store;
    this.repos = repos;
    this.logger = logger;
    this.flusher = flusher;
    this.maxElements = maxElements;
  }

  /** Hydrate a room from MongoDB into the store on first use. */
  async ensureLoaded(roomId) {
    if (await this.store.isLoaded(roomId)) return;
    await this.store.withRoomLock(roomId, async () => {
      if (await this.store.isLoaded(roomId)) return;
      const data = await this.repos.sessions.loadElements(roomId);
      if (!data) throw new OpError('not-found', 'room not found');
      await this.store.loadRoom(roomId, data);
      this.logger?.info('room hydrated', { roomId, elements: Object.keys(data.elements).length, rev: data.rev });
    });
  }

  /**
   * Join: returns either the ops the client missed (cheap reconnect) or a full
   * snapshot. `onJoined` runs under the lock so no broadcast can slip between
   * the snapshot and the socket joining the room.
   */
  async join(roomId, { knownRev, epoch } = {}, onJoined = () => {}) {
    await this.ensureLoaded(roomId);
    return this.store.withRoomLock(roomId, async () => {
      const meta = await this.store.getMeta(roomId);
      await onJoined();
      if (Number.isInteger(knownRev) && knownRev >= 0 && epoch && epoch === meta.epoch) {
        const ops = await this.store.getOpsSince(roomId, knownRev);
        if (ops) return { mode: 'ops', rev: meta.rev, epoch: meta.epoch, ops };
      }
      const elements = await this.store.getAllElements(roomId);
      return { mode: 'snapshot', rev: meta.rev, epoch: meta.epoch, elements };
    });
  }

  async snapshot(roomId) {
    await this.ensureLoaded(roomId);
    const meta = await this.store.getMeta(roomId);
    return { ...meta, elements: await this.store.getAllElements(roomId) };
  }

  /**
   * Sequence one client op: transform against everything committed since
   * baseRev, apply, persist (batched) and broadcast.
   */
  async submitOp({ roomId, userId, opId, baseRev, op }, broadcast) {
    const err = validateOp(op);
    if (err) throw new OpError('invalid-op', err);
    if (!Number.isInteger(baseRev) || baseRev < 0) throw new OpError('invalid-op', 'baseRev required');
    await this.ensureLoaded(roomId);

    return this.store.withRoomLock(roomId, async () => {
      const meta = await this.store.getMeta(roomId);
      if (baseRev > meta.rev) throw new OpError('resync', 'client is ahead of server');
      const concurrent = await this.store.getOpsSince(roomId, baseRev);
      if (concurrent === null) throw new OpError('resync', 'base revision too old');

      // Idempotency: a retried op (ack lost on disconnect) is acked again.
      const dup = concurrent.find((e) => e.opId === opId);
      if (dup) return { rev: dup.rev, op: dup.op, duplicate: true };

      let transformed = transformAgainst(op, concurrent.map((e) => e.op), 'left');
      const ids = touchedIds(transformed);
      const pre = await this.store.getElements(roomId, ids);

      // An "add" for an element that already exists can only be a replay
      // after a snapshot resync: drop it instead of duplicating.
      transformed = transformed.filter((c) => !(c.p.length === 2 && c.oi !== undefined && c.od === undefined && pre[c.p[1]]));

      return this.commit(roomId, meta, { userId, opId, op: transformed, kind: 'op' }, pre, broadcast, {
        recordUndo: true,
      });
    });
  }

  /** Undo or redo the user's last action (selective, never clobbers others). */
  async undoRedo({ roomId, userId, opId }, which, broadcast) {
    await this.ensureLoaded(roomId);
    const other = which === 'undo' ? 'redo' : 'undo';
    return this.store.withRoomLock(roomId, async () => {
      let skippedTotal = 0;
      // Skip entries whose every action conflicts (e.g. element deleted by someone else).
      for (let guard = 0; guard < 50; guard++) {
        const entry = await this.store.popStack(which, roomId, userId);
        if (!entry) return { noop: true, reason: skippedTotal ? 'conflict' : 'empty' };
        const ids = [...new Set(entry.actions.map((a) => a.id))];
        const current = await this.store.getElements(roomId, ids);
        const { op, skipped } = undoEntryToOp(entry, current);
        skippedTotal += skipped;
        if (!op.length) continue;
        const meta = await this.store.getMeta(roomId);
        const res = await this.commit(roomId, meta, { userId, opId, op, kind: which }, current, broadcast, {
          inverseStack: other,
        });
        return { ...res, skipped: skippedTotal };
      }
      return { noop: true, reason: 'conflict' };
    });
  }

  /** Shared commit path. Caller holds the room lock. */
  async commit(roomId, meta, entry, pre, broadcast, { recordUndo = false, inverseStack = null } = {}) {
    const post = structuredClone(pre);
    applyOp(post, entry.op);

    let added = 0;
    let removed = 0;
    const upserts = {};
    const deletes = [];
    for (const id of touchedIds(entry.op)) {
      if (post[id]) {
        upserts[id] = post[id];
        if (!pre[id]) added++;
      } else if (pre[id]) {
        deletes.push(id);
        removed++;
      }
    }
    if (added > removed) {
      const count = await this.store.countElements(roomId);
      if (count + added - removed > this.maxElements) {
        throw new OpError('limit', `room is limited to ${this.maxElements} elements`);
      }
    }

    const { rev, dirtyCount } = await this.store.commit(roomId, entry, { upserts, deletes }, meta.rev);

    if (entry.op.length) {
      const undoEntry = buildUndoEntry(entry.op, pre, post);
      if (undoEntry && recordUndo) {
        await this.store.pushStack('undo', roomId, entry.userId, undoEntry);
        await this.store.clearStack('redo', roomId, entry.userId);
      } else if (undoEntry && inverseStack) {
        await this.store.pushStack(inverseStack, roomId, entry.userId, undoEntry);
      }
    }

    // Publish while still holding the lock => global rev order on the wire.
    broadcast?.({ rev, op: entry.op, opId: entry.opId, userId: entry.userId, kind: entry.kind });
    this.flusher?.notify(roomId, dirtyCount);
    return { rev, op: entry.op };
  }

  /**
   * Reload a room after an external MongoDB change (change stream). Bumps the
   * epoch so every client takes a fresh snapshot.
   */
  async reloadFromDatabase(roomId) {
    if (!(await this.store.isLoaded(roomId))) return null;
    return this.store.withRoomLock(roomId, async () => {
      const data = await this.repos.sessions.loadElements(roomId);
      if (!data) return null;
      return this.store.replaceRoom(roomId, data);
    });
  }
}

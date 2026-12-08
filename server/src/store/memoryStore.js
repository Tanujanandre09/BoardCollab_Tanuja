// Single-process implementation of the realtime state store. Used for local
// development and tests; RedisStore implements the same interface for
// horizontally scaled deployments.

import crypto from 'node:crypto';

class Mutex {
  constructor() {
    this.tails = new Map();
  }
  async run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export class MemoryStore {
  constructor({ opLogSize = 1000, undoDepth = 100 } = {}) {
    this.opLogSize = opLogSize;
    this.undoDepth = undoDepth;
    this.rooms = new Map();
    this.stacks = new Map();
    this.sessions = new Map();
    this.locks = new Mutex();
    this.flushLocks = new Mutex();
    this.dirtyRoomSet = new Set();
    this.kind = 'memory';
  }

  room(roomId) {
    const r = this.rooms.get(roomId);
    if (!r) throw new Error(`room ${roomId} not loaded`);
    return r;
  }

  withRoomLock(roomId, fn) {
    return this.locks.run(roomId, fn);
  }
  withFlushLock(roomId, fn) {
    return this.flushLocks.run(roomId, fn);
  }

  async isLoaded(roomId) {
    return this.rooms.has(roomId);
  }

  async loadRoom(roomId, { rev = 0, elements = {} }) {
    this.rooms.set(roomId, {
      rev,
      epoch: crypto.randomBytes(6).toString('hex'),
      els: new Map(Object.entries(elements)),
      log: [],
      dirty: new Set(),
    });
  }

  /** Replace the document out-of-band (external DB edit). Clients must resync. */
  async replaceRoom(roomId, { elements }) {
    const r = this.room(roomId);
    r.els = new Map(Object.entries(elements));
    r.rev += 1;
    r.log = [];
    r.epoch = crypto.randomBytes(6).toString('hex');
    return { rev: r.rev, epoch: r.epoch };
  }

  async getMeta(roomId) {
    const r = this.room(roomId);
    return { rev: r.rev, epoch: r.epoch };
  }

  async getOpsSince(roomId, rev) {
    const r = this.room(roomId);
    if (rev === r.rev) return [];
    if (rev > r.rev) return null;
    const first = r.log[0];
    if (!first || first.rev > rev + 1) return null; // fell out of the window
    return r.log.slice(rev + 1 - first.rev);
  }

  async getElements(roomId, ids) {
    const r = this.room(roomId);
    const out = {};
    for (const id of ids) {
      const el = r.els.get(id);
      if (el) out[id] = structuredClone(el);
    }
    return out;
  }

  async getAllElements(roomId) {
    return Object.fromEntries(this.room(roomId).els);
  }

  async countElements(roomId) {
    return this.room(roomId).els.size;
  }

  /** Must be called while holding the room lock. */
  async commit(roomId, entry, { upserts, deletes }) {
    const r = this.room(roomId);
    r.rev += 1;
    const logged = { ...entry, rev: r.rev };
    r.log.push(logged);
    if (r.log.length > this.opLogSize) r.log.splice(0, r.log.length - this.opLogSize);
    for (const [id, el] of Object.entries(upserts)) r.els.set(id, el);
    for (const id of deletes) r.els.delete(id);
    for (const id of [...Object.keys(upserts), ...deletes]) r.dirty.add(id);
    this.dirtyRoomSet.add(roomId);
    return { rev: r.rev, dirtyCount: r.dirty.size };
  }

  async popDirty(roomId) {
    const r = this.rooms.get(roomId);
    this.dirtyRoomSet.delete(roomId);
    if (!r) return [];
    const ids = [...r.dirty];
    r.dirty.clear();
    return ids;
  }

  async markDirty(roomId, ids) {
    const r = this.rooms.get(roomId);
    if (!r) return;
    ids.forEach((id) => r.dirty.add(id));
    this.dirtyRoomSet.add(roomId);
  }

  async dirtyRooms() {
    return [...this.dirtyRoomSet];
  }

  // ---- per-user undo / redo stacks
  stackKey(kind, roomId, userId) {
    return `${kind}:${roomId}:${userId}`;
  }
  async pushStack(kind, roomId, userId, entry) {
    const k = this.stackKey(kind, roomId, userId);
    const s = this.stacks.get(k) || [];
    s.push(entry);
    if (s.length > this.undoDepth) s.shift();
    this.stacks.set(k, s);
  }
  async popStack(kind, roomId, userId) {
    const s = this.stacks.get(this.stackKey(kind, roomId, userId));
    return s && s.length ? s.pop() : null;
  }
  async clearStack(kind, roomId, userId) {
    this.stacks.delete(this.stackKey(kind, roomId, userId));
  }

  // ---- auth sessions (TTL)
  async setSession(jti, data, ttlSec) {
    this.sessions.set(jti, { data, exp: Date.now() + ttlSec * 1000 });
  }
  async getSession(jti) {
    const s = this.sessions.get(jti);
    if (!s) return null;
    if (s.exp < Date.now()) {
      this.sessions.delete(jti);
      return null;
    }
    return s.data;
  }
  async deleteSession(jti) {
    this.sessions.delete(jti);
  }

  async ping() {
    return true;
  }
  async close() {}
}

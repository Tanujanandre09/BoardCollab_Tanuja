// Redis-backed realtime state store. With this store every API/WebSocket
// instance is stateless: the room's revision counter, live element map, op log,
// dirty set and per-user undo stacks live in Redis, and a short per-room lock
// serialises op sequencing across instances.
//
// Keys use a {roomId} hash tag so a room's keys stay on one Redis Cluster slot.

import crypto from 'node:crypto';

const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const ROOM_TTL_SEC = 24 * 3600;
const STACK_TTL_SEC = 24 * 3600;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LocalQueue {
  // In-process FIFO in front of the Redis lock so callers on the same instance
  // queue instead of spinning on SET NX.
  constructor() {
    this.tails = new Map();
  }
  async run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => {
      release = r;
    });
    const tail = prev.then(() => mine);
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

export class RedisStore {
  /** @param {import('ioredis').Redis} redis */
  constructor(redis, { opLogSize = 1000, undoDepth = 100, prefix = 'bc', lockTtlMs = 5000, lockWaitMs = 4000 } = {}) {
    this.r = redis;
    this.opLogSize = opLogSize;
    this.undoDepth = undoDepth;
    this.p = prefix;
    this.lockTtlMs = lockTtlMs;
    this.lockWaitMs = lockWaitMs;
    this.local = new LocalQueue();
    this.localFlush = new LocalQueue();
    this.kind = 'redis';
    this.r.defineCommand('bcRelease', { numberOfKeys: 1, lua: RELEASE_LUA });
  }

  k(roomId, what) {
    return `${this.p}:{${roomId}}:${what}`;
  }

  async acquire(key) {
    const token = crypto.randomBytes(8).toString('hex');
    const deadline = Date.now() + this.lockWaitMs;
    let wait = 1;
    for (;;) {
      const ok = await this.r.set(key, token, 'PX', this.lockTtlMs, 'NX');
      if (ok) return token;
      if (Date.now() > deadline) throw new Error(`lock timeout ${key}`);
      await sleep(wait);
      wait = Math.min(wait * 2, 20);
    }
  }

  async withLock(key, queue, fn) {
    return queue.run(key, async () => {
      const token = await this.acquire(key);
      try {
        return await fn();
      } finally {
        await this.r.bcRelease(key, token);
      }
    });
  }

  withRoomLock(roomId, fn) {
    return this.withLock(this.k(roomId, 'lock'), this.local, fn);
  }
  withFlushLock(roomId, fn) {
    return this.withLock(this.k(roomId, 'flock'), this.localFlush, fn);
  }

  async isLoaded(roomId) {
    return (await this.r.exists(this.k(roomId, 'rev'))) === 1;
  }

  async loadRoom(roomId, { rev = 0, elements = {} }) {
    const m = this.r.multi();
    m.del(this.k(roomId, 'els'), this.k(roomId, 'log'), this.k(roomId, 'dirty'));
    const entries = Object.entries(elements);
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500).flatMap(([id, el]) => [id, JSON.stringify(el)]);
      m.hset(this.k(roomId, 'els'), ...chunk);
    }
    m.set(this.k(roomId, 'epoch'), crypto.randomBytes(6).toString('hex'), 'EX', ROOM_TTL_SEC);
    m.set(this.k(roomId, 'rev'), rev, 'EX', ROOM_TTL_SEC);
    if (entries.length) m.expire(this.k(roomId, 'els'), ROOM_TTL_SEC);
    await m.exec();
  }

  async replaceRoom(roomId, { elements }) {
    const { rev } = await this.getMeta(roomId);
    await this.loadRoom(roomId, { rev: rev + 1, elements });
    return this.getMeta(roomId);
  }

  async getMeta(roomId) {
    const [rev, epoch] = await this.r.mget(this.k(roomId, 'rev'), this.k(roomId, 'epoch'));
    return { rev: Number(rev || 0), epoch };
  }

  async getOpsSince(roomId, rev) {
    const { rev: now } = await this.getMeta(roomId);
    if (rev === now) return [];
    if (rev > now) return null;
    const count = now - rev;
    if (count > this.opLogSize) return null;
    const raw = await this.r.lrange(this.k(roomId, 'log'), -count, -1);
    if (raw.length < count) return null;
    const list = raw.map((s) => JSON.parse(s));
    if (list[0].rev !== rev + 1) return null;
    return list;
  }

  async getElements(roomId, ids) {
    if (!ids.length) return {};
    const vals = await this.r.hmget(this.k(roomId, 'els'), ...ids);
    const out = {};
    ids.forEach((id, i) => {
      if (vals[i]) out[id] = JSON.parse(vals[i]);
    });
    return out;
  }

  async getAllElements(roomId) {
    const all = await this.r.hgetall(this.k(roomId, 'els'));
    const out = {};
    for (const [id, v] of Object.entries(all)) out[id] = JSON.parse(v);
    return out;
  }

  async countElements(roomId) {
    return this.r.hlen(this.k(roomId, 'els'));
  }

  /** Must be called while holding the room lock; `prevRev` read under it. */
  async commit(roomId, entry, { upserts, deletes }, prevRev) {
    const rev = prevRev + 1;
    const ids = [...Object.keys(upserts), ...deletes];
    const m = this.r.multi();
    m.set(this.k(roomId, 'rev'), rev, 'EX', ROOM_TTL_SEC);
    m.expire(this.k(roomId, 'epoch'), ROOM_TTL_SEC);
    m.rpush(this.k(roomId, 'log'), JSON.stringify({ ...entry, rev }));
    m.ltrim(this.k(roomId, 'log'), -this.opLogSize, -1);
    m.expire(this.k(roomId, 'log'), ROOM_TTL_SEC);
    const flat = Object.entries(upserts).flatMap(([id, el]) => [id, JSON.stringify(el)]);
    if (flat.length) m.hset(this.k(roomId, 'els'), ...flat);
    if (deletes.length) m.hdel(this.k(roomId, 'els'), ...deletes);
    m.expire(this.k(roomId, 'els'), ROOM_TTL_SEC);
    if (ids.length) {
      m.sadd(this.k(roomId, 'dirty'), ...ids);
      m.sadd(`${this.p}:dirtyrooms`, roomId);
    }
    m.scard(this.k(roomId, 'dirty'));
    const res = await m.exec();
    const err = res.find(([e]) => e);
    if (err) throw err[0];
    return { rev, dirtyCount: res[res.length - 1][1] };
  }

  async popDirty(roomId) {
    const m = this.r.multi();
    m.smembers(this.k(roomId, 'dirty'));
    m.del(this.k(roomId, 'dirty'));
    m.srem(`${this.p}:dirtyrooms`, roomId);
    const res = await m.exec();
    return res[0][1] || [];
  }

  async markDirty(roomId, ids) {
    if (!ids.length) return;
    await this.r.multi().sadd(this.k(roomId, 'dirty'), ...ids).sadd(`${this.p}:dirtyrooms`, roomId).exec();
  }

  async dirtyRooms() {
    return this.r.smembers(`${this.p}:dirtyrooms`);
  }

  stackKey(kind, roomId, userId) {
    return this.k(roomId, `${kind}:${userId}`);
  }
  async pushStack(kind, roomId, userId, entry) {
    const key = this.stackKey(kind, roomId, userId);
    await this.r
      .multi()
      .rpush(key, JSON.stringify(entry))
      .ltrim(key, -this.undoDepth, -1)
      .expire(key, STACK_TTL_SEC)
      .exec();
  }
  async popStack(kind, roomId, userId) {
    const v = await this.r.rpop(this.stackKey(kind, roomId, userId));
    return v ? JSON.parse(v) : null;
  }
  async clearStack(kind, roomId, userId) {
    await this.r.del(this.stackKey(kind, roomId, userId));
  }

  async setSession(jti, data, ttlSec) {
    await this.r.set(`${this.p}:sess:${jti}`, JSON.stringify(data), 'EX', ttlSec);
  }
  async getSession(jti) {
    const v = await this.r.get(`${this.p}:sess:${jti}`);
    return v ? JSON.parse(v) : null;
  }
  async deleteSession(jti) {
    await this.r.del(`${this.p}:sess:${jti}`);
  }

  async ping() {
    return (await this.r.ping()) === 'PONG';
  }
  async close() {
    await this.r.quit();
  }
}

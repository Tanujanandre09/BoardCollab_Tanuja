// Persistence repositories. `createMongoRepos` is the production path;
// `createMemoryRepos` implements the same contract for tests and for running
// the server without MongoDB (PERSISTENCE=memory).

import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { User, Session } from './models.js';

export const toSubdoc = (el) => {
  const { id, type, ...data } = el;
  return { id, type, data, timestamp: new Date() };
};
export const fromSubdoc = (d) => ({ ...(d.data || {}), id: d.id, type: d.type });

const roomMeta = (s) => ({
  roomId: s.roomId,
  name: s.name,
  owner: s.owner ? String(s.owner) : null,
  isPrivate: !!s.isPrivate,
  accessCode: s.accessCode || null,
  users: (s.users || []).map((u) => ({ userId: String(u.userId), joinedAt: u.joinedAt })),
  rev: s.rev || 0,
  lastUpdated: s.lastUpdated,
});

/**
 * Build the ordered bulkWrite batch that persists a flush. Changed elements
 * are pulled and re-pushed (cheaper than one positional update per element
 * and naturally idempotent), deleted ones are pulled. Exported for tests.
 */
export function buildFlushOps(roomId, { upserts, deletes, rev, syncNonce }) {
  const ops = [];
  const changedIds = [...upserts.map((e) => e.id), ...deletes];
  if (changedIds.length) {
    ops.push({ updateOne: { filter: { roomId }, update: { $pull: { elements: { id: { $in: changedIds } } } } } });
  }
  if (upserts.length) {
    ops.push({ updateOne: { filter: { roomId }, update: { $push: { elements: { $each: upserts.map(toSubdoc) } } } } });
  }
  ops.push({
    updateOne: {
      filter: { roomId },
      update: { $set: { rev, syncNonce, lastUpdated: new Date() } },
    },
  });
  return ops;
}

export function createMongoRepos({ logger } = {}) {
  let txSupported = null;
  const supportsTransactions = async () => {
    if (txSupported !== null) return txSupported;
    try {
      const hello = await mongoose.connection.db.admin().command({ hello: 1 });
      txSupported = Boolean(hello.setName || hello.msg === 'isdbgrid');
    } catch {
      txSupported = false;
    }
    if (!txSupported) logger?.warn('MongoDB is not a replica set: flushes run without transactions');
    return txSupported;
  };

  return {
    kind: 'mongo',
    supportsTransactions,
    users: {
      async create({ name, email, passwordHash }) {
        const u = await User.create({ name, email, passwordHash });
        return { id: String(u._id), name: u.name, email: u.email, passwordHash: u.passwordHash };
      },
      async findByEmail(email) {
        const u = await User.findOne({ email: email.toLowerCase() }).lean();
        return u && { id: String(u._id), name: u.name, email: u.email, passwordHash: u.passwordHash };
      },
      async findById(id) {
        if (!mongoose.isValidObjectId(id)) return null;
        const u = await User.findById(id).lean();
        return u && { id: String(u._id), name: u.name, email: u.email };
      },
    },
    sessions: {
      async create({ roomId, name, owner, isPrivate, accessCode }) {
        const s = await Session.create({
          roomId,
          name,
          owner,
          isPrivate,
          accessCode,
          users: [{ userId: owner, joinedAt: new Date() }],
        });
        return roomMeta(s);
      },
      async findByRoomId(roomId) {
        const s = await Session.findOne({ roomId }, { elements: 0 }).lean();
        return s && roomMeta(s);
      },
      async listVisible(userId) {
        const list = await Session.find(
          { $or: [{ isPrivate: false }, { owner: userId }, { 'users.userId': userId }] },
          { elements: 0 }
        )
          .sort({ lastUpdated: -1 })
          .limit(100)
          .lean();
        return list.map(roomMeta);
      },
      async addUser(roomId, userId) {
        await Session.updateOne(
          { roomId, 'users.userId': { $ne: userId } },
          { $push: { users: { userId, joinedAt: new Date() } } }
        );
      },
      async loadElements(roomId) {
        const s = await Session.findOne({ roomId }, { elements: 1, rev: 1 }).lean();
        if (!s) return null;
        const elements = {};
        for (const d of s.elements || []) elements[d.id] = fromSubdoc(d);
        return { rev: s.rev || 0, elements };
      },
      /** Persist one flush batch atomically (transaction when available). */
      async applyElementChanges(roomId, changes) {
        const syncNonce = crypto.randomBytes(8).toString('hex');
        const ops = buildFlushOps(roomId, { ...changes, syncNonce });
        if (await supportsTransactions()) {
          const session = await mongoose.startSession();
          try {
            await session.withTransaction(() => Session.bulkWrite(ops, { session, ordered: true }));
          } finally {
            await session.endSession();
          }
        } else {
          await Session.bulkWrite(ops, { ordered: true });
        }
        return { syncNonce };
      },
    },
  };
}

export function createMemoryRepos() {
  const users = new Map();
  const rooms = new Map();
  const newId = () => crypto.randomBytes(12).toString('hex');
  return {
    kind: 'memory',
    supportsTransactions: async () => false,
    users: {
      async create({ name, email, passwordHash }) {
        const e = email.toLowerCase();
        if ([...users.values()].some((u) => u.email === e)) {
          const err = new Error('duplicate key');
          err.code = 11000;
          throw err;
        }
        const u = { id: newId(), name, email: e, passwordHash };
        users.set(u.id, u);
        return { ...u };
      },
      async findByEmail(email) {
        const u = [...users.values()].find((x) => x.email === email.toLowerCase());
        return u ? { ...u } : null;
      },
      async findById(id) {
        const u = users.get(id);
        return u ? { id: u.id, name: u.name, email: u.email } : null;
      },
    },
    sessions: {
      async create({ roomId, name, owner, isPrivate, accessCode }) {
        if (rooms.has(roomId)) {
          const err = new Error('duplicate key');
          err.code = 11000;
          throw err;
        }
        const s = {
          roomId,
          name,
          owner,
          isPrivate,
          accessCode,
          users: [{ userId: owner, joinedAt: new Date() }],
          elements: {},
          rev: 0,
          lastUpdated: new Date(),
        };
        rooms.set(roomId, s);
        return roomMeta(s);
      },
      async findByRoomId(roomId) {
        const s = rooms.get(roomId);
        return s ? roomMeta(s) : null;
      },
      async listVisible(userId) {
        return [...rooms.values()]
          .filter((s) => !s.isPrivate || s.owner === userId || s.users.some((u) => u.userId === userId))
          .sort((a, b) => b.lastUpdated - a.lastUpdated)
          .map(roomMeta);
      },
      async addUser(roomId, userId) {
        const s = rooms.get(roomId);
        if (s && !s.users.some((u) => u.userId === userId)) s.users.push({ userId, joinedAt: new Date() });
      },
      async loadElements(roomId) {
        const s = rooms.get(roomId);
        return s ? { rev: s.rev, elements: structuredClone(s.elements) } : null;
      },
      async applyElementChanges(roomId, { upserts, deletes, rev }) {
        const s = rooms.get(roomId);
        if (!s) return {};
        for (const el of upserts) s.elements[el.id] = structuredClone(el);
        for (const id of deletes) delete s.elements[id];
        s.rev = rev;
        s.lastUpdated = new Date();
        return {};
      },
      // test helper
      _raw: rooms,
    },
  };
}

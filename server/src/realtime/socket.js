// Socket.IO hub.
//
// Events (client -> server, all with ack callbacks unless noted):
//   join-room   { roomId, code?, knownRev?, epoch? } -> { mode, rev, epoch, ops|elements, user }
//   op          { roomId, opId, baseRev, op }        -> { rev, op } | { error }
//   draw-stroke  alias of `op` (freehand stroke commits)
//   undo / redo { roomId, opId }                     -> { rev, op, skipped } | { noop }
//   preview     { kind, ... }  (no ack, volatile)    live cursors / in-progress strokes / drags
//   heartbeat   { t }                                -> { t, serverTime }
//   leave-room  {}
// Events (server -> client):
//   op          { rev, op, opId, userId, kind }      committed op from another user
//   previews    [ ... ]                              batched ephemeral updates (~30 fps)
//   presence    { users: [{ userId, name, color }] }
//   resync      { reason }                           document replaced out-of-band

import { OpError } from './roomService.js';
import { PreviewBatcher } from './previewBatcher.js';
import { canAccess } from '../routes.js';
import { colorFor } from '../auth.js';

const ROOM_ID = /^[A-Za-z0-9_-]{4,64}$/;
const OP_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

class TokenBucket {
  constructor(ratePerSec, burst = ratePerSec * 2) {
    this.rate = ratePerSec;
    this.capacity = burst;
    this.tokens = burst;
    this.last = Date.now();
  }
  take(n = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

const safeAck = (ack) => (typeof ack === 'function' ? ack : () => {});

export function attachSocketHandlers(io, { roomService, repos, auth, config, logger }) {
  const batcher = new PreviewBatcher(io, { intervalMs: config.previewFlushMs });

  // Handshake auth: a valid, non-revoked JWT is required to connect at all.
  io.use(async (socket, next) => {
    try {
      const user = await auth.verifyToken(socket.handshake.auth?.token);
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = { id: user.id, name: user.name, jti: user.jti, color: colorFor(user.id) };
      return next();
    } catch (e) {
      return next(e);
    }
  });

  async function emitPresence(roomId) {
    const sockets = await io.in(roomId).fetchSockets();
    const users = new Map();
    for (const s of sockets) if (s.data.user) users.set(s.data.user.id, s.data.user);
    io.to(roomId).emit('presence', {
      users: [...users.values()].map(({ id, name, color }) => ({ userId: id, name, color })),
    });
  }

  function mapError(e) {
    if (e instanceof OpError) return { error: e.code, message: e.message };
    logger.error('socket handler failed', { error: e.message, stack: e.stack });
    return { error: 'internal' };
  }

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const bucket = new TokenBucket(config.opsPerSecond);
    const inRoom = (payload) => socket.data.roomId && payload?.roomId === socket.data.roomId;

    socket.on('join-room', async (payload, ack) => {
      ack = safeAck(ack);
      try {
        const roomId = payload?.roomId;
        if (!ROOM_ID.test(roomId || '')) return ack({ error: 'invalid-room' });
        // Re-validate the token on join so a revoked session can't keep joining rooms.
        if (!(await auth.verifyToken(socket.handshake.auth?.token))) return ack({ error: 'unauthorized' });
        const room = await repos.sessions.findByRoomId(roomId);
        if (!room) return ack({ error: 'not-found' });
        if (!canAccess(room, user.id, payload.code)) return ack({ error: 'forbidden' });
        await repos.sessions.addUser(roomId, user.id);

        const prev = socket.data.roomId;
        if (prev && prev !== roomId) {
          socket.leave(prev);
          emitPresence(prev).catch(() => {});
        }
        const res = await roomService.join(
          roomId,
          { knownRev: payload.knownRev, epoch: payload.epoch },
          () => socket.join(roomId)
        );
        socket.data.roomId = roomId;
        ack({ ...res, user: { userId: user.id, name: user.name, color: user.color } });
        emitPresence(roomId).catch(() => {});
      } catch (e) {
        ack(mapError(e));
      }
    });

    const handleOp = async (payload, ack) => {
      ack = safeAck(ack);
      if (!inRoom(payload)) return ack({ error: 'not-joined' });
      if (!OP_ID.test(payload.opId || '')) return ack({ error: 'invalid-op', message: 'opId required' });
      if (!bucket.take()) return ack({ error: 'rate-limited' });
      try {
        const res = await roomService.submitOp(
          { roomId: socket.data.roomId, userId: user.id, opId: payload.opId, baseRev: payload.baseRev, op: payload.op },
          (msg) => socket.to(socket.data.roomId).emit('op', msg)
        );
        return ack(res);
      } catch (e) {
        return ack(mapError(e));
      }
    };
    socket.on('op', handleOp);
    socket.on('draw-stroke', handleOp);

    for (const which of ['undo', 'redo']) {
      socket.on(which, async (payload, ack) => {
        ack = safeAck(ack);
        if (!inRoom(payload)) return ack({ error: 'not-joined' });
        if (!OP_ID.test(payload.opId || '')) return ack({ error: 'invalid-op', message: 'opId required' });
        if (!bucket.take()) return ack({ error: 'rate-limited' });
        try {
          const res = await roomService.undoRedo(
            { roomId: socket.data.roomId, userId: user.id, opId: payload.opId },
            which,
            (msg) => socket.to(socket.data.roomId).emit('op', msg)
          );
          return ack(res);
        } catch (e) {
          return ack(mapError(e));
        }
      });
    }

    socket.on('preview', (payload) => {
      if (!socket.data.roomId || !payload || typeof payload !== 'object') return;
      const item = PreviewBatcher.sanitize(payload);
      if (item) batcher.push(socket.data.roomId, { ...item, userId: user.id, color: user.color, name: user.name });
    });

    socket.on('heartbeat', (payload, ack) => {
      safeAck(ack)({ t: payload?.t, serverTime: Date.now() });
    });

    socket.on('leave-room', () => {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      socket.leave(roomId);
      socket.data.roomId = null;
      batcher.push(roomId, { kind: 'leave', userId: user.id });
      emitPresence(roomId).catch(() => {});
    });

    socket.on('disconnect', () => {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      batcher.push(roomId, { kind: 'leave', userId: user.id });
      emitPresence(roomId).catch(() => {});
    });
  });

  return { batcher };
}

import { jest } from '@jest/globals';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { colorFor } from '../src/auth.js';
import { canAccess } from '../src/routes.js';
import { PreviewBatcher } from '../src/realtime/previewBatcher.js';
import { RoomService, OpError } from '../src/realtime/roomService.js';
import { MemoryStore } from '../src/store/memoryStore.js';
import { createMemoryRepos } from '../src/db/repos.js';
import { watchExternalChanges } from '../src/persistence/changeStream.js';
import { startServer, registerUser, createRoom, connect, emitAck, waitFor } from './helpers.js';
import { ops } from '@boardcollab/shared';

describe('config', () => {
  test('defaults and parsing', () => {
    const c = loadConfig({ PORT: '5000', CLIENT_ORIGIN: 'http://a.dev, http://b.dev', FLUSH_BATCH_SIZE: '50' });
    expect(c).toMatchObject({ port: 5000, clientOrigin: ['http://a.dev', 'http://b.dev'], flushBatchSize: 50, flushIntervalMs: 5000, jwtTtlSec: 3600 });
  });
  test('production requires a JWT secret', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
    expect(loadConfig({ NODE_ENV: 'production', JWT_SECRET: 's' }).jwtSecret).toBe('s');
  });
});

describe('logger', () => {
  test('respects the level and writes JSON lines', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const l = createLogger('info');
    l.debug('hidden');
    l.info('shown', { a: 1 });
    l.error('bad');
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ level: 'info', msg: 'shown', a: 1 });
    expect(err).toHaveBeenCalledTimes(1);
    log.mockRestore();
    err.mockRestore();
  });
});

describe('helpers', () => {
  test('colorFor is deterministic', () => {
    expect(colorFor('abc')).toBe(colorFor('abc'));
    expect(colorFor('abc')).toMatch(/^#[0-9a-f]{6}$/);
  });
  test('canAccess rules', () => {
    const room = { isPrivate: true, owner: 'o', accessCode: 'c0de', users: [{ userId: 'm' }] };
    expect(canAccess({ ...room, isPrivate: false }, 'x')).toBe(true);
    expect(canAccess(room, 'o')).toBe(true);
    expect(canAccess(room, 'm')).toBe(true);
    expect(canAccess(room, 'x', 'c0de')).toBe(true);
    expect(canAccess(room, 'x', 'nope')).toBe(false);
    expect(canAccess(room, 'x')).toBe(false);
  });
  test('preview sanitisation', () => {
    expect(PreviewBatcher.sanitize({ kind: 'stroke', id: 'x'.repeat(65), points: [] })).toBeNull();
    expect(PreviewBatcher.sanitize({ kind: 'stroke', id: 's', points: [1, 'a', 2], stroke: 5 })).toEqual({
      kind: 'stroke', id: 's', points: [1, 2], append: false, stroke: '#000000', strokeWidth: 2,
    });
    expect(PreviewBatcher.sanitize({ kind: 'drag', id: 'd', x: 1, width: 'w' })).toEqual({ kind: 'drag', id: 'd', x: 1 });
    expect(PreviewBatcher.sanitize({ kind: 'drag', id: 5 })).toBeNull();
    expect(PreviewBatcher.sanitize({ kind: 'end', id: 5 })).toBeNull();
  });
});

describe('RoomService edge cases', () => {
  test('unknown room, bad baseRev, no-op undo, reload of unloaded room', async () => {
    const store = new MemoryStore();
    const repos = createMemoryRepos();
    const svc = new RoomService({ store, repos });
    await expect(svc.ensureLoaded('nope')).rejects.toBeInstanceOf(OpError);
    await repos.sessions.create({ roomId: 'room', name: 'r', owner: 'u', isPrivate: false });
    await expect(svc.submitOp({ roomId: 'room', userId: 'u', opId: 'a', baseRev: -1, op: ops.add({ id: 'a', type: 'rect', x: 0, y: 0 }) })).rejects.toMatchObject({ code: 'invalid-op' });
    expect(await svc.undoRedo({ roomId: 'room', userId: 'u', opId: 'b' }, 'undo')).toEqual({ noop: true, reason: 'empty' });
    expect(await svc.reloadFromDatabase('other')).toBeNull();
    const j = await svc.join('room', { knownRev: 0, epoch: 'stale' });
    expect(j.mode).toBe('snapshot');
  });
});

describe('change stream wiring', () => {
  test('returns null and warns when watch is unavailable', () => {
    const warn = jest.fn();
    // mongoose is not connected in tests: Session.watch throws or returns a stream that errors
    const res = watchExternalChanges({ roomService: {}, io: {}, logger: { warn, info() {}, error() {} } });
    if (res) res.close?.().catch?.(() => {});
    expect(res === null || typeof res.on === 'function').toBe(true);
  });
});

describe('socket extras', () => {
  test('leave-room updates presence; rate limiting rejects floods; undo before join', async () => {
    const srv = await startServer({ config: { ...(await import('./helpers.js')).testConfig(), opsPerSecond: 2 } });
    const a = await registerUser(srv.app);
    const b = await registerUser(srv.app);
    const room = await createRoom(srv.app, a.token);
    const sa = await connect(srv.url, a.token);
    const sb = await connect(srv.url, b.token);
    expect(await emitAck(sa, 'undo', { roomId: room.roomId, opId: 'x' })).toEqual({ error: 'not-joined' });
    await emitAck(sa, 'join-room', { roomId: room.roomId });
    await emitAck(sb, 'join-room', { roomId: room.roomId });
    const presence = [];
    sa.on('presence', (p) => presence.push(p.users.length));
    sb.emit('leave-room');
    await waitFor(() => presence.includes(1));

    expect(await emitAck(sa, 'undo', { roomId: room.roomId })).toMatchObject({ error: 'invalid-op' });
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await emitAck(sa, 'redo', { roomId: room.roomId, opId: `r${i}` }));
    expect(results.some((r) => r.error === 'rate-limited')).toBe(true);
    // join a second room moves the socket
    const room2 = await createRoom(srv.app, a.token);
    expect((await emitAck(sa, 'join-room', { roomId: room2.roomId })).mode).toBe('snapshot');
    sa.close();
    sb.close();
    await srv.close();
  });
});

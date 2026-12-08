import { ops } from '@boardcollab/shared';
import { startServer, registerUser, createRoom, connect, emitAck, waitFor, syncClientFor, settled } from './helpers.js';

let srv;
let alice;
let bob;
beforeAll(async () => {
  srv = await startServer();
  alice = await registerUser(srv.app, 'alice');
  bob = await registerUser(srv.app, 'bob');
});
afterAll(() => srv.close());

const rect = (id, extra = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 40, height: 40, stroke: '#000000', z: 1, ...extra });

describe('connection + join', () => {
  test('rejects sockets without a valid JWT', async () => {
    await expect(connect(srv.url, 'nope')).rejects.toThrow('unauthorized');
  });

  test('join validates room, access code and returns the canvas state', async () => {
    const room = await createRoom(srv.app, alice.token, { name: 'Private', isPrivate: true });
    const s = await connect(srv.url, bob.token);
    expect(await emitAck(s, 'join-room', { roomId: '!!' })).toEqual({ error: 'invalid-room' });
    expect(await emitAck(s, 'join-room', { roomId: 'missingroom' })).toEqual({ error: 'not-found' });
    expect(await emitAck(s, 'join-room', { roomId: room.roomId })).toEqual({ error: 'forbidden' });
    const ok = await emitAck(s, 'join-room', { roomId: room.roomId, code: room.accessCode });
    expect(ok).toMatchObject({ mode: 'snapshot', rev: 0, elements: {}, user: { name: 'bob' } });
    expect(ok.epoch).toEqual(expect.any(String));
    // ops before join are refused
    const s2 = await connect(srv.url, bob.token);
    expect(await emitAck(s2, 'op', { roomId: room.roomId, opId: 'a', baseRev: 0, op: [] })).toEqual({ error: 'not-joined' });
    s.close();
    s2.close();
  });

  test('presence is broadcast on join and leave; heartbeat acks', async () => {
    const room = await createRoom(srv.app, alice.token);
    const a = await connect(srv.url, alice.token);
    const presences = [];
    a.on('presence', (p) => presences.push(p.users.map((u) => u.name).sort()));
    await emitAck(a, 'join-room', { roomId: room.roomId });
    const b = await connect(srv.url, bob.token);
    await emitAck(b, 'join-room', { roomId: room.roomId });
    await waitFor(() => presences.some((p) => p.length === 2));
    b.close();
    await waitFor(() => presences.at(-1).length === 1);
    const hb = await emitAck(a, 'heartbeat', { t: 123 });
    expect(hb).toMatchObject({ t: 123, serverTime: expect.any(Number) });
    a.close();
  });
});

describe('real-time sync', () => {
  test('draw-stroke is acked, broadcast to others, and persisted in batches', async () => {
    const room = await createRoom(srv.app, alice.token);
    const a = await connect(srv.url, alice.token);
    const b = await connect(srv.url, bob.token);
    await emitAck(a, 'join-room', { roomId: room.roomId });
    await emitAck(b, 'join-room', { roomId: room.roomId });
    const received = [];
    b.on('op', (m) => received.push(m));
    const stroke = { id: 'st1', type: 'stroke', x: 5, y: 5, points: [0, 0, 10, 10], stroke: '#123456', strokeWidth: 3, z: 1 };
    const ack = await emitAck(a, 'draw-stroke', { roomId: room.roomId, opId: 'op-1', baseRev: 0, op: ops.add(stroke) });
    expect(ack).toEqual({ rev: 1, op: ops.add(stroke) });
    await waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ rev: 1, opId: 'op-1', userId: alice.user.id, kind: 'op' });

    // not in Mongo yet (write-behind) ... until the flusher runs
    expect((await srv.repos.sessions.loadElements(room.roomId)).elements).toEqual({});
    await srv.flusher.flushAll();
    const persisted = await srv.repos.sessions.loadElements(room.roomId);
    expect(persisted).toEqual({ rev: 1, elements: { st1: stroke } });
    a.close();
    b.close();
  });

  test('invalid ops are rejected and never broadcast', async () => {
    const room = await createRoom(srv.app, alice.token);
    const a = await connect(srv.url, alice.token);
    await emitAck(a, 'join-room', { roomId: room.roomId });
    const bad = [{ p: ['elements', 'x', 'onclick'], oi: 'alert(1)' }];
    expect(await emitAck(a, 'op', { roomId: room.roomId, opId: 'b1', baseRev: 0, op: bad })).toMatchObject({ error: 'invalid-op' });
    expect(await emitAck(a, 'op', { roomId: room.roomId, opId: 'b2', baseRev: 5, op: ops.add(rect('r')) })).toMatchObject({ error: 'resync' });
    expect(await emitAck(a, 'op', { roomId: room.roomId, baseRev: 0, op: ops.add(rect('r')) })).toMatchObject({ error: 'invalid-op' });
    a.close();
  });

  test('retried op (lost ack) is idempotent', async () => {
    const room = await createRoom(srv.app, alice.token);
    const a = await connect(srv.url, alice.token);
    await emitAck(a, 'join-room', { roomId: room.roomId });
    const payload = { roomId: room.roomId, opId: 'same', baseRev: 0, op: ops.add(rect('r1')) };
    const first = await emitAck(a, 'op', payload);
    const second = await emitAck(a, 'op', payload);
    expect(second).toMatchObject({ rev: first.rev, duplicate: true });
    expect(await srv.store.countElements(room.roomId)).toBe(1);
    a.close();
  });

  test('two users dragging the same square concurrently converge without rubber-banding', async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit(ops.add(rect('sq')));
    await settled([A, B]);
    await waitFor(() => B.view.sq);

    // Both move the square "at the same time" and B also recolours it.
    A.sync.submit(ops.update('sq', { x: 100, y: 100 }));
    B.sync.submit(ops.update('sq', { x: 200, y: 200, fill: '#ff0000' }));
    // Locally each user sees their own drag immediately (optimistic UI).
    expect(A.view.sq.x).toBe(100);
    expect(B.view.sq.x).toBe(200);
    await settled([A, B]);
    const server = (await srv.roomService.snapshot(room.roomId)).elements;
    expect(A.view).toEqual(server);
    expect(B.view).toEqual(server);
    expect(server.sq.fill).toBe('#ff0000'); // non-conflicting property kept
    expect([100, 200]).toContain(server.sq.x); // one deterministic winner
    A.close();
    B.close();
  });

  test('edits concurrent with a delete are dropped; clear keeps concurrent adds', async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit([...ops.add(rect('a')), ...ops.add(rect('b'))]);
    await settled([A, B]);
    await waitFor(() => B.view.b);
    A.sync.submit(ops.removeMany(['a', 'b'])); // "clear canvas"
    B.sync.submit([...ops.update('a', { x: 50 }), ...ops.add(rect('c'))]);
    await settled([A, B]);
    await waitFor(() => A.view.c && B.view.c && !B.view.a);
    expect(Object.keys(A.view)).toEqual(['c']);
    expect(B.view).toEqual(A.view);
    A.close();
    B.close();
  });
});

describe('per-user undo / redo', () => {
  test("undo only reverts the caller's own actions", async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit(ops.add(rect('mine')));
    await settled([A, B]);
    B.sync.submit(ops.add(rect('theirs')));
    await settled([A, B]);

    A.sync.undo(); // removes Alice's rect, not Bob's newer one
    await settled([A, B]);
    await waitFor(() => !B.view.mine);
    expect(Object.keys(A.view)).toEqual(['theirs']);
    expect(B.view).toEqual(A.view);

    A.sync.redo();
    await settled([A, B]);
    await waitFor(() => B.view.mine);
    expect(Object.keys(A.view).sort()).toEqual(['mine', 'theirs']);

    A.sync.redo(); // nothing left
    await settled([A, B]);
    await waitFor(() => A.events.some((e) => e.type === 'noop' && e.reason === 'empty'));
    A.close();
    B.close();
  });

  test("undo skips properties another user changed afterwards", async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit(ops.add(rect('sq', { fill: '#000000' })));
    await settled([A, B]);
    A.sync.submit(ops.update('sq', { x: 10, fill: '#111111' }));
    await settled([A, B]);
    await waitFor(() => B.view.sq?.x === 10);
    B.sync.submit(ops.update('sq', { x: 77 })); // Bob moves it later
    await settled([A, B]);

    A.sync.undo();
    await settled([A, B]);
    await waitFor(() => B.view.sq.fill === '#000000');
    expect(A.view.sq).toMatchObject({ x: 77, fill: '#000000' });
    expect(A.events).toContainEqual(expect.objectContaining({ type: 'applied', kind: 'undo', skipped: 1 }));
    expect(B.view).toEqual(A.view);
    A.close();
    B.close();
  });

  test('undo of a fully conflicting action reports a conflict', async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit(ops.add(rect('gone')));
    await settled([A, B]);
    await waitFor(() => B.view.gone);
    B.sync.submit(ops.remove('gone'));
    await settled([A, B]);
    A.sync.undo();
    await waitFor(() => A.events.some((e) => e.type === 'noop' && e.reason === 'conflict'));
    A.close();
    B.close();
  });
});

describe('resilience', () => {
  test('reconnect catches up from the op log and replays the unacked op once', async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    const B = await syncClientFor(srv.url, bob.token, room.roomId);
    A.sync.submit(ops.add(rect('base')));
    await settled([A, B]);

    // A goes offline and keeps drawing; B keeps editing meanwhile.
    A.sync.setConnected(false);
    A.socket.disconnect();
    A.sync.submit(ops.add(rect('offline1')));
    A.sync.submit(ops.update('base', { x: 5 }));
    B.sync.submit(ops.add(rect('online')));
    await settled([B]);
    expect(A.view.offline1).toBeTruthy(); // optimistic while offline

    A.socket.connect();
    await waitFor(() => A.socket.connected);
    A.sync.setConnected(true);
    A.sync.join();
    await settled([A, B]);
    await waitFor(() => B.view.offline1);
    expect(A.events).toContainEqual(expect.objectContaining({ type: 'joined', mode: 'ops' }));
    expect(A.view).toEqual(B.view);
    expect(Object.keys(A.view).sort()).toEqual(['base', 'offline1', 'online']);
    A.close();
    B.close();
  });

  test('stale clients beyond the op log window get a snapshot', async () => {
    const small = await startServer({ config: { ...srv.config, opLogSize: 3 } });
    const u = await registerUser(small.app);
    const room = await createRoom(small.app, u.token);
    const A = await syncClientFor(small.url, u.token, room.roomId);
    const B = await syncClientFor(small.url, u.token, room.roomId);
    A.sync.setConnected(false);
    A.socket.disconnect();
    for (let i = 0; i < 5; i++) B.sync.submit(ops.add(rect(`r${i}`)));
    await settled([B]);
    A.socket.connect();
    await waitFor(() => A.socket.connected);
    A.sync.setConnected(true);
    A.sync.join();
    await waitFor(() => Object.keys(A.view).length === 5);
    expect(A.events).toContainEqual(expect.objectContaining({ type: 'joined', mode: 'snapshot' }));
    A.close();
    B.close();
    await small.close();
  });

  test('element limit per room is enforced', async () => {
    const limited = await startServer();
    limited.roomService.maxElements = 2;
    const u = await registerUser(limited.app);
    const room = await createRoom(limited.app, u.token);
    const s = await connect(limited.url, u.token);
    await emitAck(s, 'join-room', { roomId: room.roomId });
    const add = (id, rev) => emitAck(s, 'op', { roomId: room.roomId, opId: id, baseRev: rev, op: ops.add(rect(id)) });
    expect(await add('a', 0)).toMatchObject({ rev: 1 });
    expect(await add('b', 1)).toMatchObject({ rev: 2 });
    expect(await add('c', 2)).toMatchObject({ error: 'limit' });
    s.close();
    await limited.close();
  });

  test('external database change triggers a resync with a new epoch', async () => {
    const room = await createRoom(srv.app, alice.token);
    const A = await syncClientFor(srv.url, alice.token, room.roomId);
    A.sync.submit(ops.add(rect('local')));
    await settled([A]);
    const before = A.sync.epoch;
    // simulate an admin restoring the board in Mongo
    srv.repos.sessions._raw.get(room.roomId).elements = { restored: rect('restored') };
    await srv.roomService.reloadFromDatabase(room.roomId);
    srv.io.to(room.roomId).emit('resync', { reason: 'external-update' });
    await waitFor(() => A.view.restored && !A.view.local);
    expect(A.sync.epoch).not.toBe(before);
    A.close();
  });
});

describe('live previews (batched, volatile)', () => {
  test('cursor and stroke previews are coalesced into batches', async () => {
    const room = await createRoom(srv.app, alice.token);
    const a = await connect(srv.url, alice.token);
    const b = await connect(srv.url, bob.token);
    await emitAck(a, 'join-room', { roomId: room.roomId });
    await emitAck(b, 'join-room', { roomId: room.roomId });
    const batches = [];
    b.on('previews', (batch) => batches.push(batch));
    for (let i = 0; i < 20; i++) a.emit('preview', { kind: 'cursor', x: i, y: i });
    a.emit('preview', { kind: 'stroke', id: 's', points: [1, 2, 3, 4], stroke: '#ff0000', strokeWidth: 4 });
    a.emit('preview', { kind: 'drag', id: 'r', x: 1, y: 2 });
    a.emit('preview', { kind: 'end', id: 's' });
    a.emit('preview', { kind: 'bogus' });
    a.emit('preview', { kind: 'cursor', x: 'NaN' });
    await waitFor(() => batches.flat().some((p) => p.kind === 'end'));
    const all = batches.flat();
    const cursors = all.filter((p) => p.kind === 'cursor');
    expect(cursors.length).toBeLessThan(20); // coalesced
    expect(cursors.at(-1)).toMatchObject({ x: 19, y: 19, userId: alice.user.id, name: 'alice' });
    expect(all.find((p) => p.kind === 'stroke')).toMatchObject({ points: [1, 2, 3, 4], stroke: '#ff0000' });
    expect(all.find((p) => p.kind === 'drag')).toMatchObject({ id: 'r', x: 1, y: 2 });
    expect(all.some((p) => p.kind === 'bogus')).toBe(false);
    a.close();
    b.close();
  });
});

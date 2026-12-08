import { ops } from '@boardcollab/shared';
import { createBoardSession, joinErrorText } from '../sync/boardSession.js';
import { makeStore } from '../store/index.js';
import { fakeSocket, flush } from './utils.jsx';

vi.mock('idb-keyval', () => {
  const db = new Map();
  return {
    get: vi.fn(async (k) => db.get(k)),
    set: vi.fn(async (k, v) => db.set(k, structuredClone(v))),
    del: vi.fn(async (k) => db.delete(k)),
  };
});

function setup(handlers = {}, opts = {}) {
  const store = makeStore();
  let rev = 0;
  const socket = fakeSocket({
    'join-room': () => ({ mode: 'snapshot', rev, epoch: 'e1', elements: {}, user: { userId: 'me', name: 'Me', color: '#f00' } }),
    op: (p) => ({ rev: ++rev, op: p.op }),
    'draw-stroke': (p) => ({ rev: ++rev, op: p.op }),
    undo: () => ({ noop: true, reason: 'conflict' }),
    redo: () => ({ rev: ++rev, op: [], skipped: 2 }),
    heartbeat: (p) => ({ t: p.t }),
    ...handlers,
  });
  const session = createBoardSession({
    roomId: opts.roomId || 'room1',
    token: 't',
    dispatch: store.dispatch,
    socketFactory: () => socket,
    persistMs: 0,
    ...opts,
  });
  return { store, socket, session };
}

test('connect -> join -> submit -> ack updates Redux and status', async () => {
  const { store, socket, session } = setup();
  await session.restored;
  socket.connect();
  await flush();
  await flush();
  expect(store.getState().ui.connection.status).toBe('online');
  expect(store.getState().ui.me).toMatchObject({ userId: 'me' });

  session.submit(ops.add({ id: 'r', type: 'rect', x: 1, y: 1, width: 2, height: 2, z: 1 }));
  expect(store.getState().canvas.order).toEqual(['r']); // optimistic
  await flush();
  expect(socket.sent.find((s) => s.ev === 'op')).toBeTruthy();
  expect(store.getState().ui.connection).toMatchObject({ pending: 0, rev: 1 });

  // remote op + previews + presence
  socket.fire('op', { rev: 2, op: ops.update('r', { x: 50 }), userId: 'other', opId: 'x' });
  expect(store.getState().canvas.byId.r.x).toBe(50);
  socket.fire('previews', [{ kind: 'cursor', userId: 'other', x: 1, y: 1 }]);
  expect(session.previews.getState().cursors.size).toBe(1);
  socket.fire('presence', { users: [{ userId: 'me', name: 'Me' }] });
  expect(store.getState().ui.users).toHaveLength(1);

  // undo conflict / redo partial produce toasts
  session.undo();
  await flush();
  await flush();
  session.redo();
  await flush();
  await flush();
  const msgs = store.getState().ui.toasts.map((t) => t.message).join('|');
  expect(msgs).toMatch(/Nothing to undo/);
  expect(msgs).toMatch(/kept 2 newer edit/);

  // previews out
  session.cursor(1, 2);
  session.drag({ id: 'r', x: 3, y: 4 });
  session.strokePreview({ id: 's', points: [1, 2] });
  session.endPreview('s');
  session.ping();
  const kinds = socket.sent.filter((s) => s.ev === 'preview').map((s) => s.payload.kind);
  expect(kinds).toEqual(expect.arrayContaining(['cursor', 'drag', 'stroke', 'end']));
  session.dispose();
});

test('offline edits are persisted and restored on the next session', async () => {
  const a = setup({}, { roomId: 'offline-room' });
  await a.session.restored;
  // never connects: edits queue locally
  a.session.submit(ops.add({ id: 'q', type: 'rect', x: 0, y: 0, width: 1, height: 1, z: 1 }));
  a.socket.fire('disconnect');
  expect(a.store.getState().ui.connection.status).toBe('offline');
  a.session.dispose();
  await flush();

  const b = setup({}, { roomId: 'offline-room' });
  await b.session.restored;
  expect(b.store.getState().canvas.byId.q).toBeTruthy();
  expect(b.store.getState().ui.toasts[0].message).toMatch(/1 offline change/);
  b.socket.connect();
  await flush();
  await flush();
  await flush();
  expect(b.socket.sent.some((s) => s.ev === 'op' && s.payload.op[0].p[1] === 'q')).toBe(true);
  b.session.dispose();
});

test('errors: rejected op rolls back, unauthorized expires the session, resync rejoins', async () => {
  const { store, socket, session } = setup({ op: () => ({ error: 'invalid-op' }) });
  await session.restored;
  socket.connect();
  await flush();
  await flush();
  session.submit(ops.add({ id: 'bad', type: 'rect', x: 0, y: 0, width: 1, height: 1, z: 1 }));
  await flush();
  await flush();
  expect(store.getState().canvas.byId.bad).toBeUndefined();
  expect(store.getState().ui.toasts.at(-1).tone).toBe('error');

  const joins = () => socket.sent.filter((s) => s.ev === 'join-room').length;
  const before = joins();
  socket.fire('resync', { reason: 'external-update' });
  expect(joins()).toBe(before + 1);

  socket.fire('connect_error', new Error('unauthorized'));
  expect(store.getState().auth.token).toBeNull();
  socket.fire('connect_error', new Error('xhr poll error'));
  expect(store.getState().ui.connection.status).toBe('offline');
  session.dispose();
});

test('join errors are explained', async () => {
  const { store, socket, session } = setup({ 'join-room': () => ({ error: 'forbidden' }) });
  await session.restored;
  socket.connect();
  await flush();
  await flush();
  expect(store.getState().ui.toasts[0].message).toMatch(/private/);
  expect(joinErrorText('not-found')).toMatch(/not found/);
  expect(joinErrorText('unauthorized')).toMatch(/expired/);
  expect(joinErrorText('boom')).toMatch(/boom/);
  session.dispose();
});

test('browser offline event disconnects immediately; online reconnects', async () => {
  const { socket, session } = setup();
  await session.restored;
  socket.connect();
  window.dispatchEvent(new Event('offline'));
  expect(socket.connected).toBe(false);
  window.dispatchEvent(new Event('online'));
  expect(socket.connected).toBe(true);
  session.dispose();
});

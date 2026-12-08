import request from 'supertest';
import { io as ioc } from 'socket.io-client';
import { Redis } from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import { SyncClient, applyOp } from '@boardcollab/shared';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/store/memoryStore.js';
import { RedisStore } from '../src/store/redisStore.js';
import { createMemoryRepos } from '../src/db/repos.js';
import { createLogger } from '../src/logger.js';

export const REDIS_URL = process.env.TEST_REDIS_URL || '';

export function testConfig(overrides = {}) {
  return {
    ...loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret' }),
    flushIntervalMs: 60_000,
    previewFlushMs: 10,
    opsPerSecond: 10_000,
    ...overrides,
  };
}

/** Start a server on a random port. Pass `shared` to run several instances on one backend. */
export async function startServer({ config = testConfig(), repos, store, redis = false, prefix } = {}) {
  repos = repos || createMemoryRepos();
  const clients = [];
  let adapter = null;
  if (redis) {
    const main = new Redis(REDIS_URL);
    const pub = new Redis(REDIS_URL);
    const sub = pub.duplicate();
    clients.push(main, pub, sub);
    store = store || new RedisStore(main, { prefix, opLogSize: config.opLogSize });
    adapter = createAdapter(pub, sub, { key: `${prefix}#io` });
  }
  store = store || new MemoryStore({ opLogSize: config.opLogSize });
  const srv = createServer({ config, store, repos, logger: createLogger('silent'), adapter });
  await new Promise((r) => srv.httpServer.listen(0, r));
  const url = `http://127.0.0.1:${srv.httpServer.address().port}`;
  return {
    ...srv,
    url,
    store,
    repos,
    config,
    async close() {
      srv.realtime.batcher.stop();
      srv.io.close();
      await srv.flusher.stop().catch(() => {});
      await new Promise((r) => srv.httpServer.close(() => r()));
      await Promise.all(clients.map((c) => c.quit().catch(() => {})));
    },
  };
}

let userSeq = 0;
export async function registerUser(app, name = `user${++userSeq}`) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name, email: `${name}-${Date.now()}-${userSeq}@test.dev`, password: 'password123' });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body; // { token, user }
}

export async function createRoom(app, token, body = { name: 'Test room' }) {
  const res = await request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`).send(body);
  if (res.status !== 201) throw new Error(`create room failed ${res.status}`);
  return res.body.room;
}

export function connect(url, token) {
  return new Promise((resolve, reject) => {
    const s = ioc(url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    s.once('connect', () => resolve(s));
    s.once('connect_error', (e) => {
      s.close();
      reject(e);
    });
  });
}

export const emitAck = (socket, event, payload) =>
  new Promise((resolve) => socket.emit(event, payload, (res) => resolve(res)));

export const waitFor = async (pred, { timeout = 5000, interval = 10 } = {}) => {
  const start = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, interval));
  }
};

/** A SyncClient driven by a real Socket.IO connection, with a local view. */
export async function syncClientFor(url, token, roomId, extra = {}) {
  const socket = await connect(url, token);
  const view = {};
  const events = [];
  const sync = new SyncClient({
    roomId,
    clientId: `t${++userSeq}`,
    emit: (ev, payload, ack) => socket.emit(ev, payload, ack),
    onApply: (op) => applyOp(view, op),
    onReset: (doc) => {
      for (const k of Object.keys(view)) delete view[k];
      Object.assign(view, doc);
    },
    onEvent: (e) => events.push(e),
  });
  socket.on('op', (msg) => sync.receive(msg));
  socket.on('resync', () => sync.join(extra));
  sync.setConnected(true);
  sync.join(extra);
  await waitFor(() => sync.joined);
  return { socket, sync, view, events, close: () => (sync.dispose(), socket.close()) };
}

export const settled = (clients) => waitFor(() => clients.every((c) => c.sync.pending.length === 0 && !c.sync.buffer.size));

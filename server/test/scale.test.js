// End-to-end convergence over real Socket.IO connections, including
// undo/redo, and the same scenario split across TWO server instances that
// share Redis (store + Socket.IO adapter) — the horizontal-scaling setup.
import { ops } from '@boardcollab/shared';
import { startServer, registerUser, createRoom, syncClientFor, settled, waitFor, REDIS_URL } from './helpers.js';
import { createMemoryRepos } from '../src/db/repos.js';

function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function randomSession(clients, { steps = 200, seed = 1 } = {}) {
  const rand = rng(seed);
  let n = 0;
  for (let i = 0; i < steps; i++) {
    const c = clients[Math.floor(rand() * clients.length)];
    const ids = Object.keys(c.view);
    const r = rand();
    if (r < 0.3 || !ids.length) {
      c.sync.submit(ops.add({ id: `e${seed}_${n++}`, type: 'rect', x: 0, y: 0, width: 5, height: 5, z: n }));
    } else if (r < 0.4) c.sync.submit(ops.remove(ids[Math.floor(rand() * ids.length)]));
    else if (r < 0.5) c.sync.undo();
    else if (r < 0.55) c.sync.redo();
    else c.sync.submit(ops.update(ids[Math.floor(rand() * ids.length)], { x: Math.round(rand() * 500), y: Math.round(rand() * 500) }));
    if (rand() < 0.2) await new Promise((res) => setImmediate(res));
  }
  await settled(clients);
}

test('6 clients with random concurrent edits + undo/redo converge (single instance)', async () => {
  const srv = await startServer();
  const users = await Promise.all([1, 2, 3].map(() => registerUser(srv.app)));
  const room = await createRoom(srv.app, users[0].token);
  const clients = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => syncClientFor(srv.url, users[i % 3].token, room.roomId)));
  await randomSession(clients, { steps: 400, seed: 11 });
  const truth = (await srv.roomService.snapshot(room.roomId)).elements;
  await waitFor(() => clients.every((c) => JSON.stringify(Object.keys(c.view).sort()) === JSON.stringify(Object.keys(truth).sort())));
  for (const c of clients) expect(c.view).toEqual(truth);
  clients.forEach((c) => c.close());
  await srv.close();
});

const redisTest = REDIS_URL ? test : test.skip;
redisTest('two server instances behind Redis stay consistent', async () => {
  const prefix = `scale${Date.now()}`;
  const repos = createMemoryRepos(); // shared "Mongo"
  const s1 = await startServer({ repos, redis: true, prefix });
  const s2 = await startServer({ repos, redis: true, prefix, config: { ...s1.config, jwtSecret: s1.config.jwtSecret } });
  const u1 = await registerUser(s1.app);
  const u2 = await registerUser(s1.app);
  const room = await createRoom(s1.app, u1.token);
  const clients = [
    await syncClientFor(s1.url, u1.token, room.roomId),
    await syncClientFor(s2.url, u2.token, room.roomId),
    await syncClientFor(s1.url, u2.token, room.roomId),
    await syncClientFor(s2.url, u1.token, room.roomId),
  ];
  await randomSession(clients, { steps: 300, seed: 5 });
  const truth = (await s2.roomService.snapshot(room.roomId)).elements;
  const sameKeys = (c) => JSON.stringify(Object.keys(c.view).sort()) === JSON.stringify(Object.keys(truth).sort());
  await waitFor(() => clients.every(sameKeys));
  for (const c of clients) expect(c.view).toEqual(truth);
  // presence spans both instances via the Redis adapter
  const sockets = await s1.io.in(room.roomId).fetchSockets();
  expect(sockets).toHaveLength(4);
  clients.forEach((c) => c.close());
  await s1.close();
  await s2.close();
});

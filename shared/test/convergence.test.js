// Randomised convergence test for the full OT protocol.
//
// A simulated authoritative server and N SyncClients exchange messages over a
// hostile network: every message sits in a queue and is delivered in RANDOM
// order (worse than real sockets, which are FIFO per connection; this also
// covers broadcasts arriving out of order across server instances). Clients
// keep editing the same few elements concurrently. At the end every client's
// view — maintained incrementally exactly like the Redux slice — must equal
// the server document.

import { SyncClient, ops, applyOp, transformAgainst } from '../src/index.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function makeServer() {
  const server = { rev: 0, doc: {}, log: [], clients: new Map() };
  server.handle = (clientId, event, payload, ack) => {
    if (event === 'join-room') {
      ack({ mode: 'snapshot', rev: server.rev, epoch: 'e1', elements: structuredClone(server.doc) });
      return;
    }
    const since = server.log.filter((e) => e.rev > payload.baseRev);
    const dup = since.find((e) => e.opId === payload.opId);
    if (dup) return ack({ rev: dup.rev, op: dup.op });
    const op = transformAgainst(payload.op, since.map((e) => e.op), 'left');
    applyOp(server.doc, op);
    server.rev += 1;
    const entry = { rev: server.rev, op, opId: payload.opId, userId: clientId };
    server.log.push(entry);
    ack({ rev: server.rev, op });
    for (const [id, c] of server.clients) if (id !== clientId) c.deliver(() => c.sync.receive(structuredClone(entry)));
  };
  return server;
}

function runScenario(seed, { clients: nClients = 4, steps = 1500 } = {}) {
  const rand = rng(seed);
  const server = makeServer();
  const queue = []; // pending network deliveries (closures)

  const clients = [];
  for (let i = 0; i < nClients; i++) {
    const id = `c${i}`;
    const view = {};
    const c = { id, view };
    c.deliver = (fn) => queue.push(fn);
    c.sync = new SyncClient({
      roomId: 'room',
      clientId: id,
      gapTimeoutMs: 1e9,
      emit: (event, payload, ack) =>
        queue.push(() =>
          server.handle(id, event, structuredClone(payload), (res) => queue.push(() => ack(structuredClone(res))))
        ),
      onApply: (op) => applyOp(view, op),
      onReset: (doc) => {
        for (const k of Object.keys(view)) delete view[k];
        Object.assign(view, doc);
      },
    });
    server.clients.set(id, c);
    c.sync.setConnected(true);
    c.sync.join();
    clients.push(c);
  }

  const ids = ['a', 'b', 'c', 'd', 'e'];
  let nextId = 0;
  const randomOp = (c) => {
    const existing = Object.keys(c.view);
    const r = rand();
    if (r < 0.25 || existing.length === 0) {
      const id = rand() < 0.5 ? ids[Math.floor(rand() * ids.length)] + nextId++ : `n${nextId++}`;
      return ops.add({ id, type: 'rect', x: 0, y: 0, width: 5, height: 5, z: nextId });
    }
    const target = existing[Math.floor(rand() * existing.length)];
    if (r < 0.35) return ops.remove(target);
    if (r < 0.4) return ops.removeMany(existing.slice(0, 3)); // partial "clear"
    const props = {};
    if (rand() < 0.7) props.x = Math.round(rand() * 100);
    if (rand() < 0.5) props.y = Math.round(rand() * 100);
    if (rand() < 0.3) props.fill = `#${Math.floor(rand() * 0xffffff).toString(16).padStart(6, '0')}`;
    if (!Object.keys(props).length) props.x = 1;
    return ops.update(target, props);
  };

  for (let s = 0; s < steps; s++) {
    if (rand() < 0.35) {
      const c = clients[Math.floor(rand() * clients.length)];
      c.sync.submit(randomOp(c));
    } else if (queue.length) {
      const i = Math.floor(rand() * queue.length);
      queue.splice(i, 1)[0]();
    }
  }
  // Quiesce: deliver everything that is left (random order again).
  let guard = 0;
  while (queue.length && guard++ < 1e6) queue.splice(Math.floor(rand() * queue.length), 1)[0]();

  for (const c of clients) c.sync.dispose();
  return { server, clients };
}

describe('OT convergence under concurrent edits and message reordering', () => {
  test.each(Array.from({ length: Number(process.env.FUZZ_SEEDS || 12) }, (_, i) => i * 7919 + 1))('seed %i', (seed) => {
    const { server, clients } = runScenario(seed);
    expect(server.rev).toBeGreaterThan(100);
    for (const c of clients) {
      expect(c.sync.pending).toHaveLength(0);
      expect(c.sync.rev).toBe(server.rev);
      expect(c.sync.confirmed).toEqual(server.doc);
      expect(c.view).toEqual(server.doc);
    }
  });

  test('scales to many clients', () => {
    const { server, clients } = runScenario(5, { clients: 12, steps: 3000 });
    for (const c of clients) expect(c.view).toEqual(server.doc);
  });
});

#!/usr/bin/env node
// BoardCollab load test: N simulated users in one room, each drawing strokes
// and streaming cursor previews. Measures end-to-end sync latency (sender
// emits -> every other client receives the committed op) and ack latency.
//
//   node scripts/loadtest.js --url http://localhost:4000 --users 50 --duration 20
//   node scripts/loadtest.js --url http://localhost:4001,http://localhost:4002 --users 50   # 2 instances
//   node scripts/loadtest.js --users 20 --seed 10000                                       # 10k-element room
//
// Users are spread round-robin across the given URLs, so with several
// instances most fan-out crosses the Redis adapter.

import { io } from 'socket.io-client';
import { performance } from 'node:perf_hooks';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, [])
);
const URLS = (args.url || 'http://localhost:4000').split(',');
const USERS = Number(args.users || 50);
const DURATION = Number(args.duration || 20) * 1000;
const STROKES_PER_SEC = Number(args.rate || 0.5); // per user
const CURSOR_HZ = Number(args.cursorHz || 10);
const SEED = Number(args.seed || 0);
const JSON_OUT = args.json === 'true';

const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function api(base, path, body, token) {
  const res = await fetch(`${base}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

const connect = (url, token) =>
  new Promise((resolve, reject) => {
    const s = io(url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
const emitAck = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));

async function main() {
  const tag = Date.now().toString(36);
  log(`Registering ${USERS} users on ${URLS.join(', ')} ...`);
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const r = await api(URLS[0], '/auth/register', { name: `load${i}`, email: `load${i}-${tag}@bench.dev`, password: 'benchmark-pass' });
    users.push(r);
  }
  const { room } = await api(URLS[0], '/rooms', { name: `bench-${tag}` }, users[0].token);

  if (SEED) {
    log(`Seeding ${SEED} elements ...`);
    const s = await connect(URLS[0], users[0].token);
    let { rev } = await emitAck(s, 'join-room', { roomId: room.roomId });
    for (let i = 0; i < SEED; i += 500) {
      const op = [];
      for (let j = i; j < Math.min(SEED, i + 500); j++) {
        const pts = Array.from({ length: 40 }, (_, k) => Math.round(Math.sin(k + j) * 30 + k * 3));
        op.push({ p: ['elements', `seed${j}`], oi: { id: `seed${j}`, type: 'stroke', x: (j % 100) * 60, y: Math.floor(j / 100) * 60, points: pts, stroke: '#1971c2', strokeWidth: 2, z: j } });
      }
      const ack = await emitAck(s, 'op', { roomId: room.roomId, opId: `seed-${i}`, baseRev: rev, op });
      if (ack.error) throw new Error(`seed failed: ${ack.error}`);
      rev = ack.rev;
    }
    s.close();
  }

  log(`Connecting ${USERS} sockets ...`);
  const latencies = [];
  const acks = [];
  const joinTimes = [];
  let received = 0;
  let previewBatches = 0;
  let errors = 0;
  let disconnects = 0;
  const clients = [];
  for (let i = 0; i < USERS; i++) {
    const s = await connect(URLS[i % URLS.length], users[i].token);
    const t0 = now();
    const res = await emitAck(s, 'join-room', { roomId: room.roomId });
    joinTimes.push(now() - t0);
    if (res.error) throw new Error(`join failed: ${res.error}`);
    const c = { s, rev: res.rev, i, bytes: 0 };
    s.on('op', (msg) => {
      received++;
      c.rev = Math.max(c.rev, msg.rev);
      for (const comp of msg.op) {
        if (comp.oi?.createdAt) latencies.push(now() - comp.oi.createdAt);
      }
    });
    s.on('previews', () => previewBatches++);
    s.on('disconnect', () => disconnects++);
    clients.push(c);
  }
  const snapshotBytes = SEED ? Buffer.byteLength(JSON.stringify((await emitAck(clients[0].s, 'join-room', { roomId: room.roomId })).elements || {})) : 0;

  log(`Running for ${DURATION / 1000}s: ${STROKES_PER_SEC} strokes/s/user, cursors at ${CURSOR_HZ} Hz ...`);
  let sent = 0;
  let seq = 0;
  const end = Date.now() + DURATION;
  const timers = [];
  for (const c of clients) {
    // cursors
    timers.push(setInterval(() => c.s.emit('preview', { kind: 'cursor', x: Math.random() * 2000, y: Math.random() * 1000 }), 1000 / CURSOR_HZ));
    // strokes, de-synchronised start
    const loop = async () => {
      await sleep(Math.random() * (1000 / STROKES_PER_SEC));
      while (Date.now() < end) {
        const id = `u${c.i}s${seq++}`;
        const pts = Array.from({ length: 30 }, (_, k) => Math.round(k * 4 + Math.random() * 3));
        const el = { id, type: 'stroke', x: Math.random() * 2000, y: Math.random() * 1000, points: pts, stroke: '#e03131', strokeWidth: 3, z: seq, createdAt: now() };
        const t = now();
        sent++;
        const ack = await emitAck(c.s, 'draw-stroke', { roomId: room.roomId, opId: `${id}-op`, baseRev: c.rev, op: [{ p: ['elements', id], oi: el }] });
        if (ack.error) errors++;
        else {
          acks.push(now() - t);
          c.rev = Math.max(c.rev, ack.rev);
        }
        await sleep((1000 / STROKES_PER_SEC) * (0.5 + Math.random()));
      }
    };
    timers.push(loop());
  }
  await sleep(DURATION + 1500);
  timers.forEach((t) => typeof t === 'object' && t.unref && clearInterval(t));

  const expected = sent * (USERS - 1);
  const result = {
    users: USERS,
    instances: URLS.length,
    seededElements: SEED,
    durationSec: DURATION / 1000,
    opsCommitted: acks.length,
    opsPerSec: +(acks.length / (DURATION / 1000)).toFixed(1),
    deliveries: received,
    deliveryRatio: +(received / Math.max(1, expected)).toFixed(4),
    errors,
    disconnects,
    previewBatchesReceived: previewBatches,
    syncLatencyMs: { p50: round(pct(latencies, 50)), p95: round(pct(latencies, 95)), p99: round(pct(latencies, 99)), max: round(Math.max(0, ...latencies)) },
    ackLatencyMs: { p50: round(pct(acks, 50)), p95: round(pct(acks, 95)), p99: round(pct(acks, 99)) },
    joinMs: { p50: round(pct(joinTimes, 50)), p95: round(pct(joinTimes, 95)) },
    ...(SEED && { snapshotKB: Math.round(snapshotBytes / 1024) }),
  };
  if (JSON_OUT) console.log(JSON.stringify(result));
  else console.table ? printTable(result) : console.log(result);
  clients.forEach((c) => c.s.close());
  process.exit(0);
}

const round = (v) => Math.round(v * 10) / 10;
function log(m) {
  if (!JSON_OUT) console.log(m);
}
function printTable(r) {
  console.log('\nResults');
  console.log(JSON.stringify(r, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

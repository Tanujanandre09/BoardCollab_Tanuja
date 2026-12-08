# BoardCollab — real-time collaborative whiteboard

BoardCollab is a MERN whiteboard where many people draw on the same canvas at once. It supports freehand strokes, rectangles, ellipses and text, per-user undo/redo, PNG/SVG export, presence with live cursors, and an offline mode that queues edits and syncs them on reconnect.

The core is an **operational-transformation (OT) sequencer** built on `ot-json0`. It runs behind a **stateless Socket.IO hub that scales horizontally through Redis**. Writes reach **MongoDB through a batched write-behind flusher** that runs inside a transaction. The **React/Konva client renders only what is on screen** (viewport virtualisation), so boards stay at 60 fps with ~10k elements.

| | |
|---|---|
| Stack | MongoDB (Mongoose) · Express · React 18 + Konva · Node 20 · Socket.IO 4 · Redis (ioredis + `@socket.io/redis-adapter`) · Redux Toolkit/Immer · JWT |
| Tests | 151 tests — Jest (shared + API/WebSocket) and Vitest + React Testing Library (UI). Line coverage: shared 98%, server 91% (with Redis), client 94% |
| Benchmarks | 50 users / 1 room: **p50 5.6 ms, p95 12.6 ms** end-to-end sync. 100 users across 2 instances: p95 77 ms. Browser: 60 fps pan/zoom on a 9,500-element board |

![Two users on one board](docs/screenshots/03-board-alice.png)

---

## Contents
1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [Conflict resolution (OT)](#conflict-resolution-ot)
4. [Real-time protocol](#real-time-protocol)
5. [Persistence & MongoDB](#persistence--mongodb)
6. [Scaling](#scaling)
7. [Frontend performance](#frontend-performance)
8. [Offline mode](#offline-mode)
9. [Performance benchmarks](#performance-benchmarks)
10. [Tests](#tests)
11. [API reference](#api-reference)
12. [Assumptions, trade-offs & limits](#assumptions-trade-offs--limits)
13. [Project structure](#project-structure)

---

## Quick start

### Everything in Docker (recommended)
```bash
docker compose up --build
# open http://localhost:8080
```
This starts MongoDB 7 (a single-node replica set, needed for transactions and change streams), Redis 7, **two** API/WebSocket instances, and nginx. nginx serves the React build and load-balances `/api` and `/socket.io` across both instances.

### Local development
```bash
npm install                       # npm workspaces: shared, server, client
docker compose up -d mongo redis  # backing services only
cp .env.example server/.env       # adjust if needed
npm run dev:server                # http://localhost:4000
npm run dev:client                # http://localhost:5173 (proxies /api + /socket.io)
```
**No Docker?** `PERSISTENCE=memory npm run dev:server` runs with in-memory persistence and an in-memory realtime store. Data is lost on restart, so use this only for demos. If you start `redis-server` locally and set `REDIS_URL`, you can run two instances in one process with `node server/scripts/cluster-dev.js 4001 4002`.

### Try it
1. Register two accounts, in two browsers or one normal window plus one private window.
2. Create a board (public, or private with an access code) and open the **Share** link in the other browser.
3. Draw at the same time, drag the same shape from both sides, and press **Undo** in one window: only that user's own changes are undone.
4. Go offline (DevTools → Network → Offline) and keep drawing. The status bar shows the queued changes. Go back online and they sync.

### Tests & benchmark
```bash
npm test                                   # shared + server + client, with coverage
TEST_REDIS_URL=redis://localhost:6379 npm test -w server   # also runs Redis + multi-instance tests
npm run loadtest -- --url http://localhost:4000 --users 50 --duration 20
```

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (React 18)"]
    UI["Toolbar / UserList / StatusBar"]
    CB["CanvasBoard<br/>Konva stage, viewport culling"]
    RS["Redux Toolkit + Immer<br/>canvas slice byId + z-order"]
    SC["SyncClient (OT client)<br/>confirmed + pending ops"]
    PV["Preview store<br/>cursors, live strokes, drags"]
    IDB[("IndexedDB<br/>offline queue")]
    SW["Service Worker<br/>app shell cache"]
    CB --> RS
    SC --> RS
    SC <--> IDB
    PV --> CB
  end

  LB["nginx<br/>static + load balancer"]

  subgraph API["Node.js instances (stateless, N replicas)"]
    EX["Express REST<br/>auth, rooms, export"]
    IO["Socket.IO hub<br/>JWT handshake, rate limit"]
    RSV["RoomService<br/>OT sequencer"]
    PB["Preview batcher<br/>~30 fps volatile fan-out"]
    FL["Flusher<br/>5 s / 100 events"]
    CS["Change-stream watcher"]
    IO --> RSV
    IO --> PB
    RSV --> FL
  end

  subgraph Redis["Redis"]
    RST["room rev, element hash,<br/>op log, dirty set, lock"]
    UND["per-user undo/redo stacks"]
    SES["JWT sessions (TTL 1h)"]
    PUB["pub/sub<br/>Socket.IO adapter"]
  end

  MDB[("MongoDB replica set<br/>sessions sharded by roomId")]

  SC <-->|WebSocket ops/acks| LB
  UI -->|HTTPS /api| LB
  LB --> EX
  LB --> IO
  RSV <--> RST
  RSV <--> UND
  EX <--> SES
  IO <--> PUB
  FL -->|bulkWrite in transaction| MDB
  MDB -->|change stream| CS
  CS --> IO
```

**Lifecycle of a stroke**

```mermaid
sequenceDiagram
  participant A as User A (client)
  participant S as Server instance 1
  participant R as Redis
  participant S2 as Server instance 2
  participant B as User B (client)
  A->>A: pointermove: draw locally (Konva node, no React render)
  A-->>S: preview {stroke points} (volatile, 40 ms chunks)
  S-->>B: previews batch (~33 ms) via adapter, B sees live ink
  A->>A: pointerup: simplify (RDP), apply optimistically to Redux
  A->>S: draw-stroke {opId, baseRev, op}
  S->>R: acquire room lock, read ops since baseRev
  S->>S: transform op against concurrent ops (json0)
  S->>R: MULTI: rev+1, log op, HSET element, SADD dirty
  S->>R: publish op (still holding the lock, keeps rev order)
  R-->>S2: adapter pub/sub
  S2-->>B: op {rev}
  S-->>A: ack {rev, transformed op}
  Note over S,R: Flusher drains dirty ids every 5 s or every 100 events, then runs one bulkWrite transaction in MongoDB
```

---

## Conflict resolution (OT)

**Document model.** A board is one JSON document, `{ elements: { [id]: element } }`. Every change is an **ot-json0** operation, and only three operation shapes are allowed:

| Op | Path | Meaning |
|---|---|---|
| `{ p: ['elements', id], oi: element }` | element | add |
| `{ p: ['elements', id], od: {} }` | element | delete |
| `{ p: ['elements', id, key], od: null, oi: value }` | property | replace one property (`x`, `fill`, `points`, ...) |

Restricting ops this way keeps them tiny and strictly validatable: the server whitelists keys, type-checks values and caps sizes. It also lets the same `applyOp` run against a Redis hash, an Immer draft and a MongoDB sub-document array. Property updates are always replaces (`od` + `oi`). With a bare `oi`, json0 treats the update as an insert, and two concurrent inserts can leave a dangling `od` that deletes the key. The randomized convergence test caught exactly that bug.

**Server (authoritative sequencer).** Each client op carries `baseRev`. Under a per-room lock, the server:
1. loads the ops committed after `baseRev` from the op log (or asks the client to resync if they fell out of the 1,000-op window);
2. transforms the incoming op against them (`json0.transform(op, other, 'left')`);
3. applies it, bumps `rev`, appends it to the log, and broadcasts while still holding the lock, so every client receives ops in `rev` order, even across instances.

**Client (Jupiter/ShareDB style), in `shared/src/syncClient.js`.**
- Local ops apply immediately (optimistic UI) and go into `pending`. One op is in flight at a time.
- When a remote op arrives, each pending op is transformed over it (`'left'`: pending ops will be sequenced later). The remote op is also transformed over the pending ops (`'right'`) before it is shown. **A user's own in-progress edit is never visually reverted, so there is no rubber-banding.**
- Acks and broadcasts both carry `rev` and pass through a reorder buffer. A missing revision triggers a resync after 3 s.

**What the merge rules mean for users**

| Concurrent edits | Result |
|---|---|
| A moves a square, B recolours it | both survive (different properties) |
| A and B drag the same square | the op the server sequences later wins, on every client. A sees one jump; B never sees its own drag undone |
| A edits an element that B deletes | delete wins; A's edit is dropped (A's client gets the transformed, empty op) |
| A clears the canvas while B draws | B's new stroke survives (a clear only deletes the elements A could see) |
| Two users draw overlapping strokes | independent elements, both kept (ids are client-generated and unique) |

**Per-user undo/redo (selective undo).** For every op the server stores an inverse entry in that user's Redis list, `undo:{room}:{user}`. The entry records what the op changed: `remove` (for an add), `restore` (for a delete), and for property changes `props` with the old value plus the expected current value. On undo, each property is reverted **only if it still has the value this user set**. If someone else changed it since, that property is skipped and the client shows a toast ("Undo kept 1 newer edit by collaborators"). Undoing an entry that conflicts completely is reported as a no-op. Redo works the same way. A new action clears the redo stack. Stacks hold 100 entries and expire after 24 h.

**Correctness evidence**
- `shared/test/convergence.test.js` runs N `SyncClient`s against a simulated server with messages delivered in **random order**: 8 seeds × 1,500 random steps by default, plus a 12-client run. `FUZZ_SEEDS=300 npm test -w shared` runs ~450k steps, and all of them pass. Every client's view must equal the server document.
- `server/test/scale.test.js` runs the same idea over real sockets with undo/redo, and across **two server instances sharing Redis**.

---

## Real-time protocol

| Client → server | Payload | Ack |
|---|---|---|
| `join-room` | `{ roomId, code?, knownRev?, epoch? }` | `{ mode: 'ops', ops }` (cheap catch-up) or `{ mode: 'snapshot', elements }`, plus `{ rev, epoch, user }` |
| `draw-stroke` / `op` | `{ roomId, opId, baseRev, op }` | `{ rev, op }` or `{ error: 'invalid-op' \| 'resync' \| 'limit' \| 'rate-limited' }` |
| `undo` / `redo` | `{ roomId, opId }` | `{ rev, op, skipped }` or `{ noop, reason }` |
| `preview` | `{ kind: 'cursor' \| 'stroke' \| 'drag' \| 'end', ... }` | none (volatile) |
| `heartbeat` | `{ t }` | `{ t, serverTime }` |
| `leave-room` | | |

| Server → client | |
|---|---|
| `op` | `{ rev, op, opId, userId, kind }`, a committed op from someone else |
| `previews` | batched cursors, in-progress strokes and drag previews (coalesced, about 30 per second) |
| `presence` | `{ users: [{ userId, name, color }] }` (from `fetchSockets()`, so it spans instances) |
| `resync` | the board was changed outside the app (change stream); clients reload |

**Reliability details**
- **JWT on the handshake**, re-verified on `join-room`. Sessions live in Redis with a 1 h TTL, so `POST /api/auth/logout` revokes the token immediately.
- **Idempotency.** `opId` is checked against the op log, so an op re-sent after a lost ack is acknowledged again rather than applied twice.
- **Heartbeats.** The transport pings every 30 s (`pingInterval`), the app sends its own `heartbeat` (also used for the latency readout), and an ack timeout detects half-open sockets and forces a reconnect.
- **Room epoch.** If Redis loses a room, or an external change replaces it, the epoch changes and clients take a fresh snapshot instead of replaying ops from a different history.
- **Abuse limits.** Per-socket token bucket (60 ops/s), 1 MB HTTP body / 2 MB socket frame limits, strict op validation, auth rate limit, and `helmet`.

---

## Persistence & MongoDB

- **Sessions collection**: one document per room, following the assignment's schema. `roomId` (unique), `owner`, `users[]`, `elements[]` as sub-documents `{ id, type, data, timestamp }`, and `lastUpdated`, plus `rev` and `syncNonce`.
- **Write-behind batching.** Ops commit to Redis immediately. `Flusher` writes each room's *dirty element ids* to MongoDB every **5 s** or as soon as **100** changes accumulate. Repeated changes coalesce: 50 drags of one square become one sub-document write. Each flush is a single ordered `bulkWrite` (`$pull` changed ids → `$push` new versions → `$set rev/syncNonce/lastUpdated`), run inside a **transaction** when MongoDB is a replica set. A failed flush re-marks the ids as dirty and retries. A per-room flush lock prevents two instances from writing the same room at once.
- **Change streams.** Every app write sets a fresh `syncNonce`. A change-stream event *without* one is an external edit (an admin script, a restore, a migration), so the room is reloaded into Redis with a new epoch and clients get `resync`.
- **Sharding.** Shard `sessions` on `{ roomId: 'hashed' }` (see `server/scripts/mongo-setup.js`). Every hot-path query and update filters by `roomId`, so each one targets a single shard. Rooms spread evenly, and there is no cross-shard transaction because a flush touches one room document.
- **Recovery on reconnect.** A client that rejoins with `knownRev` gets only the ops it missed (up to 1,000). Otherwise it gets a snapshot. Unsent local ops are replayed on top.

---

## Scaling

- **Stateless instances.** Room state (rev, element hash, op log, dirty set, locks, undo stacks, sessions) lives in Redis (`RedisStore`). Keys use a `{roomId}` hash tag so a room's keys stay in one Redis Cluster slot.
- **Socket.IO Redis adapter** fans broadcasts out across instances. Clients use websocket transport only, so the load balancer needs no sticky sessions (`docker-compose` uses nginx `least_conn`).
- **Ordering across instances.** The per-room lock (a local FIFO plus Redis `SET NX PX`) serialises sequencing. Broadcasting before releasing the lock keeps the global `rev` order on the wire, and the client's reorder buffer absorbs any remaining skew.
- **Message batching.** Cursors, live strokes and drag previews are coalesced per room and sent as one volatile message per ~33 ms tick. With 50 users moving cursors at 10–20 Hz, each client receives about 30 messages per second instead of about 1,000. Committed ops are never batched, because latency matters more there.
- **Bandwidth.** `perMessageDeflate` applies only to frames over 2 KB (snapshots), not to tiny ops. Strokes are simplified with Ramer–Douglas–Peucker before sending.
- **Single-instance mode.** Without `REDIS_URL`, the same interfaces run in memory (`MemoryStore`), which is handy for development and tests.

---

## Frontend performance

- **Viewport virtualisation**: only elements whose bounding box intersects the viewport (plus 25% overscan) are mounted. Bounds are cached in a `WeakMap` keyed by element object. Immer gives an element a new identity only when it changes, so the cache never goes stale. On a 9,500-element board, 276 shapes are mounted at 100% zoom.
- **Strict render control**: Redux holds `{ byId, order }` and ops are applied to the Immer draft, so untouched elements keep their identity. `<ElementShape>` is memoised, so a remote edit re-renders exactly one shape. The z-order list is maintained with binary insertion instead of being re-sorted.
- **Hot paths bypass React**: the local stroke being drawn updates a Konva node directly. Remote cursors, live strokes and drag previews live in a small external store read with `useSyncExternalStore`, and each shape subscribes only to its own drag preview.
- **Konva tuning**: hit-graph listening is off unless a tool needs it, along with `perfectDrawEnabled=false` and `shadowForStrokeEnabled=false`.
- **Throttling**: cursor previews are throttled to 50 ms, stroke chunks to 40 ms and drag previews to 40 ms. (The brief suggests a 200 ms debounce. For *committed* ops, debouncing would add latency without saving anything, because an op is only sent on pointer-up, which is already one message per gesture. The 200 ms suggestion is met in spirit by never streaming committed state continuously.)
- **Full-board export**: the virtualised stage can't export offscreen shapes, so PNG/SVG export uses a shared renderer (`shared/src/render.js`). The server's `POST /api/rooms/:id/export` (node-canvas) uses the same renderer.

---

## Offline mode
- **Service Worker** (`client/public/sw.js`) caches the app shell, so the app loads without a network connection.
- **IndexedDB** (`idb-keyval`, with a `localStorage` fallback) stores per room the last confirmed document, `rev`/`epoch` and the queue of unsent ops. A board reopens offline exactly as it was left.
- When the browser goes offline, the socket disconnects immediately (the `offline` event). The status bar shows **Offline · N queued**. On reconnect the client rejoins with `knownRev`: it catches up through OT and the queue replays. A queued op whose ack was lost is recognised by `opId`.

---

## Performance benchmarks

`server/scripts/loadtest.js` simulates N users in one room. Each user commits a 30-point stroke every ~2 s and streams cursor previews at 10 Hz. **Sync latency** is measured from the moment the sender emits to the moment *every other* client receives the committed op. Raw results are in `docs/benchmarks/`.

| Scenario | Users | Instances | Commits/s | Sync p50 | Sync p95 | Sync p99 | Delivery |
|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline | 20 | 1 | 9.8 | 4.1 ms | 10.2 ms | 29.8 ms | 100% |
| Target load | 50 | 1 | 25.1 | **5.6 ms** | **12.6 ms** | 19.7 ms | 100% |
| 4× write rate | 50 | 1 | 98.0 | 7.6 ms | 24.7 ms | 37.7 ms | 100% |
| Cross-instance (Redis adapter) | 50 | 2* | 24.9 | 6.4 ms | 16.3 ms | 28.0 ms | 100% |
| Scale-out | 100 | 2* | 49.1 | 31.8 ms | 77.3 ms | 108 ms | 100% |
| Large room (9,500 elements) | 20 | 1 | 10.4 | 3.7 ms | 8.5 ms | 13.9 ms | 100% |

At 100 users, each commit fans out to 99 sockets: about 4,900 deliveries/s plus cursor traffic.

- Large room: the join snapshot is 2.2 MB and joins in 115 ms p50.
- **Browser, 9,500-element board** (Chrome): 1.1 s from navigation to a rendered board. Frame time during continuous wheel zoom and pan is **16.7 ms p50 / 16.8 ms p95 (60 fps)**. 276 shapes are mounted at 100% zoom and 1,995 at 26%. Applying a remote op to Redux takes 2.5 ms.
- **Environment:** one 2-vCPU VM (Xeon 2.3 GHz, 7 GB) running the load generator, Redis and the server(s) together, with no network hop. *The "2 instances" rows ran both instances in one Node process (`scripts/cluster-dev.js`) sharing those 2 CPUs. They exercise the Redis cross-instance path but understate real scale-out, which uses separate machines.
- Every scenario delivered 100% of ops with zero errors and zero disconnects. The brief's target, 50 concurrent users per room with sync under 100 ms, is met with ample headroom.

---

## Tests

| Package | Runner | What's covered | Line coverage |
|---|---|---|---:|
| `shared` | Jest | OT rules, op validation, selective undo, randomized convergence (8 seeds by default, `FUZZ_SEEDS=300` for more), SyncClient edge cases (gaps, stalls, lost acks, rollback), renderers | 98% |
| `server` | Jest + supertest + socket.io-client | Auth (register/login/logout revocation), rooms and private access codes, export (PNG and SVG), join/presence/heartbeat, broadcast + batched persistence, idempotency, concurrent drags, delete conflicts, per-user undo isolation and conflict skipping, offline catch-up, snapshot fallback, element limit, change-stream resync, preview batching, rate limiting, Memory **and Redis** store contract, **2-instance consistency over Redis** | 91% with Redis (75% without) |
| `client` | Vitest + React Testing Library | Redux slices, viewport culling, RDP, throttling, preview store, offline store, exporters, board session (mock socket: optimistic apply, ack, rollback, offline persist/restore, unauthorized), Toolbar, CanvasBoard (pen/rect/text/eraser/select, keyboard shortcuts, remote drag previews), pages and routing | 94% |

Vitest was chosen for the UI because it shares Vite's config and ESM pipeline. It runs the same Jest-style API, and the React Testing Library usage is identical. Coverage thresholds (70%) are enforced in each package. CI (`.github/workflows/ci.yml`) runs all suites against a Redis service.

---

## API reference

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/register` | — | `{ name, email, password(≥8) }` → `{ token, user }` |
| POST | `/api/auth/login` | — | `{ email, password }` → `{ token, user }` |
| POST | `/api/auth/logout` | JWT | revokes the session |
| GET | `/api/auth/me` | JWT | current user |
| GET | `/api/rooms` | JWT | public rooms + rooms you own or belong to |
| POST | `/api/rooms` | JWT | `{ name, isPrivate }` → room (the owner sees `accessCode`) |
| GET | `/api/rooms/:id[?code=]` | JWT | join/fetch the session: membership plus `{ rev, epoch, elements }` (`?meta=1` returns header data only) |
| POST | `/api/rooms/:id/export` | JWT | `{ format: 'png' \| 'svg', scale?, background? }` → file (node-canvas for PNG) |
| GET | `/api/health` | — | instance id, store, persistence, flusher stats |

---

## Assumptions, trade-offs & limits
- **Room size**: at most **10,000 elements per room** (enforced server-side). Strokes hold at most 2,000 points after simplification. With sub-documents in one session document this stays well under MongoDB's 16 MB limit (about 2–3 MB at 10k elements, per the benchmark snapshot). Beyond that, the next step is an `elements` collection keyed by `{ roomId, id }` with the same flusher.
- **Single region.** Multi-region would need region-pinned rooms (the room lock and sequencer are a single writer by design), with Mongo zone sharding on `roomId`.
- **Same-property conflicts** resolve as last-sequenced-wins, which is what Figma and Miro users expect for position and colour. Text is replaced as a whole value. Character-level text merging (json0's text subtype) is a natural extension but wasn't needed for canvas labels.
- **Undo is selective, not a global history rewind**: it reverts only the caller's own changes and never overwrites newer edits by others.
- **Durability window**: ops live in Redis (AOF enabled in compose) up to 5 s before they reach MongoDB. Losing Redis *and* its AOF loses at most that window. Clients then resync through the epoch mechanism.
- **AI shape recognition (bonus)** isn't implemented. Offline mode (the other bonus) is.

---

## Project structure
```
shared/            # used by client AND server (ESM)
  src/ot.js            ops, json0 transform, validation, selective undo
  src/syncClient.js    OT client (pending ops, reorder buffer, resync, stall detection)
  src/elements.js      element schema, limits, bounds
  src/render.js        SVG + Canvas2D renderer (client export & server PNG)
server/
  src/app.js           Express + Socket.IO wiring (dependency-injected)
  src/realtime/        roomService (sequencer), socket handlers, preview batcher
  src/store/           MemoryStore / RedisStore (same contract)
  src/persistence/     flusher (batched transactional writes), change streams
  src/db/              Mongoose models + repositories (Mongo / memory)
  scripts/             loadtest.js, cluster-dev.js, mongo-setup.js
client/
  src/sync/boardSession.js   socket ↔ SyncClient ↔ Redux ↔ IndexedDB
  src/components/            CanvasBoard, ElementShape, Toolbar, UserList, StatusBar
  src/store/                 Redux Toolkit slices
  src/lib/                   culling, RDP, preview store, offline store, exporters
  public/sw.js               service worker
docs/screenshots, docs/benchmarks
```

### Screenshots
| | |
|---|---|
| ![Login](docs/screenshots/01-login.png) | ![Boards](docs/screenshots/02-rooms.png) |
| ![Live cursor + selection](docs/screenshots/04-board-bob-drag.png) | ![Offline queue](docs/screenshots/05-offline.png) |
| ![9,500 elements](docs/screenshots/06-large-board-100.png) | ![Zoomed out](docs/screenshots/07-large-board-zoomed-out.png) |

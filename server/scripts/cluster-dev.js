#!/usr/bin/env node
// Dev/bench helper: run N BoardCollab instances (separate HTTP + Socket.IO
// servers, separate Redis connections and adapters) in ONE process that
// shares an in-memory persistence layer. Use it to exercise cross-instance
// fan-out through Redis without MongoDB. For real horizontal scaling use
// docker-compose (separate processes sharing MongoDB + Redis).
//
//   REDIS_URL=redis://localhost:6379 node scripts/cluster-dev.js 4001 4002

import { Redis } from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createServer } from '../src/app.js';
import { RedisStore } from '../src/store/redisStore.js';
import { createMemoryRepos } from '../src/db/repos.js';

const ports = process.argv.slice(2).map(Number);
if (!ports.length) ports.push(4001, 4002);
const config = loadConfig();
if (!config.redisUrl) throw new Error('REDIS_URL is required');
const logger = createLogger();
const repos = createMemoryRepos();

for (const port of ports) {
  const pub = new Redis(config.redisUrl);
  const sub = pub.duplicate();
  const store = new RedisStore(new Redis(config.redisUrl), { opLogSize: config.opLogSize });
  const { httpServer, flusher } = createServer({
    config: { ...config, instanceId: `dev-${port}` },
    store,
    repos,
    logger,
    adapter: createAdapter(pub, sub),
  });
  flusher.start();
  httpServer.listen(port, () => logger.info('instance up', { port }));
}

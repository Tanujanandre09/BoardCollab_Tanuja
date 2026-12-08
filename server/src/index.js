import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createServer } from './app.js';
import { MemoryStore } from './store/memoryStore.js';
import { RedisStore } from './store/redisStore.js';
import { createMongoRepos, createMemoryRepos } from './db/repos.js';
import { watchExternalChanges } from './persistence/changeStream.js';

const config = loadConfig();
const logger = createLogger();

async function main() {
  // ---- persistence
  let repos;
  if (config.persistence === 'memory') {
    logger.warn('PERSISTENCE=memory: data is lost on restart (dev/demo only)');
    repos = createMemoryRepos();
  } else {
    await mongoose.connect(config.mongoUri, { maxPoolSize: 20, serverSelectionTimeoutMS: 10000 });
    logger.info('mongo connected');
    repos = createMongoRepos({ logger });
  }

  // ---- realtime store + Socket.IO adapter
  let store;
  let adapter = null;
  const redisClients = [];
  if (config.redisUrl) {
    const main = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    const pub = new Redis(config.redisUrl);
    const sub = pub.duplicate();
    redisClients.push(main, pub, sub);
    store = new RedisStore(main, { opLogSize: config.opLogSize, undoDepth: config.undoDepth });
    adapter = createAdapter(pub, sub);
    logger.info('redis store + socket.io redis adapter enabled');
  } else {
    store = new MemoryStore({ opLogSize: config.opLogSize, undoDepth: config.undoDepth });
    logger.warn('REDIS_URL not set: single-instance in-memory store');
  }

  const { httpServer, io, flusher, roomService, realtime } = createServer({ config, store, repos, logger, adapter });
  flusher.start();

  let changeStream = null;
  if (repos.kind === 'mongo' && (await repos.supportsTransactions())) {
    changeStream = watchExternalChanges({ roomService, io, logger });
  }

  httpServer.listen(config.port, () => logger.info('listening', { port: config.port, instance: config.instanceId }));

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info('shutting down', { signal });
    realtime.batcher.stop();
    io.close();
    await flusher.stop().catch((e) => logger.error('final flush failed', { error: e.message }));
    await changeStream?.close().catch(() => {});
    await Promise.all(redisClients.map((c) => c.quit().catch(() => {})));
    if (repos.kind === 'mongo') await mongoose.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  logger.error('fatal', { error: e.message, stack: e.stack });
  process.exit(1);
});

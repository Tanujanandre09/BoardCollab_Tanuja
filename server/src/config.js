import 'dotenv/config';
import os from 'node:os';
import crypto from 'node:crypto';

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const jwtSecret = env.JWT_SECRET || (nodeEnv === 'production' ? '' : 'dev-only-insecure-secret-change-me');
  if (!jwtSecret) throw new Error('JWT_SECRET must be set in production');
  return {
    nodeEnv,
    port: int(env.PORT, 4000),
    instanceId: env.INSTANCE_ID || `${os.hostname()}-${crypto.randomBytes(3).toString('hex')}`,
    clientOrigin: (env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map((s) => s.trim()),

    persistence: env.PERSISTENCE || 'mongo', // 'mongo' | 'memory'
    mongoUri: env.MONGO_URI || 'mongodb://localhost:27017/boardcollab?replicaSet=rs0',
    redisUrl: env.REDIS_URL || '', // empty => single-instance in-memory store

    jwtSecret,
    jwtTtlSec: int(env.JWT_TTL_SEC, 3600), // also the Redis session TTL (1h)

    flushIntervalMs: int(env.FLUSH_INTERVAL_MS, 5000), // batch Mongo writes every 5s...
    flushBatchSize: int(env.FLUSH_BATCH_SIZE, 100), // ...or every 100 events
    opLogSize: int(env.OP_LOG_SIZE, 1000), // ops kept for catch-up / transform
    undoDepth: int(env.UNDO_DEPTH, 100),
    heartbeatMs: int(env.HEARTBEAT_MS, 30000),
    previewFlushMs: int(env.PREVIEW_FLUSH_MS, 33), // fan-out batching for cursors/live strokes
    opsPerSecond: int(env.OPS_PER_SECOND, 60), // per-socket rate limit
    authRateLimit: int(env.AUTH_RATE_LIMIT, nodeEnv === 'test' ? 10_000 : 20), // auth requests / min / IP
  };
}

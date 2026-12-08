import http from 'node:http';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { Server as SocketServer } from 'socket.io';
import { createAuth } from './auth.js';
import { createRouter } from './routes.js';
import { RoomService } from './realtime/roomService.js';
import { attachSocketHandlers } from './realtime/socket.js';
import { Flusher } from './persistence/flusher.js';
import { createLogger } from './logger.js';

/**
 * Wire the whole server from injected dependencies. index.js builds the
 * production dependencies (Mongo, Redis); tests pass in-memory ones.
 */
export function createServer({ config, store, repos, logger = createLogger(), adapter = null }) {
  const flusher = new Flusher({
    store,
    repos,
    logger,
    intervalMs: config.flushIntervalMs,
    batchSize: config.flushBatchSize,
  });
  const roomService = new RoomService({ store, repos, logger, flusher });
  const auth = createAuth({ config, store, repos });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: config.clientOrigin, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', createRouter({ repos, auth, roomService, store, config, flusher }));
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid json' });
    logger.error('request failed', { error: err.message, stack: err.stack });
    return res.status(500).json({ error: 'internal error' });
  });

  const httpServer = http.createServer(app);
  const io = new SocketServer(httpServer, {
    cors: { origin: config.clientOrigin, credentials: true },
    pingInterval: config.heartbeatMs, // transport-level ping/pong (30s)
    pingTimeout: 20000,
    maxHttpBufferSize: 2e6,
    perMessageDeflate: { threshold: 2048 }, // compress snapshots, not tiny ops
    connectionStateRecovery: false, // we do our own rev-based catch-up
  });
  if (adapter) io.adapter(adapter);
  const realtime = attachSocketHandlers(io, { roomService, repos, auth, config, logger });

  return { app, httpServer, io, roomService, flusher, auth, realtime };
}

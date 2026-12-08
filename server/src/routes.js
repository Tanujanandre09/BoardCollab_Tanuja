import express from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { renderSvg, exportFrame, drawToContext } from '@boardcollab/shared';

const registerSchema = z.object({
  name: z.string().trim().min(1).max(60),
  email: z.string().trim().email().max(200),
  password: z.string().min(8).max(200),
});
const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) });
const createRoomSchema = z.object({
  name: z.string().trim().min(1).max(80),
  isPrivate: z.boolean().optional().default(false),
});
const exportSchema = z.object({
  format: z.enum(['png', 'svg']).default('png'),
  scale: z.number().min(0.1).max(4).optional().default(1),
  background: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .optional()
    .default('#ffffff'),
});
const ROOM_ID = /^[A-Za-z0-9_-]{4,64}$/;

const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function badRequest(res, parsed) {
  return res.status(400).json({ error: 'validation', details: parsed.error.issues.map((i) => i.message) });
}

/** Public part of a room; the access code is only shown to its owner. */
function publicRoom(room, userId) {
  const { accessCode, ...rest } = room;
  return { ...rest, accessCode: room.owner === userId ? accessCode : undefined, memberCount: room.users.length };
}

export function canAccess(room, userId, code) {
  if (!room.isPrivate) return true;
  if (room.owner === userId) return true;
  if (room.users.some((u) => u.userId === userId)) return true;
  return Boolean(code) && typeof code === 'string' && code === room.accessCode;
}

let canvasModule;
async function loadCanvas() {
  if (canvasModule === undefined) {
    try {
      canvasModule = await import('canvas');
    } catch {
      canvasModule = null;
    }
  }
  return canvasModule;
}

export function createRouter({ repos, auth, roomService, store, config, flusher }) {
  const router = express.Router();
  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: config.authRateLimit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });

  router.get('/health', asyncH(async (_req, res) => {
    res.json({
      ok: true,
      instance: config.instanceId,
      store: store.kind,
      storeOk: await store.ping().catch(() => false),
      persistence: repos.kind,
      flusher: flusher?.stats,
    });
  }));

  // ------------------------------------------------------------------ auth
  router.post('/auth/register', authLimiter, asyncH(async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed);
    const { name, email, password } = parsed.data;
    try {
      const user = await repos.users.create({ name, email, passwordHash: await bcrypt.hash(password, 10) });
      const token = await auth.issueToken(user);
      return res.status(201).json({ token, user: { id: user.id, name: user.name, email: user.email } });
    } catch (e) {
      if (e.code === 11000) return res.status(409).json({ error: 'email already registered' });
      throw e;
    }
  }));

  router.post('/auth/login', authLimiter, asyncH(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed);
    const user = await repos.users.findByEmail(parsed.data.email);
    if (!user || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
      return res.status(401).json({ error: 'invalid email or password' });
    }
    const token = await auth.issueToken(user);
    return res.json({ token, user: { id: user.id, name: user.name, email: user.email } });
  }));

  router.post('/auth/logout', auth.requireAuth, asyncH(async (req, res) => {
    await store.deleteSession(req.user.jti);
    res.status(204).end();
  }));

  router.get('/auth/me', auth.requireAuth, (req, res) => {
    res.json({ user: { id: req.user.id, name: req.user.name, email: req.user.email } });
  });

  // ------------------------------------------------------------------ rooms
  router.get('/rooms', auth.requireAuth, asyncH(async (req, res) => {
    const rooms = await repos.sessions.listVisible(req.user.id);
    res.json({ rooms: rooms.map((r) => publicRoom(r, req.user.id)) });
  }));

  router.post('/rooms', auth.requireAuth, asyncH(async (req, res) => {
    const parsed = createRoomSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed);
    const roomId = crypto.randomBytes(6).toString('base64url');
    const room = await repos.sessions.create({
      roomId,
      name: parsed.data.name,
      owner: req.user.id,
      isPrivate: parsed.data.isPrivate,
      accessCode: parsed.data.isPrivate ? crypto.randomBytes(4).toString('hex') : null,
    });
    res.status(201).json({ room: publicRoom(room, req.user.id) });
  }));

  // Join / fetch a session: access check, membership, current canvas state.
  router.get('/rooms/:id', auth.requireAuth, asyncH(async (req, res) => {
    if (!ROOM_ID.test(req.params.id)) return res.status(400).json({ error: 'invalid room id' });
    const room = await repos.sessions.findByRoomId(req.params.id);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (!canAccess(room, req.user.id, req.query.code)) return res.status(403).json({ error: 'access code required' });
    await repos.sessions.addUser(room.roomId, req.user.id);
    // ?meta=1 -> header info only (the canvas itself is streamed over the socket)
    if (req.query.meta === '1') return res.json({ room: publicRoom(room, req.user.id) });
    const snap = await roomService.snapshot(room.roomId);
    res.json({ room: publicRoom(room, req.user.id), rev: snap.rev, epoch: snap.epoch, elements: snap.elements });
  }));

  // Server-side export (node-canvas for PNG, shared serializer for SVG).
  router.post('/rooms/:id/export', auth.requireAuth, asyncH(async (req, res) => {
    if (!ROOM_ID.test(req.params.id)) return res.status(400).json({ error: 'invalid room id' });
    const parsed = exportSchema.safeParse(req.body || {});
    if (!parsed.success) return badRequest(res, parsed);
    const room = await repos.sessions.findByRoomId(req.params.id);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (!canAccess(room, req.user.id, req.query.code)) return res.status(403).json({ error: 'forbidden' });

    const { elements } = await roomService.snapshot(room.roomId);
    const list = Object.values(elements);
    const { format, background } = parsed.data;
    const filename = `${room.name.replace(/[^\w -]+/g, '').trim() || 'board'}.${format}`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    if (format === 'svg') {
      res.type('image/svg+xml').send(renderSvg(list, { background }));
      return;
    }
    const canvas = await loadCanvas();
    if (!canvas) return res.status(501).json({ error: 'PNG export unavailable (node-canvas not installed)' });
    const frame = exportFrame(list);
    // Cap output at ~32 MP so a huge board can't exhaust memory.
    const maxSide = 8000;
    const scale = Math.min(parsed.data.scale, maxSide / frame.width, maxSide / frame.height);
    const c = canvas.createCanvas(Math.ceil(frame.width * scale), Math.ceil(frame.height * scale));
    drawToContext(c.getContext('2d'), list, { frame, scale, background });
    res.type('image/png').send(c.toBuffer('image/png'));
  }));

  return router;
}

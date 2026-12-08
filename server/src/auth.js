// JWT auth backed by a server-side session record (Redis/memory, TTL = token
// lifetime). The session record makes tokens revocable (logout) even though
// JWTs are stateless, and it is checked both for REST calls and for the
// Socket.IO handshake / join-room.

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export function createAuth({ config, store, repos }) {
  async function issueToken(user) {
    const jti = crypto.randomBytes(12).toString('hex');
    const token = jwt.sign({ sub: user.id, name: user.name, jti }, config.jwtSecret, {
      expiresIn: config.jwtTtlSec,
      algorithm: 'HS256',
    });
    await store.setSession(jti, { userId: user.id }, config.jwtTtlSec);
    return token;
  }

  /** Verify signature, expiry and that the session was not revoked. */
  async function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return null;
    }
    const session = await store.getSession(payload.jti);
    if (!session || session.userId !== payload.sub) return null;
    const user = await repos.users.findById(payload.sub);
    if (!user) return null;
    return { id: user.id, name: user.name, email: user.email, jti: payload.jti };
  }

  function requireAuth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    verifyToken(token)
      .then((user) => {
        if (!user) return res.status(401).json({ error: 'unauthorized' });
        req.user = user;
        return next();
      })
      .catch(next);
  }

  return { issueToken, verifyToken, requireAuth };
}

/** Deterministic, readable presence colour per user. */
export function colorFor(userId) {
  const palette = ['#e03131', '#1971c2', '#2f9e44', '#f08c00', '#9c36b5', '#0c8599', '#e8590c', '#5c940d', '#c2255c', '#3b5bdb'];
  let h = 0;
  for (const ch of String(userId)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

import { Router, type Response } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { authenticate, loadAuthUser, signAccessToken } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { randomToken, sha256 } from '../utils/crypto.js';
import { HttpError, parse } from '../utils/http.js';

const router = Router();
const REFRESH_COOKIE = 'ems_rt';

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many login attempts, try again later' },
});

function setRefreshCookie(res: Response, token: string) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/api/auth',
    maxAge: config.REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000,
  });
}

async function issueRefreshToken(userId: string) {
  const token = randomToken();
  await query(
    `INSERT INTO refresh_tokens(user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [userId, sha256(token), config.REFRESH_TOKEN_TTL_DAYS],
  );
  return token;
}

function publicUser(u: NonNullable<Awaited<ReturnType<typeof loadAuthUser>>>) {
  return { id: u.id, email: u.email, name: u.name, roles: u.roles, permissions: [...u.permissions].sort() };
}

router.post('/login', loginLimiter, async (req, res) => {
  const body = parse(z.object({ email: z.email(), password: z.string().min(1) }), req.body);
  const { rows } = await query<{ id: string; email: string; password_hash: string; is_active: boolean }>(
    'SELECT id, email, password_hash, is_active FROM users WHERE email = $1',
    [body.email.toLowerCase()],
  );
  const row = rows[0];
  // Constant-ish time: always run a bcrypt compare
  const ok = await bcrypt.compare(body.password, row?.password_hash ?? '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
  if (!row || !ok || !row.is_active) {
    await audit(req, 'auth.login_failed', 'user', row?.id, { email: body.email });
    throw new HttpError(401, 'Invalid email or password');
  }

  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [row.id]);
  const user = (await loadAuthUser(row.id))!;
  req.user = user;
  setRefreshCookie(res, await issueRefreshToken(user.id));
  await audit(req, 'auth.login', 'user', user.id);
  res.json({ accessToken: signAccessToken(user), user: publicUser(user) });
});

/** Rotates the refresh token. Re-use of a revoked token revokes the whole family (theft detection). */
router.post('/refresh', async (req, res) => {
  const token: string | undefined = req.cookies?.[REFRESH_COOKIE];
  if (!token) throw new HttpError(401, 'No refresh token');

  const result = await withTransaction(async (c) => {
    const { rows } = await c.query<{ id: string; user_id: string; revoked_at: Date | null; expired: boolean }>(
      `SELECT id, user_id, revoked_at, expires_at < now() AS expired
         FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
      [sha256(token)],
    );
    const rt = rows[0];
    if (!rt) return null;
    if (rt.revoked_at) {
      await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [rt.user_id]);
      return null;
    }
    if (rt.expired) return null;
    await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [rt.id]);
    return rt.user_id;
  });

  if (!result) {
    res.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
    throw new HttpError(401, 'Session expired, please sign in again');
  }
  const user = await loadAuthUser(result);
  if (!user) throw new HttpError(401, 'Account disabled');
  setRefreshCookie(res, await issueRefreshToken(user.id));
  res.json({ accessToken: signAccessToken(user), user: publicUser(user) });
});

router.post('/logout', async (req, res) => {
  const token: string | undefined = req.cookies?.[REFRESH_COOKIE];
  if (token) await query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1', [sha256(token)]);
  res.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
  res.status(204).end();
});

router.get('/me', authenticate, (req, res) => {
  res.json(publicUser(req.user!));
});

router.post('/change-password', authenticate, async (req, res) => {
  const body = parse(
    z.object({ currentPassword: z.string(), newPassword: z.string().min(8).max(128) }),
    req.body,
  );
  const { rows } = await query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [req.user!.id]);
  if (!(await bcrypt.compare(body.currentPassword, rows[0].password_hash))) {
    throw new HttpError(400, 'Current password is incorrect');
  }
  await query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
    await bcrypt.hash(body.newPassword, 12),
    req.user!.id,
  ]);
  await query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.user!.id]);
  await audit(req, 'auth.password_changed', 'user', req.user!.id);
  res.status(204).end();
});

export default router;

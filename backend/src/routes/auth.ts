import { Router, type Response } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { prisma } from '../db/prisma.js';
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
  await prisma.refreshToken.create({
    data: {
      user_id: userId,
      token_hash: sha256(token),
      expires_at: new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000),
    },
  });
  return token;
}

function publicUser(u: NonNullable<Awaited<ReturnType<typeof loadAuthUser>>>) {
  return { id: u.id, email: u.email, name: u.name, roles: u.roles, permissions: [...u.permissions].sort() };
}

router.post('/login', loginLimiter, async (req, res) => {
  const body = parse(z.object({ email: z.email(), password: z.string().min(1) }), req.body);
  const row = await prisma.user.findUnique({
    where: { email: body.email.toLowerCase() },
    select: { id: true, email: true, password_hash: true, is_active: true },
  });
  // Constant-ish time: always run a bcrypt compare
  const ok = await bcrypt.compare(body.password, row?.password_hash ?? '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
  if (!row || !ok || !row.is_active) {
    await audit(req, 'auth.login_failed', 'user', row?.id, { email: body.email });
    throw new HttpError(401, 'Invalid email or password');
  }

  await prisma.user.update({ where: { id: row.id }, data: { last_login_at: new Date() } });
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

  const result = await prisma.$transaction(async (tx) => {
    const rt = await tx.refreshToken.findUnique({
      where: { token_hash: sha256(token) },
      select: { id: true, user_id: true, revoked_at: true, expires_at: true },
    });
    if (!rt) return null;
    const revokeFamily = () =>
      tx.refreshToken.updateMany({ where: { user_id: rt.user_id, revoked_at: null }, data: { revoked_at: new Date() } });
    if (rt.revoked_at) {
      await revokeFamily();
      return null;
    }
    if (rt.expires_at < new Date()) return null;
    // Claim the token atomically. If a concurrent request rotated it first, this is a reuse.
    const { count } = await tx.refreshToken.updateMany({
      where: { id: rt.id, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    if (count === 0) {
      await revokeFamily();
      return null;
    }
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
  if (token) {
    await prisma.refreshToken.updateMany({ where: { token_hash: sha256(token) }, data: { revoked_at: new Date() } });
  }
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
  const userId = req.user!.id;
  const { password_hash } = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { password_hash: true } });
  if (!(await bcrypt.compare(body.currentPassword, password_hash))) {
    throw new HttpError(400, 'Current password is incorrect');
  }
  const newHash = await bcrypt.hash(body.newPassword, 12);
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { password_hash: newHash, updated_at: new Date() } }),
    prisma.refreshToken.updateMany({ where: { user_id: userId, revoked_at: null }, data: { revoked_at: new Date() } }),
  ]);
  await audit(req, 'auth.password_changed', 'user', req.user!.id);
  res.status(204).end();
});

export default router;

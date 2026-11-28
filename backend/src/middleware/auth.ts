import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { prisma } from '../db/prisma.js';
import { HttpError } from '../utils/http.js';
import type { Permission } from '../rbac/permissions.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  roles: string[];
  permissions: Set<string>;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

interface AccessTokenPayload {
  sub: string;
  email: string;
}

export function signAccessToken(user: { id: string; email: string }) {
  return jwt.sign({ sub: user.id, email: user.email } satisfies AccessTokenPayload, config.JWT_ACCESS_SECRET, {
    expiresIn: config.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'],
    issuer: 'ems',
  });
}

/**
 * Loads roles/permissions fresh from the DB on every request so role changes
 * and deactivations take effect immediately rather than when the token expires.
 */
export async function loadAuthUser(userId: string): Promise<AuthUser | null> {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      is_active: true,
      user_roles: {
        select: { role: { select: { name: true, role_permissions: { select: { permission_key: true } } } } },
        orderBy: { role: { name: 'asc' } },
      },
    },
  });
  if (!u || !u.is_active) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    roles: u.user_roles.map((ur) => ur.role.name),
    permissions: new Set(u.user_roles.flatMap((ur) => ur.role.role_permissions.map((rp) => rp.permission_key))),
  };
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return next(new HttpError(401, 'Authentication required'));
  try {
    const payload = jwt.verify(header.slice(7), config.JWT_ACCESS_SECRET, { issuer: 'ems' }) as unknown as AccessTokenPayload;
    const user = await loadAuthUser(payload.sub);
    if (!user) return next(new HttpError(401, 'Account disabled or not found'));
    req.user = user;
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired token'));
  }
}

/** Require ALL of the given permissions. */
export function requirePermission(...perms: Permission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'Authentication required'));
    const missing = perms.filter((p) => !req.user!.permissions.has(p));
    if (missing.length) return next(new HttpError(403, 'Insufficient permissions', { missing }));
    next();
  };
}

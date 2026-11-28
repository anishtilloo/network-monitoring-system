import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma, type Prisma, type Tx } from '../db/prisma.js';
import { requirePermission } from '../middleware/auth.js';
import { P } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { badRequest, conflict, notFound, parse, uuidParam } from '../utils/http.js';

const router = Router();

const userSelect = {
  id: true,
  email: true,
  name: true,
  is_active: true,
  last_login_at: true,
  created_at: true,
  user_roles: { select: { role: { select: { id: true, name: true } } }, orderBy: { role: { name: 'asc' } } },
} satisfies Prisma.UserSelect;

function toUserDto({ user_roles, ...u }: Prisma.UserGetPayload<{ select: typeof userSelect }>) {
  return { ...u, roles: user_roles.map((ur) => ur.role) };
}

async function getUserDto(id: string) {
  return toUserDto(await prisma.user.findUniqueOrThrow({ where: { id }, select: userSelect }));
}

router.get('/', requirePermission(P.USERS_READ), async (_req, res) => {
  const users = await prisma.user.findMany({ select: userSelect, orderBy: { created_at: 'asc' } });
  res.json(users.map(toUserDto));
});

const createSchema = z.object({
  email: z.email(),
  name: z.string().min(1).max(120),
  password: z.string().min(8).max(128),
  roleIds: z.array(z.number().int()).min(1),
  isActive: z.boolean().default(true),
});

/** Prevent removing the last active administrator. */
async function assertAdminRemains(excludingUserId: string, db: Tx = prisma) {
  const n = await db.user.count({
    where: {
      id: { not: excludingUserId },
      is_active: true,
      user_roles: { some: { role: { name: 'Administrator' } } },
    },
  });
  if (n === 0) throw badRequest('At least one active Administrator must remain');
}

const revokeSessions = (db: Tx, userId: string) =>
  db.refreshToken.updateMany({ where: { user_id: userId, revoked_at: null }, data: { revoked_at: new Date() } });

router.post('/', requirePermission(P.USERS_WRITE), async (req, res) => {
  const body = parse(createSchema, req.body);
  const email = body.email.toLowerCase();
  const hash = await bcrypt.hash(body.password, 12);
  const id = await prisma.$transaction(async (tx) => {
    if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
      throw conflict('A user with that email already exists');
    }
    const user = await tx.user.create({
      data: {
        email,
        name: body.name,
        password_hash: hash,
        is_active: body.isActive,
        user_roles: { createMany: { data: body.roleIds.map((role_id) => ({ role_id })), skipDuplicates: true } },
      },
      select: { id: true },
    });
    return user.id;
  });
  await audit(req, 'user.create', 'user', id, { email: body.email, roleIds: body.roleIds });
  res.status(201).json(await getUserDto(id));
});

const updateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  password: z.string().min(8).max(128).optional(),
  roleIds: z.array(z.number().int()).min(1).optional(),
  isActive: z.boolean().optional(),
});

router.patch('/:id', requirePermission(P.USERS_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateSchema, req.body);

  if (id === req.user!.id && body.isActive === false) throw badRequest('You cannot deactivate your own account');
  const passwordHash = body.password ? await bcrypt.hash(body.password, 12) : undefined;

  await prisma.$transaction(async (tx) => {
    if (!(await tx.user.findUnique({ where: { id }, select: { id: true } }))) throw notFound('User');

    if (body.isActive === false || body.roleIds) {
      const willBeAdmin = body.roleIds
        ? (await tx.role.count({ where: { name: 'Administrator', id: { in: body.roleIds } } })) > 0
        : true;
      if (body.isActive === false || !willBeAdmin) await assertAdminRemains(id, tx);
    }

    await tx.user.update({
      where: { id },
      data: { name: body.name, is_active: body.isActive, password_hash: passwordHash, updated_at: new Date() },
    });
    if (body.isActive === false || passwordHash) await revokeSessions(tx, id);
    if (body.roleIds) {
      await tx.userRole.deleteMany({ where: { user_id: id } });
      await tx.userRole.createMany({
        data: body.roleIds.map((role_id) => ({ user_id: id, role_id })),
        skipDuplicates: true,
      });
    }
  });

  await audit(req, 'user.update', 'user', id, { ...body, password: body.password ? '***' : undefined });
  res.json(await getUserDto(id));
});

router.delete('/:id', requirePermission(P.USERS_WRITE), async (req, res) => {
  const { id } = parse(uuidParam, req.params);
  if (id === req.user!.id) throw badRequest('You cannot delete your own account');
  await assertAdminRemains(id);
  const { count } = await prisma.user.deleteMany({ where: { id } });
  if (!count) throw notFound('User');
  await audit(req, 'user.delete', 'user', id);
  res.status(204).end();
});

export default router;

import { Router } from 'express';
import { z } from 'zod';
import { isUniqueViolation, prisma, type Prisma } from '../db/prisma.js';
import { requirePermission } from '../middleware/auth.js';
import { P, PERMISSION_CATALOG } from '../rbac/permissions.js';
import { audit } from '../services/audit.js';
import { badRequest, conflict, intParam, notFound, parse } from '../utils/http.js';

const router = Router();

const roleSelect = {
  id: true,
  name: true,
  description: true,
  is_system: true,
  created_at: true,
  role_permissions: { select: { permission_key: true }, orderBy: { permission_key: 'asc' } },
  _count: { select: { user_roles: true } },
} satisfies Prisma.RoleSelect;

function toRoleDto({ role_permissions, _count, ...r }: Prisma.RoleGetPayload<{ select: typeof roleSelect }>) {
  return { ...r, permissions: role_permissions.map((rp) => rp.permission_key), user_count: _count.user_roles };
}

async function getRoleDto(id: number) {
  return toRoleDto(await prisma.role.findUniqueOrThrow({ where: { id }, select: roleSelect }));
}

router.get('/permissions', requirePermission(P.ROLES_READ), (_req, res) => {
  res.json(PERMISSION_CATALOG);
});

router.get('/', requirePermission(P.ROLES_READ), async (_req, res) => {
  const roles = await prisma.role.findMany({ select: roleSelect, orderBy: [{ is_system: 'desc' }, { name: 'asc' }] });
  res.json(roles.map(toRoleDto));
});

const validKeys = new Set<string>(PERMISSION_CATALOG.map((p) => p.key));
const permissionsSchema = z.array(z.string()).refine((arr) => arr.every((k) => validKeys.has(k)), 'Unknown permission');

const permissionRows = (role_id: number, keys: string[]) => keys.map((permission_key) => ({ role_id, permission_key }));

router.post('/', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const body = parse(
    z.object({ name: z.string().min(2).max(60), description: z.string().max(300).default(''), permissions: permissionsSchema }),
    req.body,
  );
  const id = await prisma.$transaction(async (tx) => {
    if (await tx.role.findFirst({ where: { name: { equals: body.name, mode: 'insensitive' } }, select: { id: true } })) {
      throw conflict('A role with that name already exists');
    }
    const role = await tx.role.create({ data: { name: body.name, description: body.description }, select: { id: true } });
    await tx.rolePermission.createMany({ data: permissionRows(role.id, body.permissions), skipDuplicates: true });
    return role.id;
  });
  await audit(req, 'role.create', 'role', id, body);
  res.status(201).json(await getRoleDto(id));
});

router.patch('/:id', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const body = parse(
    z.object({
      name: z.string().min(2).max(60).optional(),
      description: z.string().max(300).optional(),
      permissions: permissionsSchema.optional(),
    }),
    req.body,
  );
  try {
    await prisma.$transaction(async (tx) => {
      const role = await tx.role.findUnique({ where: { id }, select: { name: true, is_system: true } });
      if (!role) throw notFound('Role');
      if (role.is_system && body.name && body.name !== role.name) throw badRequest('System roles cannot be renamed');
      if (role.name === 'Administrator' && body.permissions) {
        throw badRequest('The Administrator role always has every permission');
      }
      if (body.name || body.description !== undefined) {
        await tx.role.update({ where: { id }, data: { name: body.name || undefined, description: body.description } });
      }
      if (body.permissions) {
        await tx.rolePermission.deleteMany({ where: { role_id: id } });
        await tx.rolePermission.createMany({ data: permissionRows(id, body.permissions), skipDuplicates: true });
      }
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('A role with that name already exists');
    throw e;
  }
  await audit(req, 'role.update', 'role', id, body);
  res.json(await getRoleDto(id));
});

router.delete('/:id', requirePermission(P.ROLES_WRITE), async (req, res) => {
  const { id } = parse(intParam, req.params);
  const role = await prisma.role.findUnique({
    where: { id },
    select: { is_system: true, _count: { select: { user_roles: true } } },
  });
  if (!role) throw notFound('Role');
  if (role.is_system) throw badRequest('System roles cannot be deleted');
  if (role._count.user_roles > 0) throw badRequest('Reassign the users of this role before deleting it');
  await prisma.role.delete({ where: { id } });
  await audit(req, 'role.delete', 'role', id);
  res.status(204).end();
});

export default router;

/**
 * Role-Based Access Control guard for Fastify.
 *
 * Usage (in a route file):
 *
 *   import { requirePermission } from '../modules/auth/rbac.guard.js';
 *
 *   fastify.get('/admin/users', {
 *     preHandler: requirePermission('admin:read'),
 *     handler: listUsersHandler,
 *   });
 *
 * The `request.user` object is populated by auth.middleware before this guard
 * runs — ensure the auth middleware is registered globally or on the route.
 */

import type { FastifyRequest, FastifyReply, preHandlerHookHandler } from 'fastify';
import { createLogger } from '../../shared/logger.js';
import { AuthError } from '../../shared/errors.js';
import type { UserRole } from '../../shared/types/auth.types.js';

const log = createLogger('rbac.guard');

// ─────────────────────────────────────────────
// Permissions map
// ─────────────────────────────────────────────

/**
 * '*' is a wildcard that grants all permissions.
 */
const ROLE_PERMISSIONS: Record<UserRole, string[]> = {
  admin: ['*'],
  editor: [
    'content:read',
    'content:write',
    'content:approve',
    'analytics:read',
  ],
  viewer: [
    'content:read',
    'analytics:read',
  ],
};

// ─────────────────────────────────────────────
// Permission checker
// ─────────────────────────────────────────────

function hasPermission(role: UserRole, required: string): boolean {
  const granted = ROLE_PERMISSIONS[role];
  if (!granted) return false;

  // Wildcard check
  if (granted.includes('*')) return true;

  // Exact match
  if (granted.includes(required)) return true;

  // Namespace wildcard: 'content:*' grants 'content:read', 'content:write', etc.
  const [namespace] = required.split(':');
  if (namespace && granted.includes(`${namespace}:*`)) return true;

  return false;
}

// ─────────────────────────────────────────────
// Guard factory
// ─────────────────────────────────────────────

/**
 * Returns a Fastify preHandler hook that enforces the given permission.
 *
 * @param permission - e.g. 'content:write', 'analytics:read'
 */
export function requirePermission(permission: string): preHandlerHookHandler {
  return async function rbacPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const user = (request as FastifyRequest & { user?: { id: string; role: UserRole } }).user;

    if (!user) {
      // Auth middleware should have already rejected unauthenticated requests;
      // this is a defence-in-depth check.
      const err = new AuthError('Authentication required', 'TOKEN_MISSING', 401);
      reply.code(err.statusCode).send(err.serialize());
      return;
    }

    if (!hasPermission(user.role, permission)) {
      log.warn(
        { userId: user.id, role: user.role, requiredPermission: permission },
        'Access denied: insufficient permissions',
      );
      const err = new AuthError(
        `Missing required permission: ${permission}`,
        'FORBIDDEN',
        403,
      );
      reply.code(err.statusCode).send(err.serialize());
      return;
    }

    log.debug(
      { userId: user.id, role: user.role, permission },
      'Permission check passed',
    );
  };
}

/**
 * Returns a preHandler that allows only the specified roles.
 * Use when you need role-level rather than permission-level control.
 */
export function requireRole(...roles: UserRole[]): preHandlerHookHandler {
  return async function rolePreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const user = (request as FastifyRequest & { user?: { id: string; role: UserRole } }).user;

    if (!user) {
      const err = new AuthError('Authentication required', 'TOKEN_MISSING', 401);
      reply.code(err.statusCode).send(err.serialize());
      return;
    }

    if (!roles.includes(user.role)) {
      log.warn(
        { userId: user.id, role: user.role, requiredRoles: roles },
        'Access denied: role not permitted',
      );
      const err = new AuthError('Insufficient role', 'FORBIDDEN', 403);
      reply.code(err.statusCode).send(err.serialize());
      return;
    }
  };
}

// ─────────────────────────────────────────────
// Exports for introspection / testing
// ─────────────────────────────────────────────

export { ROLE_PERMISSIONS, hasPermission };

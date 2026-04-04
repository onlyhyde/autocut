/**
 * Authentication middleware — Fastify plugin.
 *
 * Registers a global onRequest hook that:
 *   1. Skips public routes (health check, login, etc.)
 *   2. Extracts the Bearer token from the Authorization header
 *   3. Verifies the token with the RS256 JWT strategy
 *   4. Decorates `request.user` with { id, email, role }
 *
 * Register once at the application root:
 *
 *   await fastify.register(authMiddleware);
 */

import type {
  FastifyInstance,
  FastifyRequest,
  FastifyReply,
  FastifyPluginAsync,
} from 'fastify';
import fp from 'fastify-plugin';
import { createLogger } from '../../shared/logger.js';
import { AuthError } from '../../shared/errors.js';
import { verifyToken } from '../../modules/auth/jwt.strategy.js';
import type { AuthUser, UserRole } from '../../shared/types/auth.types.js';

const log = createLogger('auth.middleware');

// ─────────────────────────────────────────────
// Public routes (no token required)
// ─────────────────────────────────────────────

/** Exact-path list of routes that bypass authentication. */
const PUBLIC_PATHS = new Set<string>([
  '/health',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
]);

/** Prefix-based public routes (e.g., /docs/ for Swagger UI). */
const PUBLIC_PREFIXES: string[] = ['/docs'];

function isPublicRoute(path: string): boolean {
  if (PUBLIC_PATHS.has(path)) return true;
  return PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

// ─────────────────────────────────────────────
// Type augmentation
// ─────────────────────────────────────────────

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser;
  }
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const authMiddleware: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // Decorate request with a default user (overwritten after successful auth).
  // Fastify v5 requires a getter/setter pattern for non-primitive decorators.
  fastify.decorateRequest('user', {
    getter() {
      return null as unknown as AuthUser;
    },
  });

  fastify.addHook(
    'onRequest',
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const path = request.routeOptions?.url ?? request.url;

      if (isPublicRoute(path)) {
        log.debug({ path }, 'Skipping auth for public route');
        return;
      }

      const authHeader = request.headers['authorization'];
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        const err = new AuthError('Authorization header missing or malformed', 'TOKEN_MISSING', 401);
        reply.code(err.statusCode).send(err.serialize());
        return;
      }

      const token = authHeader.slice(7); // strip "Bearer "

      try {
        const payload = await verifyToken(token);

        if (payload.type === 'refresh') {
          // Refresh tokens must not be used as access tokens
          throw new AuthError('Refresh token cannot be used for API access', 'TOKEN_INVALID', 401);
        }

        request.user = {
          id: payload.sub,
          email: payload.email,
          role: payload.role as UserRole,
        };

        log.debug({ userId: payload.sub, path }, 'Request authenticated');
      } catch (err) {
        if (err instanceof AuthError) {
          reply.code(err.statusCode).send(err.serialize());
          return;
        }
        // Unexpected errors: do not leak internals
        log.error({ err, path }, 'Unexpected error during token verification');
        const internalErr = new AuthError('Authentication failed', 'UNAUTHORIZED', 401);
        reply.code(internalErr.statusCode).send(internalErr.serialize());
      }
    },
  );
};

// fp() wraps the plugin so it is not encapsulated — decorators and hooks are
// registered on the root instance and visible to all child scopes.
export default fp(authMiddleware, {
  name: 'auth-middleware',
  fastify: '5.x',
});

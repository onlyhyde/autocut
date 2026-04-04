/**
 * Authentication routes — Fastify plugin.
 *
 * POST /api/v1/auth/login   — credential exchange → token pair
 * POST /api/v1/auth/refresh — rotate token pair
 * POST /api/v1/auth/logout  — invalidate session (requires Bearer token)
 *
 * All request bodies are validated with Zod before reaching the service.
 * Public routes (login + refresh) are listed in auth.middleware PUBLIC_PATHS.
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { createLogger } from '../../shared/logger.js';
import { ValidationError } from '../../shared/errors.js';
import { loginSchema, refreshTokenSchema } from '../validators/auth.validators.js';
import type { LoginBody, RefreshTokenBody } from '../validators/auth.validators.js';

const log = createLogger('auth.routes');

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function parseIp(request: FastifyRequest): string | undefined {
  const forwarded = request.headers['x-forwarded-for'];
  if (Array.isArray(forwarded)) return forwarded[0];
  return forwarded?.split(',')[0]?.trim() ?? request.ip;
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const authRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // ── POST /api/v1/auth/login ───────────────────

  fastify.post(
    '/api/v1/auth/login',
    async (request: FastifyRequest, reply: FastifyReply) => {
      let body: LoginBody;

      try {
        body = loginSchema.parse(request.body);
      } catch (err) {
        if (err instanceof ZodError) {
          throw new ValidationError('Invalid login request', err.issues.map((i) => ({
            field: i.path.join('.') || '_root',
            message: i.message,
          })));
        }
        throw err;
      }

      const { createAuthService } = await import('../../modules/auth/auth.service.js');
      const { db } = await import('../../../drizzle/index.js');
      const { Redis } = await import('ioredis');
      const redis = new Redis(process.env['REDIS_URL']!);

      const authService = createAuthService(db, redis);
      const tokens = await authService.login(body.email, body.password, {
        ip: parseIp(request),
        userAgent: request.headers['user-agent'],
      });

      redis.disconnect();

      log.info({ email: body.email }, 'Login successful');

      return reply.code(200).send({
        success: true,
        data: tokens,
      });
    },
  );

  // ── POST /api/v1/auth/refresh ─────────────────

  fastify.post(
    '/api/v1/auth/refresh',
    async (request: FastifyRequest, reply: FastifyReply) => {
      let body: RefreshTokenBody;

      try {
        body = refreshTokenSchema.parse(request.body);
      } catch (err) {
        if (err instanceof ZodError) {
          throw new ValidationError('Invalid refresh request', err.issues.map((i) => ({
            field: i.path.join('.') || '_root',
            message: i.message,
          })));
        }
        throw err;
      }

      const { createAuthService } = await import('../../modules/auth/auth.service.js');
      const { db } = await import('../../../drizzle/index.js');
      const { Redis } = await import('ioredis');
      const redis = new Redis(process.env['REDIS_URL']!);

      const authService = createAuthService(db, redis);
      const tokens = await authService.refreshToken(body.refreshToken);

      redis.disconnect();

      return reply.code(200).send({
        success: true,
        data: tokens,
      });
    },
  );

  // ── POST /api/v1/auth/logout ──────────────────

  fastify.post(
    '/api/v1/auth/logout',
    async (request: FastifyRequest, reply: FastifyReply) => {
      // request.user is populated by auth.middleware for protected routes.
      // logout is not in PUBLIC_PATHS so a valid Bearer token is required.
      const user = request.user;

      const { createAuthService } = await import('../../modules/auth/auth.service.js');
      const { db } = await import('../../../drizzle/index.js');
      const { Redis } = await import('ioredis');
      const redis = new Redis(process.env['REDIS_URL']!);

      const authService = createAuthService(db, redis);
      await authService.logout(user.id);

      redis.disconnect();

      log.info({ userId: user.id }, 'Logout successful');

      return reply.code(200).send({
        success: true,
        data: { message: 'Logged out successfully' },
      });
    },
  );
};

export default fp(authRoutes, {
  name: 'auth-routes',
  fastify: '5.x',
  dependencies: ['auth-middleware'],
});

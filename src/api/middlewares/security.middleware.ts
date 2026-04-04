/**
 * Security middleware — Fastify plugin.
 *
 * Registers in order:
 *   1. @fastify/helmet    — HTTP security headers
 *   2. @fastify/cors      — Cross-Origin Resource Sharing with allowlist
 *   3. @fastify/rate-limit — Per-IP throttling (global + stricter auth limit)
 *   4. Request ID         — Ensures every request has a unique trace ID
 *
 * Register once at the application root before any route registration:
 *
 *   await fastify.register(securityMiddleware);
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('security.middleware');

// ─────────────────────────────────────────────
// CORS allowlist
// ─────────────────────────────────────────────

function buildCorsOriginList(): (string | RegExp)[] {
  const raw = process.env['CORS_ALLOWED_ORIGINS'] ?? '';
  const explicit: string[] = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const defaults =
    process.env['NODE_ENV'] === 'production'
      ? []
      : ['http://localhost:3000', 'http://localhost:5173'];

  return [...new Set([...defaults, ...explicit])];
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const securityMiddleware: FastifyPluginAsync = async (fastify: FastifyInstance) => {

  // ── 1. Helmet (security headers) ─────────────

  await fastify.register(helmet, {
    // Content-Security-Policy — tightened for an API-only server
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'none'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: true,
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    // Disable x-powered-by — avoid advertising the stack
    hidePoweredBy: true,
    hsts: {
      maxAge: 31_536_000,       // 1 year
      includeSubDomains: true,
      preload: true,
    },
    noSniff: true,
    referrerPolicy: { policy: 'no-referrer' },
    xssFilter: true,
  });

  // ── 2. CORS ───────────────────────────────────

  const allowedOrigins = buildCorsOriginList();
  log.info({ allowedOrigins }, 'CORS origins configured');

  await fastify.register(cors, {
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g., server-to-server, Postman in dev)
      if (!origin) {
        callback(null, true);
        return;
      }

      if (allowedOrigins.some((allowed) =>
        typeof allowed === 'string'
          ? allowed === origin
          : allowed.test(origin),
      )) {
        callback(null, true);
      } else {
        log.warn({ origin }, 'CORS rejected: origin not in allowlist');
        callback(new Error('CORS: origin not allowed'), false);
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
    credentials: true,
    maxAge: 86_400, // 24 hours — browser can cache preflight
  });

  // ── 3. Rate limiting ──────────────────────────

  // Global default: 100 requests per minute per IP
  await fastify.register(rateLimit, {
    global: true,
    max: 100,
    timeWindow: '1 minute',
    keyGenerator: (request: FastifyRequest) => {
      // Prefer the real IP from a trusted proxy; fall back to socket address
      const forwarded = request.headers['x-forwarded-for'];
      const realIp = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0]?.trim();
      return realIp ?? request.ip;
    },
    errorResponseBuilder: (_request, context) => ({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please slow down.',
        statusCode: 429,
        retryAfter: context.after,
      },
    }),
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
  });

  // Stricter limit for auth endpoints: 10 requests per minute per IP.
  // Applied as a route-level config override — the global limit still acts as
  // a ceiling, but these routes get the tighter window first.
  fastify.addHook('onRoute', (routeOptions) => {
    const authPaths = ['/api/v1/auth/login', '/api/v1/auth/refresh'];
    if (authPaths.includes(routeOptions.url)) {
      routeOptions.config = {
        ...routeOptions.config,
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
          errorResponseBuilder: (_req: FastifyRequest, context: { after: string }) => ({
            error: {
              code: 'RATE_LIMIT_EXCEEDED',
              message: 'Too many authentication attempts. Please wait before trying again.',
              statusCode: 429,
              retryAfter: context.after,
            },
          }),
        },
      };
    }
  });

  // ── 4. Request ID ─────────────────────────────

  fastify.addHook('onRequest', async (request) => {
    // Honour a forwarded request ID (e.g. from API gateway / load balancer);
    // otherwise generate a fresh UUID v4.
    const forwarded = request.headers['x-request-id'];
    const requestId =
      (Array.isArray(forwarded) ? forwarded[0] : forwarded) ??
      randomUUID();

    // Attach to the request object for downstream logging
    (request as FastifyRequest & { requestId: string }).requestId = requestId;
    request.headers['x-request-id'] = requestId;
  });

  fastify.addHook('onSend', async (request, reply) => {
    const requestId = (request as FastifyRequest & { requestId?: string }).requestId;
    if (requestId) {
      reply.header('x-request-id', requestId);
    }
  });

  log.info('Security middleware registered (helmet, cors, rate-limit, request-id)');
};

export default fp(securityMiddleware, {
  name: 'security-middleware',
  fastify: '5.x',
});

/**
 * Health check routes.
 *
 * GET /health        — lightweight liveness probe (no external calls)
 * GET /health/ready  — readiness probe, checks DB + Redis connectivity
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('health.routes');

// ─────────────────────────────────────────────
// Response shapes
// ─────────────────────────────────────────────

interface LivenessResponse {
  success: true;
  data: {
    status: 'ok';
    version: string;
    uptime: number;
  };
}

interface ReadinessCheck {
  status: 'ok' | 'error';
  latencyMs?: number;
  error?: string;
}

interface ReadinessResponse {
  success: boolean;
  data: {
    status: 'ok' | 'degraded';
    checks: {
      database: ReadinessCheck;
      redis: ReadinessCheck;
    };
  };
}

// ─────────────────────────────────────────────
// Connectivity probes
// ─────────────────────────────────────────────

async function probeDatabase(): Promise<ReadinessCheck> {
  const start = Date.now();
  try {
    const { sql } = await import('drizzle-orm');
    const { db } = await import('../../../drizzle/index.js');
    await db.execute(sql`SELECT 1`);
    return { status: 'ok', latencyMs: Date.now() - start };
  } catch (err) {
    log.error({ err }, 'Database readiness probe failed');
    return { status: 'error', latencyMs: Date.now() - start, error: 'Database unreachable' };
  }
}

async function probeRedis(): Promise<ReadinessCheck> {
  const start = Date.now();
  try {
    const { Redis } = await import('ioredis');
    const url = process.env['REDIS_URL'];
    if (!url) {
      return { status: 'error', error: 'REDIS_URL not configured' };
    }
    const redis = new Redis(url, { lazyConnect: true, connectTimeout: 3_000 });
    await redis.connect();
    await redis.ping();
    await redis.quit();
    return { status: 'ok', latencyMs: Date.now() - start };
  } catch (err) {
    log.error({ err }, 'Redis readiness probe failed');
    return { status: 'error', latencyMs: Date.now() - start, error: 'Redis unreachable' };
  }
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const healthRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // GET /health — liveness probe
  fastify.get(
    '/health',
    async (_request: FastifyRequest, reply: FastifyReply): Promise<LivenessResponse> => {
      const response: LivenessResponse = {
        success: true,
        data: {
          status: 'ok',
          version: process.env['npm_package_version'] ?? '0.1.0',
          uptime: Math.floor(process.uptime()),
        },
      };
      await reply.code(200).send(response);
      return response;
    },
  );

  // GET /health/ready — readiness probe
  fastify.get(
    '/health/ready',
    async (_request: FastifyRequest, reply: FastifyReply): Promise<ReadinessResponse> => {
      const [database, redis] = await Promise.all([probeDatabase(), probeRedis()]);

      const allOk = database.status === 'ok' && redis.status === 'ok';
      const httpStatus = allOk ? 200 : 503;

      const response: ReadinessResponse = {
        success: allOk,
        data: {
          status: allOk ? 'ok' : 'degraded',
          checks: { database, redis },
        },
      };

      await reply.code(httpStatus).send(response);
      return response;
    },
  );
};

export default fp(healthRoutes, {
  name: 'health-routes',
  fastify: '5.x',
});

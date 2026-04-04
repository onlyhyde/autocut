/**
 * Content pipeline routes — Fastify plugin.
 *
 * All routes require authentication (Bearer token).
 * RBAC permissions are enforced per-route via requirePermission().
 *
 * GET    /api/v1/contents              — paginated list
 * GET    /api/v1/contents/:id          — get by ID with localized versions
 * POST   /api/v1/contents              — create new pipeline entry
 * PATCH  /api/v1/contents/:id/approve  — approve (semi-auto mode)
 * PATCH  /api/v1/contents/:id/reject   — reject content
 * DELETE /api/v1/contents/:id          — soft delete / cancel
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { eq } from 'drizzle-orm';
import { createLogger } from '../../shared/logger.js';
import { NotFoundError, ValidationError } from '../../shared/errors.js';
import { requirePermission } from '../../modules/auth/rbac.guard.js';
import {
  listContentsQuerySchema,
  createContentSchema,
  approveContentSchema,
  rejectContentSchema,
} from '../validators/content.validators.js';
import type {
  ListContentsQuery,
  CreateContentBody,
  ApproveContentBody,
  RejectContentBody,
} from '../validators/content.validators.js';
import { contentRepository } from '../../modules/content/content.repository.js';
import type { ContentStatus } from '../../../drizzle/schema.js';

const log = createLogger('content.routes');

// ─────────────────────────────────────────────
// Param type
// ─────────────────────────────────────────────

interface ContentIdParams {
  id: string;
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function parseZod<T>(schema: { parse(v: unknown): T }, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ValidationError(
        'Request validation failed',
        err.issues.map((i) => ({
          field: i.path.join('.') || '_root',
          message: i.message,
        })),
      );
    }
    throw err;
  }
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const contentRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // ── GET /api/v1/contents ──────────────────────

  fastify.get(
    '/api/v1/contents',
    { preHandler: requirePermission('content:read') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query: ListContentsQuery = parseZod(listContentsQuerySchema, request.query);

      const result = await contentRepository.list({
        page: query.page,
        pageSize: query.limit,
        productId: query.productId,
        status: query.status as ContentStatus | undefined,
      });

      return reply.code(200).send({
        success: true,
        data: {
          items: result.items,
          pagination: {
            page: result.page,
            limit: result.pageSize,
            total: result.total,
            totalPages: result.totalPages,
          },
        },
      });
    },
  );

  // ── GET /api/v1/contents/:id ──────────────────

  fastify.get<{ Params: ContentIdParams }>(
    '/api/v1/contents/:id',
    { preHandler: requirePermission('content:read') },
    async (request, reply) => {
      const { id } = request.params;

      const content = await contentRepository.findById(id);
      if (!content) {
        throw new NotFoundError('Content', id);
      }

      // Fetch localized versions for this content
      const { db } = await import('../../../drizzle/index.js');
      const { localizedContents } = await import('../../../drizzle/schema.js');
      const localizations = await db
        .select()
        .from(localizedContents)
        .where(eq(localizedContents.contentId, id));

      return reply.code(200).send({
        success: true,
        data: {
          ...content,
          localizedVersions: localizations,
        },
      });
    },
  );

  // ── POST /api/v1/contents ─────────────────────

  fastify.post(
    '/api/v1/contents',
    { preHandler: requirePermission('content:write') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body: CreateContentBody = parseZod(createContentSchema, request.body);

      const script = body.mode === 'manual' ? body.script : undefined;

      const content = await contentRepository.create({
        productId: body.productId,
        mode: body.mode,
        style: body.style,
        trendData: body.trendData,
        script,
      });

      log.info(
        { contentId: content.id, mode: body.mode, userId: request.user.id },
        'Content pipeline created',
      );

      return reply.code(201).send({
        success: true,
        data: content,
      });
    },
  );

  // ── PATCH /api/v1/contents/:id/approve ───────

  fastify.patch<{ Params: ContentIdParams }>(
    '/api/v1/contents/:id/approve',
    { preHandler: requirePermission('content:approve') },
    async (request, reply) => {
      const { id } = request.params;
      const body: ApproveContentBody = parseZod(approveContentSchema, request.body);

      const existing = await contentRepository.findById(id);
      if (!existing) {
        throw new NotFoundError('Content', id);
      }

      const updated = await contentRepository.updateStatus(id, 'ready', {
        ...(body.script ? { script: body.script } : {}),
      });

      log.info(
        { contentId: id, userId: request.user.id, notes: body.notes },
        'Content approved',
      );

      return reply.code(200).send({
        success: true,
        data: updated,
      });
    },
  );

  // ── PATCH /api/v1/contents/:id/reject ────────

  fastify.patch<{ Params: ContentIdParams }>(
    '/api/v1/contents/:id/reject',
    { preHandler: requirePermission('content:approve') },
    async (request, reply) => {
      const { id } = request.params;
      const body: RejectContentBody = parseZod(rejectContentSchema, request.body);

      const existing = await contentRepository.findById(id);
      if (!existing) {
        throw new NotFoundError('Content', id);
      }

      const updated = await contentRepository.updateStatus(id, 'failed', {
        errorMessage: body.reason,
      });

      log.info(
        { contentId: id, userId: request.user.id, reason: body.reason },
        'Content rejected',
      );

      return reply.code(200).send({
        success: true,
        data: updated,
      });
    },
  );

  // ── DELETE /api/v1/contents/:id ───────────────

  fastify.delete<{ Params: ContentIdParams }>(
    '/api/v1/contents/:id',
    { preHandler: requirePermission('content:write') },
    async (request, reply) => {
      const { id } = request.params;

      const existing = await contentRepository.findById(id);
      if (!existing) {
        throw new NotFoundError('Content', id);
      }

      // Soft delete: mark as 'failed' with a cancellation message rather than
      // physically removing the row so audit trails remain intact.
      await contentRepository.updateStatus(id, 'failed', {
        errorMessage: 'Cancelled by user',
      });

      log.info({ contentId: id, userId: request.user.id }, 'Content cancelled');

      return reply.code(200).send({
        success: true,
        data: { id, cancelled: true },
      });
    },
  );
};

export default fp(contentRoutes, {
  name: 'content-routes',
  fastify: '5.x',
  dependencies: ['auth-middleware'],
});

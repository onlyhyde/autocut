/**
 * Upload record routes — Fastify plugin.
 *
 * All routes require authentication.
 *
 * GET  /api/v1/uploads                        — list upload records with filters
 * POST /api/v1/uploads/:contentId/retry       — retry a failed upload
 * GET  /api/v1/uploads/:id/status             — check upload status
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { z, ZodError } from 'zod';
import { eq, and, desc, type SQL } from 'drizzle-orm';
import { createLogger } from '../../shared/logger.js';
import { NotFoundError, ValidationError } from '../../shared/errors.js';
import { requirePermission } from '../../modules/auth/rbac.guard.js';
import type { UploadPlatform, UploadStatus } from '../../../drizzle/schema.js';

const log = createLogger('upload.routes');

// ─────────────────────────────────────────────
// Query schema
// ─────────────────────────────────────────────

const listUploadsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  contentId: z.string().uuid('contentId must be a UUID').optional(),
  platform: z.enum(['youtube', 'tiktok', 'instagram']).optional(),
  status: z.enum(['pending', 'uploading', 'success', 'failed']).optional(),
});

type ListUploadsQuery = z.infer<typeof listUploadsQuerySchema>;

// ─────────────────────────────────────────────
// Param types
// ─────────────────────────────────────────────

interface UploadIdParams {
  id: string;
}

interface ContentIdParams {
  contentId: string;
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

const uploadRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // ── GET /api/v1/uploads ───────────────────────

  fastify.get(
    '/api/v1/uploads',
    { preHandler: requirePermission('content:read') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query: ListUploadsQuery = parseZod(listUploadsQuerySchema, request.query);

      const { db } = await import('../../../drizzle/index.js');
      const { uploadRecords } = await import('../../../drizzle/schema.js');

      const conditions: SQL[] = [];

      if (query.contentId) {
        conditions.push(eq(uploadRecords.contentId, query.contentId));
      }
      if (query.platform) {
        conditions.push(eq(uploadRecords.platform, query.platform as UploadPlatform));
      }
      if (query.status) {
        conditions.push(eq(uploadRecords.status, query.status as UploadStatus));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const offset = (query.page - 1) * query.limit;

      const rows = await db
        .select()
        .from(uploadRecords)
        .where(where)
        .orderBy(desc(uploadRecords.createdAt))
        .limit(query.limit)
        .offset(offset);

      return reply.code(200).send({
        success: true,
        data: {
          items: rows,
          pagination: {
            page: query.page,
            limit: query.limit,
          },
        },
      });
    },
  );

  // ── POST /api/v1/uploads/:contentId/retry ─────

  fastify.post<{ Params: ContentIdParams }>(
    '/api/v1/uploads/:contentId/retry',
    { preHandler: requirePermission('content:write') },
    async (request, reply) => {
      const { contentId } = request.params;

      const { db } = await import('../../../drizzle/index.js');
      const { uploadRecords, contents } = await import('../../../drizzle/schema.js');

      // Verify the content exists
      const contentRows = await db
        .select()
        .from(contents)
        .where(eq(contents.id, contentId))
        .limit(1);

      if (!contentRows[0]) {
        throw new NotFoundError('Content', contentId);
      }

      // Find the most recent failed upload for this content
      const failedRows = await db
        .select()
        .from(uploadRecords)
        .where(
          and(
            eq(uploadRecords.contentId, contentId),
            eq(uploadRecords.status, 'failed'),
          ),
        )
        .orderBy(desc(uploadRecords.createdAt))
        .limit(1);

      const failedUpload = failedRows[0];
      if (!failedUpload) {
        throw new NotFoundError('Failed upload record for content', contentId);
      }

      // Reset the upload record to pending and increment retry count
      const updated = await db
        .update(uploadRecords)
        .set({
          status: 'pending',
          retryCount: (failedUpload.retryCount ?? 0) + 1,
          errorMessage: null,
        })
        .where(eq(uploadRecords.id, failedUpload.id))
        .returning();

      log.info(
        { contentId, uploadId: failedUpload.id, userId: request.user.id },
        'Upload retry queued',
      );

      return reply.code(202).send({
        success: true,
        data: updated[0],
      });
    },
  );

  // ── GET /api/v1/uploads/:id/status ───────────

  fastify.get<{ Params: UploadIdParams }>(
    '/api/v1/uploads/:id/status',
    { preHandler: requirePermission('content:read') },
    async (request, reply) => {
      const { id } = request.params;

      const { db } = await import('../../../drizzle/index.js');
      const { uploadRecords } = await import('../../../drizzle/schema.js');

      const rows = await db
        .select({
          id: uploadRecords.id,
          contentId: uploadRecords.contentId,
          platform: uploadRecords.platform,
          status: uploadRecords.status,
          platformVideoId: uploadRecords.platformVideoId,
          publishedUrl: uploadRecords.publishedUrl,
          errorMessage: uploadRecords.errorMessage,
          retryCount: uploadRecords.retryCount,
          scheduledAt: uploadRecords.scheduledAt,
          uploadedAt: uploadRecords.uploadedAt,
          analytics: uploadRecords.analytics,
          createdAt: uploadRecords.createdAt,
        })
        .from(uploadRecords)
        .where(eq(uploadRecords.id, id))
        .limit(1);

      const record = rows[0];
      if (!record) {
        throw new NotFoundError('Upload record', id);
      }

      return reply.code(200).send({
        success: true,
        data: record,
      });
    },
  );
};

export default fp(uploadRoutes, {
  name: 'upload-routes',
  fastify: '5.x',
  dependencies: ['auth-middleware'],
});

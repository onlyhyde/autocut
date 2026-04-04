/**
 * Global Fastify error handler — Fastify plugin.
 *
 * Handles:
 *   - AppError subclasses  → proper HTTP status + structured body
 *   - ZodError             → 400 VALIDATION_ERROR with field-level details
 *   - Fastify FST_ERR_*    → 400/404/405 with consistent shape
 *   - Unknown errors       → 500, internals never leaked
 *
 * Register once after all route plugins:
 *
 *   await fastify.register(errorHandler);
 */

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  FastifyReply,
} from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { createLogger } from '../../shared/logger.js';
import { AppError, isAppError } from '../../shared/errors.js';

const log = createLogger('error-handler');

// ─────────────────────────────────────────────
// Response shape helpers
// ─────────────────────────────────────────────

interface ErrorResponseBody {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

function errorBody(
  code: string,
  message: string,
  details?: unknown,
): ErrorResponseBody {
  return {
    success: false,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

// ─────────────────────────────────────────────
// Zod error flattening
// ─────────────────────────────────────────────

interface ValidationIssue {
  field: string;
  message: string;
}

function flattenZodError(err: ZodError): ValidationIssue[] {
  return err.issues.map((issue) => ({
    field: issue.path.join('.') || '_root',
    message: issue.message,
  }));
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const errorHandlerPlugin: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  fastify.setErrorHandler(
    async (
      error: Error & { statusCode?: number; validation?: unknown[] },
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<void> => {
      const requestId =
        (request as FastifyRequest & { requestId?: string }).requestId ??
        request.headers['x-request-id'] ??
        'unknown';

      // ── AppError (all operational subclasses) ──────
      if (isAppError(error)) {
        const level = error.isOperational ? 'warn' : 'error';
        log[level](
          { err: error, requestId, statusCode: error.statusCode, code: error.code },
          error.message,
        );

        await reply.code(error.statusCode).send(
          errorBody(error.code, error.message, error.details),
        );
        return;
      }

      // ── Zod validation error ───────────────────────
      if (error instanceof ZodError) {
        log.warn({ requestId, issues: error.issues }, 'Request validation failed');
        const issues = flattenZodError(error);
        await reply.code(400).send(
          errorBody('VALIDATION_ERROR', 'Request validation failed', issues),
        );
        return;
      }

      // ── Fastify built-in errors (FST_ERR_*) ───────
      // Fastify attaches statusCode to its own errors.
      if (error.statusCode !== undefined) {
        const status = error.statusCode;

        // Fastify schema validation errors (ajv)
        if (error.validation) {
          log.warn({ requestId, statusCode: status }, 'Schema validation failed');
          await reply.code(400).send(
            errorBody('VALIDATION_ERROR', 'Request validation failed', error.validation),
          );
          return;
        }

        // 404 Not Found from Fastify routing
        if (status === 404) {
          await reply.code(404).send(
            errorBody('NOT_FOUND', `Route ${request.method} ${request.url} not found`),
          );
          return;
        }

        // 405 Method Not Allowed
        if (status === 405) {
          await reply.code(405).send(
            errorBody('METHOD_NOT_ALLOWED', error.message),
          );
          return;
        }

        // Other Fastify framework errors
        if (status < 500) {
          log.warn({ err: error, requestId, statusCode: status }, 'Client error');
          await reply.code(status).send(
            errorBody('BAD_REQUEST', error.message),
          );
          return;
        }
      }

      // ── Unknown / programmer errors ────────────────
      // Log the full stack; never leak internals to the client.
      log.error(
        { err: error, requestId },
        'Unhandled error — returning 500',
      );

      await reply.code(500).send(
        errorBody(
          'INTERNAL_SERVER_ERROR',
          'An unexpected error occurred. Please try again later.',
        ),
      );
    },
  );

  // 404 handler for routes that match no registered route
  fastify.setNotFoundHandler(
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await reply.code(404).send(
        errorBody('NOT_FOUND', `Route ${request.method} ${request.url} not found`),
      );
    },
  );
};

export default fp(errorHandlerPlugin, {
  name: 'error-handler',
  fastify: '5.x',
});

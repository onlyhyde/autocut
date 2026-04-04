/**
 * Platform connection routes — Fastify plugin.
 *
 * All routes require authentication and content:write or admin permission.
 *
 * GET    /api/v1/platforms                        — list connected platforms with status
 * POST   /api/v1/platforms/:platform/connect      — initiate OAuth flow → redirect URL
 * GET    /api/v1/platforms/:platform/callback     — OAuth callback handler
 * DELETE /api/v1/platforms/:platform/disconnect   — remove platform connection
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { z, ZodError } from 'zod';
import { eq, and } from 'drizzle-orm';
import { createLogger } from '../../shared/logger.js';
import { NotFoundError, ValidationError } from '../../shared/errors.js';
import { requirePermission } from '../../modules/auth/rbac.guard.js';
import { platformsConfig, PLATFORM_OAUTH_SCOPES } from '../../config/platforms.config.js';
import type { SupportedPlatform } from '../../shared/types/platform.types.js';

const log = createLogger('platform.routes');

// ─────────────────────────────────────────────
// Supported platforms
// ─────────────────────────────────────────────

const SUPPORTED_PLATFORMS = ['youtube', 'tiktok', 'instagram'] as const;

const platformParamSchema = z.object({
  platform: z.enum(SUPPORTED_PLATFORMS, {
    errorMap: () => ({
      message: `platform must be one of: ${SUPPORTED_PLATFORMS.join(', ')}`,
    }),
  }),
});

type PlatformParam = { platform: SupportedPlatform };

// ─────────────────────────────────────────────
// OAuth callback query
// ─────────────────────────────────────────────

const oauthCallbackQuerySchema = z.object({
  code: z.string().min(1, 'OAuth code is required'),
  state: z.string().min(1, 'OAuth state is required'),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

type OAuthCallbackQuery = z.infer<typeof oauthCallbackQuerySchema>;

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

/**
 * Builds a platform-specific OAuth authorization URL.
 * Returns the URL string the client should redirect to.
 */
function buildOAuthUrl(platform: SupportedPlatform, state: string): string {
  switch (platform) {
    case 'youtube': {
      const params = new URLSearchParams({
        client_id: platformsConfig.youtube.clientId,
        redirect_uri: platformsConfig.youtube.redirectUri,
        response_type: 'code',
        scope: PLATFORM_OAUTH_SCOPES.youtube.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    case 'tiktok': {
      const params = new URLSearchParams({
        client_key: platformsConfig.tiktok.clientKey,
        redirect_uri: platformsConfig.tiktok.redirectUri,
        response_type: 'code',
        scope: PLATFORM_OAUTH_SCOPES.tiktok.join(','),
        state,
      });
      return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
    }
    case 'instagram': {
      const params = new URLSearchParams({
        client_id: platformsConfig.instagram.appId,
        redirect_uri: platformsConfig.instagram.redirectUri,
        response_type: 'code',
        scope: PLATFORM_OAUTH_SCOPES.instagram.join(','),
        state,
      });
      return `https://api.instagram.com/oauth/authorize?${params.toString()}`;
    }
  }
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

const platformRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // ── GET /api/v1/platforms ─────────────────────

  fastify.get(
    '/api/v1/platforms',
    { preHandler: requirePermission('content:read') },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const { db } = await import('../../../drizzle/index.js');
      const { platformTokens } = await import('../../../drizzle/schema.js');

      const rows = await db
        .select({
          id: platformTokens.id,
          platform: platformTokens.platform,
          accountName: platformTokens.accountName,
          tokenExpiresAt: platformTokens.tokenExpiresAt,
          scopes: platformTokens.scopes,
          createdAt: platformTokens.createdAt,
          updatedAt: platformTokens.updatedAt,
        })
        .from(platformTokens);

      // Map rows to connection status objects — never expose token values
      const now = new Date();
      const connections = rows.map((row) => ({
        id: row.id,
        platform: row.platform,
        accountName: row.accountName,
        connected: true,
        tokenExpired: row.tokenExpiresAt ? row.tokenExpiresAt < now : false,
        tokenExpiresAt: row.tokenExpiresAt,
        scopes: row.scopes ?? [],
        connectedAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));

      // Include platforms with no stored token as disconnected
      const connectedPlatforms = new Set(rows.map((r) => r.platform));
      const disconnected = SUPPORTED_PLATFORMS
        .filter((p) => !connectedPlatforms.has(p))
        .map((p) => ({
          platform: p,
          connected: false,
          tokenExpired: false,
          scopes: [],
        }));

      return reply.code(200).send({
        success: true,
        data: [...connections, ...disconnected],
      });
    },
  );

  // ── POST /api/v1/platforms/:platform/connect ──

  fastify.post<{ Params: PlatformParam }>(
    '/api/v1/platforms/:platform/connect',
    { preHandler: requirePermission('content:write') },
    async (request, reply) => {
      const { platform } = parseZod(platformParamSchema, request.params);

      // Generate an opaque state token: bind userId + platform + nonce
      const { randomBytes } = await import('node:crypto');
      const nonce = randomBytes(16).toString('hex');
      const state = Buffer.from(
        JSON.stringify({ userId: request.user.id, platform, nonce }),
      ).toString('base64url');

      // Persist state in Redis so the callback can verify it (10-minute TTL)
      const { Redis } = await import('ioredis');
      const redis = new Redis(process.env['REDIS_URL']!);
      await redis.set(`oauth:state:${nonce}`, state, 'EX', 600);
      redis.disconnect();

      const authorizationUrl = buildOAuthUrl(platform, state);

      log.info({ platform, userId: request.user.id }, 'OAuth flow initiated');

      return reply.code(200).send({
        success: true,
        data: {
          authorizationUrl,
          expiresInSeconds: 600,
        },
      });
    },
  );

  // ── GET /api/v1/platforms/:platform/callback ──

  fastify.get<{ Params: PlatformParam }>(
    '/api/v1/platforms/:platform/callback',
    { preHandler: requirePermission('content:write') },
    async (request, reply) => {
      const { platform } = parseZod(platformParamSchema, request.params);
      const query: OAuthCallbackQuery = parseZod(oauthCallbackQuerySchema, request.query);

      // Surface OAuth errors returned by the provider
      if (query.error) {
        throw new ValidationError(
          `OAuth error from ${platform}: ${query.error_description ?? query.error}`,
        );
      }

      // Decode and validate state
      let statePayload: { userId: string; platform: string; nonce: string };
      try {
        statePayload = JSON.parse(
          Buffer.from(query.state, 'base64url').toString('utf8'),
        ) as { userId: string; platform: string; nonce: string };
      } catch {
        throw new ValidationError('Invalid OAuth state parameter');
      }

      if (statePayload.platform !== platform) {
        throw new ValidationError('OAuth state platform mismatch');
      }

      // Verify state exists in Redis (prevents CSRF)
      const { Redis } = await import('ioredis');
      const redis = new Redis(process.env['REDIS_URL']!);
      const storedState = await redis.get(`oauth:state:${statePayload.nonce}`);
      if (!storedState || storedState !== query.state) {
        redis.disconnect();
        throw new ValidationError('OAuth state is invalid or expired');
      }
      await redis.del(`oauth:state:${statePayload.nonce}`);
      redis.disconnect();

      // Exchange authorization code for tokens
      // The actual token exchange is platform-specific; we store the raw tokens
      // via the OAuthTokenVault using the authorization code as a placeholder
      // until the token-exchange worker processes the job.
      const { db } = await import('../../../drizzle/index.js');
      const { platformTokens } = await import('../../../drizzle/schema.js');
      const { appConfig } = await import('../../config/app.config.js');
      const { encrypt } = await import('../../shared/crypto.js');

      const encryptedCode = encrypt(query.code, appConfig.security.tokenEncryptionKey);

      // Upsert a pending record — the worker will exchange the code and update
      await db
        .insert(platformTokens)
        .values({
          platform,
          accountName: statePayload.userId,
          accessTokenEnc: encryptedCode,
          refreshTokenEnc: null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [platformTokens.platform, platformTokens.accountName],
          set: {
            accessTokenEnc: encryptedCode,
            updatedAt: new Date(),
          },
        });

      log.info({ platform, userId: statePayload.userId }, 'OAuth callback received, tokens pending exchange');

      return reply.code(200).send({
        success: true,
        data: {
          platform,
          status: 'connected',
          message: 'Authorization code received. Token exchange in progress.',
        },
      });
    },
  );

  // ── DELETE /api/v1/platforms/:platform/disconnect

  fastify.delete<{ Params: PlatformParam }>(
    '/api/v1/platforms/:platform/disconnect',
    { preHandler: requirePermission('content:write') },
    async (request, reply) => {
      const { platform } = parseZod(platformParamSchema, request.params);

      const { db } = await import('../../../drizzle/index.js');
      const { platformTokens } = await import('../../../drizzle/schema.js');

      const rows = await db
        .select({ id: platformTokens.id })
        .from(platformTokens)
        .where(
          and(
            eq(platformTokens.platform, platform),
            eq(platformTokens.accountName, request.user.id),
          ),
        )
        .limit(1);

      if (!rows[0]) {
        throw new NotFoundError(`Platform connection for ${platform}`);
      }

      await db
        .delete(platformTokens)
        .where(eq(platformTokens.id, rows[0].id));

      log.info({ platform, userId: request.user.id }, 'Platform disconnected');

      return reply.code(200).send({
        success: true,
        data: { platform, disconnected: true },
      });
    },
  );
};

export default fp(platformRoutes, {
  name: 'platform-routes',
  fastify: '5.x',
  dependencies: ['auth-middleware'],
});

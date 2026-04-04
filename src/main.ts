/**
 * Application entry point.
 *
 * Startup sequence:
 *   1. Load and validate configuration (fails fast on bad env)
 *   2. Create Fastify instance with pino logger
 *   3. Register security middleware (helmet, cors, rate-limit)
 *   4. Register auth middleware (JWT verification, request.user decoration)
 *   5. Register all route plugins
 *   6. Register global error handler (last, so it wraps all routes)
 *   7. Start listening
 *   8. Wire graceful shutdown on SIGTERM / SIGINT
 */

import Fastify from 'fastify';
import { appConfig } from './config/app.config.js';
import { createLogger } from './shared/logger.js';
import securityMiddleware from './api/middlewares/security.middleware.js';
import authMiddleware from './api/middlewares/auth.middleware.js';
import errorHandler from './api/middlewares/error-handler.js';
import { registerRoutes } from './api/routes/index.js';

const log = createLogger('main');

// ─────────────────────────────────────────────
// Bootstrap
// ─────────────────────────────────────────────

async function bootstrap(): Promise<void> {
  const fastify = Fastify({
    logger: {
      level: appConfig.logLevel,
      ...(appConfig.nodeEnv !== 'production'
        ? {
            transport: {
              target: 'pino-pretty',
              options: {
                colorize: true,
                translateTime: 'SYS:HH:MM:ss',
                ignore: 'pid,hostname',
              },
            },
          }
        : {}),
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          '*.password',
          '*.token',
          '*.accessToken',
          '*.refreshToken',
          '*.apiKey',
          '*.secret',
          '*.privateKey',
        ],
        censor: '[REDACTED]',
      },
    },
    // Trust first proxy for real IP extraction (rate limiting, audit logs)
    trustProxy: appConfig.nodeEnv === 'production' ? 1 : false,
    // Compact JSON responses in production
    disableRequestLogging: false,
  });

  // ── Middleware ────────────────────────────────

  await fastify.register(securityMiddleware);
  await fastify.register(authMiddleware);

  // ── Routes ────────────────────────────────────

  await registerRoutes(fastify);

  // ── Global error handler ──────────────────────
  // Registered after routes so it wraps every plugin scope.

  await fastify.register(errorHandler);

  // ── Graceful shutdown ─────────────────────────

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'Shutdown signal received, closing server');
    try {
      await fastify.close();
      log.info('Server closed gracefully');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  // Catch unhandled promise rejections — log and exit so the process manager
  // can restart cleanly rather than leaving the server in a corrupt state.
  process.on('unhandledRejection', (reason) => {
    log.fatal({ reason }, 'Unhandled promise rejection — shutting down');
    process.exit(1);
  });

  process.on('uncaughtException', (err) => {
    log.fatal({ err }, 'Uncaught exception — shutting down');
    process.exit(1);
  });

  // ── Listen ────────────────────────────────────

  const host = '0.0.0.0';
  const port = appConfig.port;

  await fastify.listen({ port, host });

  log.info(
    {
      mode: appConfig.appMode,
      env: appConfig.nodeEnv,
      port,
      version: process.env['npm_package_version'] ?? '0.1.0',
      pid: process.pid,
    },
    `AutoCut API server started on http://${host}:${port}`,
  );
}

// ─────────────────────────────────────────────
// Entry
// ─────────────────────────────────────────────

bootstrap().catch((err: unknown) => {
  // If bootstrap itself fails, log to stderr before pino is available
  console.error('Fatal: failed to start server', err);
  process.exit(1);
});

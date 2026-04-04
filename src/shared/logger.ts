import pino from 'pino';

// ─────────────────────────────────────────────
// Sensitive field redaction
// ─────────────────────────────────────────────

const REDACTED_PATHS = [
  // Generic credential fields
  'password',
  'passwordHash',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'clientSecret',
  'appSecret',
  'authorizationCode',
  // Encryption material
  'encryptionKey',
  'privateKey',
  'encryptedAccessToken',
  'encryptedRefreshToken',
  // HTTP headers
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  // Nested patterns (pino wildcard)
  '*.password',
  '*.secret',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.privateKey',
];

// ─────────────────────────────────────────────
// Root logger instance
// ─────────────────────────────────────────────

const isDevelopment = process.env['NODE_ENV'] !== 'production';
const level = (process.env['LOG_LEVEL'] ?? (isDevelopment ? 'debug' : 'info')).toLowerCase();

export const logger = pino({
  level,
  redact: {
    paths: REDACTED_PATHS,
    censor: '[REDACTED]',
  },
  // Pretty-print in dev; structured JSON in production
  transport: isDevelopment
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:HH:MM:ss',
          ignore: 'pid,hostname',
        },
      }
    : undefined,
  base: {
    pid: process.pid,
    env: process.env['NODE_ENV'] ?? 'development',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level(label) {
      return { level: label };
    },
  },
  serializers: {
    err: pino.stdSerializers.err,
    req: pino.stdSerializers.req,
    res: pino.stdSerializers.res,
  },
});

// ─────────────────────────────────────────────
// Child logger factory
// ─────────────────────────────────────────────

/**
 * Creates a child logger bound to a specific module context.
 *
 * Usage:
 *   const log = createLogger('auth.service');
 *   log.info({ userId }, 'User authenticated');
 */
export function createLogger(
  module: string,
  bindings?: Record<string, unknown>,
): pino.Logger {
  return logger.child({ module, ...bindings });
}

// ─────────────────────────────────────────────
// Shared types
// ─────────────────────────────────────────────

export interface LogContext {
  userId?: string;
  contentJobId?: string;
  platform?: string;
  locale?: string;
  durationMs?: number;
  [key: string]: unknown;
}

export type Logger = typeof logger;
export type AppLogger = pino.Logger;

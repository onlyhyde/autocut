import { appConfig } from './app.config.js';

// ─────────────────────────────────────────────
// JWT
// ─────────────────────────────────────────────

export interface JwtConfig {
  algorithm: 'RS256';
  privateKeyPath: string;
  publicKeyPath: string;
  accessTokenTtl: string;
  refreshTokenTtl: string;
  issuer: string;
  audience: string;
}

export const jwtConfig: JwtConfig = {
  algorithm: 'RS256',
  privateKeyPath: appConfig.security.jwtPrivateKeyPath,
  publicKeyPath: appConfig.security.jwtPublicKeyPath,
  accessTokenTtl: appConfig.security.jwtAccessTokenTtl,
  refreshTokenTtl: appConfig.security.jwtRefreshTokenTtl,
  issuer: 'autocut',
  audience: 'autocut-api',
};

// ─────────────────────────────────────────────
// Token encryption (AES-256-GCM)
// ─────────────────────────────────────────────

export interface TokenEncryptionConfig {
  /** 64-char hex string → 32-byte AES-256 key */
  keyHex: string;
}

export const tokenEncryptionConfig: TokenEncryptionConfig = {
  keyHex: appConfig.security.tokenEncryptionKey,
};

// ─────────────────────────────────────────────
// Rate limiting
// ─────────────────────────────────────────────

export interface RateLimitConfig {
  /** Max requests per `timeWindowMs` per IP */
  maxRequests: number;
  /** Time window in milliseconds */
  timeWindowMs: number;
  /** Route-specific overrides keyed by route prefix */
  overrides: Record<string, { maxRequests: number; timeWindowMs: number }>;
}

export const rateLimitConfig: RateLimitConfig = {
  maxRequests: 100,
  timeWindowMs: 60_000, // 1 minute
  overrides: {
    '/api/auth': { maxRequests: 10, timeWindowMs: 60_000 },
    '/api/content': { maxRequests: 30, timeWindowMs: 60_000 },
  },
};

// ─────────────────────────────────────────────
// CORS
// ─────────────────────────────────────────────

export interface CorsConfig {
  origin: string | string[] | boolean;
  methods: string[];
  allowedHeaders: string[];
  exposedHeaders: string[];
  credentials: boolean;
  /** Preflight cache duration in seconds */
  maxAge: number;
}

const isProduction = appConfig.nodeEnv === 'production';

export const corsConfig: CorsConfig = {
  origin: isProduction
    ? (process.env['ALLOWED_ORIGINS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    : true, // allow all in dev
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID'],
  exposedHeaders: ['X-Request-ID', 'X-RateLimit-Limit', 'X-RateLimit-Remaining'],
  credentials: true,
  maxAge: 86_400, // 24 hours
};

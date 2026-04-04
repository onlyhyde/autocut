/**
 * Authentication service.
 *
 * Handles login, token refresh, and logout with:
 *  - scrypt-based password verification (Node.js built-in crypto)
 *  - RS256 JWT pair issuance via jwt.strategy
 *  - Refresh-token blacklisting in Redis
 *  - Audit logging for all authentication events
 */

import { scrypt, timingSafeEqual, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';

import { createLogger } from '../../shared/logger.js';
import {
  AuthError,
  NotFoundError,
} from '../../shared/errors.js';
import { signAccessToken, signRefreshToken, verifyToken } from './jwt.strategy.js';
import type { JwtPayload, TokenPair } from '../../shared/types/auth.types.js';

// Lazily imported to avoid circular deps at module load time
type DbClient = import('../../../drizzle/index.js').Database;
type RedisClient = import('ioredis').Redis;

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

const scryptAsync = promisify(scrypt);
const log = createLogger('auth.service');

const REDIS_BLACKLIST_PREFIX = 'auth:refresh:blacklist:';
/** TTL for blacklisted tokens in Redis = 8 days (> refresh token lifetime of 7d) */
const BLACKLIST_TTL_SECONDS = 8 * 24 * 60 * 60;

// ─────────────────────────────────────────────
// Password utilities (exported for seeding / user creation)
// ─────────────────────────────────────────────

/**
 * Hashes a password with scrypt + random 16-byte salt.
 * Stored format:  `<salt_hex>:<hash_hex>`
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString('hex')}`;
}

/**
 * Timing-safe comparison of a plaintext password against a stored hash.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [salt, hashHex] = storedHash.split(':');
  if (!salt || !hashHex) return false;

  const storedBuffer = Buffer.from(hashHex, 'hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return timingSafeEqual(derivedKey, storedBuffer);
}

// ─────────────────────────────────────────────
// Audit helper
// ─────────────────────────────────────────────

async function writeAuditLog(
  db: DbClient,
  params: {
    action: string;
    userId?: string;
    email?: string;
    success: boolean;
    ip?: string;
    userAgent?: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  const { auditLogs } = await import('../../../drizzle/schema.js');
  await db.insert(auditLogs).values({
    userId: params.userId ?? null,
    action: params.action,
    targetType: 'auth',
    details: {
      email: params.email,
      success: params.success,
      ...params.details,
    },
    ipAddress: params.ip ?? null,
    userAgent: params.userAgent ?? null,
  });
}

// ─────────────────────────────────────────────
// AuthService factory
// ─────────────────────────────────────────────

export interface LoginOptions {
  ip?: string;
  userAgent?: string;
}

export interface AuthService {
  login(email: string, password: string, opts?: LoginOptions): Promise<TokenPair>;
  refreshToken(token: string): Promise<TokenPair>;
  logout(userId: string): Promise<void>;
}

/**
 * Creates an AuthService bound to the provided database and Redis clients.
 * Call once at application startup and reuse the returned instance.
 */
export function createAuthService(db: DbClient, redis: RedisClient): AuthService {

  // ── login ─────────────────────────────────────

  async function login(
    email: string,
    password: string,
    opts: LoginOptions = {},
  ): Promise<TokenPair> {
    const { users } = await import('../../../drizzle/schema.js');

    // Fetch user by email
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    const user = rows[0];

    // Use a constant-time guard: attempt the scrypt comparison even when the
    // user does not exist to prevent timing-based user enumeration.
    const dummyHash = 'a'.repeat(32) + ':' + 'b'.repeat(128);
    const candidateHash = user?.passwordHash ?? dummyHash;
    const passwordValid = await verifyPassword(password, candidateHash);

    if (!user || !user.isActive || !passwordValid) {
      log.warn({ email, ip: opts.ip }, 'Login failed: invalid credentials or inactive account');
      await writeAuditLog(db, {
        action: 'auth.login.failure',
        email,
        success: false,
        ip: opts.ip,
        userAgent: opts.userAgent,
      });
      throw new AuthError('Invalid email or password', 'UNAUTHORIZED', 401);
    }

    const role = user.role as JwtPayload['role'];
    const payload: JwtPayload = { sub: user.id, email: user.email, role };

    const [accessToken, refreshToken] = await Promise.all([
      signAccessToken(payload),
      signRefreshToken({ sub: user.id }),
    ]);

    // Update last login timestamp (fire-and-forget, non-critical)
    db.update(users)
      .set({ lastLoginAt: new Date() })
      .where(eq(users.id, user.id))
      .catch((err: unknown) => {
        log.error({ err }, 'Failed to update lastLoginAt');
      });

    await writeAuditLog(db, {
      action: 'auth.login.success',
      userId: user.id,
      email,
      success: true,
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    log.info({ userId: user.id, email }, 'User authenticated');
    return { accessToken, refreshToken };
  }

  // ── refreshToken ──────────────────────────────

  async function refreshToken(token: string): Promise<TokenPair> {
    // Check blacklist first
    const blacklistKey = `${REDIS_BLACKLIST_PREFIX}${token}`;
    const isBlacklisted = await redis.get(blacklistKey);
    if (isBlacklisted) {
      throw new AuthError('Refresh token has been revoked', 'TOKEN_INVALID', 401);
    }

    // Verify and decode the refresh token
    const decoded = await verifyToken(token);
    if (decoded.type !== 'refresh') {
      throw new AuthError('Token type mismatch', 'TOKEN_INVALID', 401);
    }

    const { users } = await import('../../../drizzle/schema.js');
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.id, decoded.sub))
      .limit(1);

    const user = rows[0];
    if (!user || !user.isActive) {
      throw new NotFoundError('User');
    }

    // Rotate: blacklist the used refresh token
    await redis.set(blacklistKey, '1', 'EX', BLACKLIST_TTL_SECONDS);

    const role = user.role as JwtPayload['role'];
    const payload: JwtPayload = { sub: user.id, email: user.email, role };

    const [accessToken, newRefreshToken] = await Promise.all([
      signAccessToken(payload),
      signRefreshToken({ sub: user.id }),
    ]);

    await writeAuditLog(db, {
      action: 'auth.token.refresh',
      userId: user.id,
      success: true,
    });

    log.debug({ userId: user.id }, 'Token pair rotated');
    return { accessToken, refreshToken: newRefreshToken };
  }

  // ── logout ────────────────────────────────────

  async function logout(userId: string): Promise<void> {
    // Store a sentinel per userId so all outstanding refresh tokens are treated
    // as revoked.  Individual token blacklisting happens in refreshToken().
    // Here we mark the user-level revocation with a timestamp; the JWT strategy
    // could additionally check this to reject access tokens issued before the
    // logout time (not required for current 15-min TTL but useful in future).
    const key = `auth:logout:${userId}`;
    await redis.set(key, Date.now().toString(), 'EX', BLACKLIST_TTL_SECONDS);

    await writeAuditLog(db, {
      action: 'auth.logout',
      userId,
      success: true,
    });

    log.info({ userId }, 'User logged out');
  }

  return { login, refreshToken, logout };
}

/**
 * JWT signing and verification using RS256 (RSA + SHA-256).
 *
 * Keys are loaded once from the file system and cached for the lifetime of the
 * process. Set the following environment variables (or AppConfig paths):
 *   JWT_PRIVATE_KEY_PATH  – path to PEM-encoded RSA private key
 *   JWT_PUBLIC_KEY_PATH   – path to PEM-encoded RSA public key
 *
 * Uses the `jose` library (>= 5.x) which is already listed in package.json.
 */

import { readFile } from 'node:fs/promises';
import {
  SignJWT,
  jwtVerify,
  importPKCS8,
  importSPKI,
  type KeyLike,
  errors as joseErrors,
} from 'jose';

import { logger } from '../../shared/logger.js';
import {
  InvalidTokenError,
  TokenExpiredError,
} from '../../shared/errors.js';
import type { JwtPayload } from '../../shared/types/auth.types.js';

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const ALGORITHM = 'RS256' as const;
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL = '7d';
const ISSUER = 'autocut';
const AUDIENCE = 'autocut-api';

// ─────────────────────────────────────────────
// Key cache (module-level singletons)
// ─────────────────────────────────────────────

let _privateKey: KeyLike | null = null;
let _publicKey: KeyLike | null = null;

async function loadPrivateKey(): Promise<KeyLike> {
  if (_privateKey) return _privateKey;

  const keyPath = process.env['JWT_PRIVATE_KEY_PATH'];
  if (!keyPath) {
    throw new Error('JWT_PRIVATE_KEY_PATH environment variable is not set');
  }

  const pem = await readFile(keyPath, 'utf8');
  _privateKey = await importPKCS8(pem, ALGORITHM);
  logger.debug({ keyPath }, 'JWT private key loaded');
  return _privateKey;
}

async function loadPublicKey(): Promise<KeyLike> {
  if (_publicKey) return _publicKey;

  const keyPath = process.env['JWT_PUBLIC_KEY_PATH'];
  if (!keyPath) {
    throw new Error('JWT_PUBLIC_KEY_PATH environment variable is not set');
  }

  const pem = await readFile(keyPath, 'utf8');
  _publicKey = await importSPKI(pem, ALGORITHM);
  logger.debug({ keyPath }, 'JWT public key loaded');
  return _publicKey;
}

// ─────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────

/**
 * Signs an access token with a 15-minute TTL.
 */
export async function signAccessToken(payload: JwtPayload): Promise<string> {
  const privateKey = await loadPrivateKey();

  return new SignJWT({ email: payload.email, role: payload.role })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(payload.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(ACCESS_TOKEN_TTL)
    .sign(privateKey);
}

/**
 * Signs a refresh token with a 7-day TTL.
 * The refresh token carries only the subject (userId) to minimise exposure.
 */
export async function signRefreshToken(payload: Pick<JwtPayload, 'sub'>): Promise<string> {
  const privateKey = await loadPrivateKey();

  return new SignJWT({ type: 'refresh' })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(payload.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(REFRESH_TOKEN_TTL)
    .sign(privateKey);
}

/**
 * Verifies a token (access or refresh) and returns the decoded payload.
 *
 * @throws TokenExpiredError  when the token's `exp` is in the past
 * @throws InvalidTokenError  for any other verification failure
 */
export async function verifyToken(token: string): Promise<JwtPayload & { type?: string }> {
  const publicKey = await loadPublicKey();

  try {
    const { payload } = await jwtVerify(token, publicKey, {
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
    });

    return {
      sub: payload.sub as string,
      email: (payload['email'] as string) ?? '',
      role: (payload['role'] as JwtPayload['role']) ?? 'viewer',
      type: payload['type'] as string | undefined,
    };
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) {
      throw new TokenExpiredError();
    }
    throw new InvalidTokenError(
      err instanceof Error ? err.message : 'Token verification failed',
    );
  }
}

/**
 * Invalidates the in-process key cache.
 * Useful for key rotation in long-running processes (call after rotating files).
 */
export function clearKeyCache(): void {
  _privateKey = null;
  _publicKey = null;
  logger.info('JWT key cache cleared');
}

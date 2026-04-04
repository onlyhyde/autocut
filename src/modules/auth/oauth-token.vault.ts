/**
 * OAuth Token Vault
 *
 * Stores and retrieves per-platform OAuth tokens with AES-256-GCM encryption.
 * All read/write operations are appended to the audit_logs table.
 *
 * Encryption is delegated to src/shared/crypto.ts which implements the
 * `<iv_hex>:<authTag_hex>:<ciphertext_hex>` wire format.
 *
 * Platform-token refresh is pluggable: supply a `refreshFn` per platform when
 * constructing the vault.  The vault handles expiry detection and DB update.
 */

import { eq, and } from 'drizzle-orm';
import { createLogger } from '../../shared/logger.js';
import { NotFoundError, AuthError } from '../../shared/errors.js';
import { encrypt, decrypt } from '../../shared/crypto.js';
import type { SupportedPlatform } from '../../shared/types/platform.types.js';

type DbClient = import('../../../drizzle/index.js').Database;

const log = createLogger('oauth-token.vault');

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface PlainToken {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

/**
 * Called by the vault when `refreshPlatformToken` detects expiry.
 * The implementation is responsible for calling the platform's token endpoint.
 */
export type PlatformRefreshFn = (
  platform: SupportedPlatform,
  accountName: string,
  currentRefreshToken: string,
) => Promise<PlainToken>;

export interface OAuthTokenVault {
  storeToken(
    platform: SupportedPlatform,
    accountName: string,
    accessToken: string,
    refreshToken: string | null,
    expiresAt: Date | null,
  ): Promise<void>;

  getToken(
    platform: SupportedPlatform,
    accountName: string,
  ): Promise<PlainToken>;

  refreshPlatformToken(
    platform: SupportedPlatform,
    accountName: string,
  ): Promise<PlainToken>;
}

// ─────────────────────────────────────────────
// Vault factory
// ─────────────────────────────────────────────

export function createOAuthTokenVault(
  db: DbClient,
  /** 64-character hex key from TOKEN_ENCRYPTION_KEY env var */
  encryptionKeyHex: string,
  /** Optional per-platform refresh implementations */
  refreshFns: Partial<Record<SupportedPlatform, PlatformRefreshFn>> = {},
): OAuthTokenVault {

  // ── audit helper ──────────────────────────────

  async function audit(params: {
    action: string;
    platform: string;
    accountName: string;
    success: boolean;
    error?: string;
  }): Promise<void> {
    const { auditLogs } = await import('../../../drizzle/schema.js');
    await db
      .insert(auditLogs)
      .values({
        action: params.action,
        targetType: 'platform_token',
        details: {
          platform: params.platform,
          accountName: params.accountName,
          success: params.success,
          ...(params.error ? { error: params.error } : {}),
        },
      })
      .catch((err: unknown) => {
        // Audit failures must not break the main flow
        log.error({ err }, 'Failed to write audit log entry');
      });
  }

  // ── storeToken ────────────────────────────────

  async function storeToken(
    platform: SupportedPlatform,
    accountName: string,
    accessToken: string,
    refreshToken: string | null,
    expiresAt: Date | null,
  ): Promise<void> {
    const { platformTokens } = await import('../../../drizzle/schema.js');

    const encryptedAccess = encrypt(accessToken, encryptionKeyHex);
    const encryptedRefresh = refreshToken ? encrypt(refreshToken, encryptionKeyHex) : null;

    // Upsert: update if the (platform, accountName) pair already exists
    await db
      .insert(platformTokens)
      .values({
        platform,
        accountName,
        accessTokenEnc: encryptedAccess,
        refreshTokenEnc: encryptedRefresh ?? undefined,
        tokenExpiresAt: expiresAt ?? undefined,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [platformTokens.platform, platformTokens.accountName],
        set: {
          accessTokenEnc: encryptedAccess,
          refreshTokenEnc: encryptedRefresh ?? undefined,
          tokenExpiresAt: expiresAt ?? undefined,
          updatedAt: new Date(),
        },
      });

    await audit({ action: 'token.store', platform, accountName, success: true });
    log.info({ platform, accountName }, 'Platform token stored');
  }

  // ── getToken ──────────────────────────────────

  async function getToken(
    platform: SupportedPlatform,
    accountName: string,
  ): Promise<PlainToken> {
    const { platformTokens } = await import('../../../drizzle/schema.js');

    const rows = await db
      .select()
      .from(platformTokens)
      .where(
        and(
          eq(platformTokens.platform, platform),
          eq(platformTokens.accountName, accountName),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (!row) {
      await audit({ action: 'token.retrieve', platform, accountName, success: false, error: 'NOT_FOUND' });
      throw new NotFoundError(`Platform token for ${platform}/${accountName}`);
    }

    let accessToken: string;
    let refreshToken: string | null = null;

    try {
      accessToken = decrypt(row.accessTokenEnc, encryptionKeyHex);
      if (row.refreshTokenEnc) {
        refreshToken = decrypt(row.refreshTokenEnc, encryptionKeyHex);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'decryption failed';
      log.error({ platform, accountName, err }, 'Token decryption failed');
      await audit({ action: 'token.retrieve', platform, accountName, success: false, error: msg });
      throw new AuthError('Token decryption failed', 'UNAUTHORIZED', 401);
    }

    await audit({ action: 'token.retrieve', platform, accountName, success: true });

    return {
      accessToken,
      refreshToken,
      expiresAt: row.tokenExpiresAt ?? null,
    };
  }

  // ── refreshPlatformToken ──────────────────────

  async function refreshPlatformToken(
    platform: SupportedPlatform,
    accountName: string,
  ): Promise<PlainToken> {
    const current = await getToken(platform, accountName);

    // Check if the token is still valid (with 60-second buffer)
    const BUFFER_MS = 60_000;
    if (current.expiresAt && current.expiresAt.getTime() - Date.now() > BUFFER_MS) {
      log.debug({ platform, accountName }, 'Token still valid, skipping refresh');
      return current;
    }

    if (!current.refreshToken) {
      throw new AuthError(
        `No refresh token available for ${platform}/${accountName}`,
        'UNAUTHORIZED',
        401,
      );
    }

    const refreshFn = refreshFns[platform];
    if (!refreshFn) {
      throw new AuthError(
        `No refresh function registered for platform: ${platform}`,
        'UNAUTHORIZED',
        401,
      );
    }

    log.info({ platform, accountName }, 'Refreshing platform token');
    let newToken: PlainToken;

    try {
      newToken = await refreshFn(platform, accountName, current.refreshToken);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'refresh failed';
      log.error({ platform, accountName, err }, 'Platform token refresh failed');
      await audit({ action: 'token.refresh', platform, accountName, success: false, error: msg });
      throw err;
    }

    await storeToken(
      platform,
      accountName,
      newToken.accessToken,
      newToken.refreshToken,
      newToken.expiresAt,
    );

    await audit({ action: 'token.refresh', platform, accountName, success: true });
    log.info({ platform, accountName }, 'Platform token refreshed and stored');

    return newToken;
  }

  return { storeToken, getToken, refreshPlatformToken };
}

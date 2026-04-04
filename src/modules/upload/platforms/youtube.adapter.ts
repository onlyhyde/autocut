/**
 * YouTube Shorts Upload Adapter
 *
 * Uploads a video to YouTube using the Data API v3 (googleapis npm package).
 * Designed specifically for YouTube Shorts:
 *   - Vertical aspect ratio (9:16)
 *   - Duration ≤ 60 seconds
 *   - YouTube auto-classifies as Shorts when both conditions are met
 *
 * Quota cost: ~1600 units per upload (videos.insert with upload)
 * Upload method: resumable multipart (supports large files)
 *
 * OAuth: access token retrieved from OAuthTokenVault, auto-refreshed if expired.
 */

import { google } from 'googleapis';
import { Storage } from '@google-cloud/storage';
import { createLogger } from '../../../shared/logger.js';
import { PlatformError, RateLimitError } from '../../../shared/errors.js';
import type { PlatformUploadResult } from '../../../shared/types/index.js';
import { appConfig } from '../../../config/index.js';
import { db } from '../../../../drizzle/index.js';
import { createOAuthTokenVault } from '../../auth/oauth-token.vault.js';

const log = createLogger('youtube.adapter');

// ─────────────────────────────────────────────────────────────────────────────
// Input params
// ─────────────────────────────────────────────────────────────────────────────

export interface YouTubeUploadParams {
  /** GCS URI of the video file (gs://bucket/path/to/video.mp4) */
  gcsUri: string;
  title: string;
  description: string;
  tags: string[];
  locale: string;
  /** ISO-8601 publish time; undefined = public immediately */
  scheduledAt?: string;
  /** Used as the account name key in the vault */
  contentId: string;
  /** YouTube category ID. Default: 22 (People & Blogs) */
  categoryId?: string;
  /** Account identifier stored in the vault; defaults to 'default' */
  accountName?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Error mapping
// ─────────────────────────────────────────────────────────────────────────────

interface GoogleApiError {
  code?: number;
  errors?: Array<{ reason?: string; message?: string }>;
  message?: string;
}

function mapYouTubeError(err: unknown): never {
  const apiErr = err as GoogleApiError;
  const status = apiErr.code;
  const reason = apiErr.errors?.[0]?.reason ?? '';
  const message = apiErr.errors?.[0]?.message ?? apiErr.message ?? 'Unknown YouTube error';

  if (status === 403 && (reason === 'quotaExceeded' || reason === 'forbidden')) {
    // YouTube quota resets at midnight Pacific Time (~86400 s)
    throw new RateLimitError(3_600);
  }

  if (status === 400 && reason === 'invalidVideoId') {
    throw new PlatformError(`YouTube rejected the video: ${message}`, 'youtube', {
      platformCode: status,
      platformMessage: message,
    });
  }

  throw new PlatformError(
    `YouTube upload failed: ${message}`,
    'youtube',
    { platformCode: status, platformMessage: message },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GCS → readable stream helper
// ─────────────────────────────────────────────────────────────────────────────

function gcsUriToStream(gcsUri: string): NodeJS.ReadableStream {
  // gs://bucket-name/path/to/file.mp4
  const withoutScheme = gcsUri.replace(/^gs:\/\//, '');
  const slashIdx = withoutScheme.indexOf('/');
  const bucketName = withoutScheme.slice(0, slashIdx);
  const filePath = withoutScheme.slice(slashIdx + 1);

  const storage = new Storage();
  return storage.bucket(bucketName).file(filePath).createReadStream();
}

// ─────────────────────────────────────────────────────────────────────────────
// OAuth client factory
// ─────────────────────────────────────────────────────────────────────────────

async function getOAuthClient(accountName: string) {
  const { clientId, clientSecret, redirectUri } = appConfig.platforms.youtube;

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

  const vault = createOAuthTokenVault(db, appConfig.security.tokenEncryptionKey);
  const token = await vault.refreshPlatformToken('youtube', accountName);

  oauth2Client.setCredentials({
    access_token: token.accessToken,
    refresh_token: token.refreshToken ?? undefined,
    expiry_date: token.expiresAt?.getTime(),
  });

  // Wire vault token storage into OAuth2 auto-refresh
  oauth2Client.on('tokens', async (tokens) => {
    if (tokens.access_token) {
      await vault.storeToken(
        'youtube',
        accountName,
        tokens.access_token,
        tokens.refresh_token ?? token.refreshToken ?? null,
        tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      );
    }
  });

  return oauth2Client;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main upload function
// ─────────────────────────────────────────────────────────────────────────────

export async function uploadToYouTube(
  params: YouTubeUploadParams,
): Promise<PlatformUploadResult> {
  const accountName = params.accountName ?? 'default';

  log.info(
    { contentId: params.contentId, accountName, title: params.title },
    'Starting YouTube upload',
  );

  const auth = await getOAuthClient(accountName);
  const youtube = google.youtube({ version: 'v3', auth });

  // Determine privacy status
  const privacyStatus: 'public' | 'private' | 'unlisted' = params.scheduledAt
    ? 'private'   // Scheduled uploads must start as private
    : 'public';

  const requestBody: Record<string, unknown> = {
    snippet: {
      title: params.title.slice(0, 100),          // YouTube title limit: 100 chars
      description: params.description.slice(0, 5000), // description limit: 5000 chars
      tags: params.tags.slice(0, 500),             // max 500 tags
      categoryId: params.categoryId ?? '22',
      defaultLanguage: params.locale.split('-')[0] ?? 'en',
      defaultAudioLanguage: params.locale.split('-')[0] ?? 'en',
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: false,
      ...(params.scheduledAt
        ? { publishAt: new Date(params.scheduledAt).toISOString() }
        : {}),
    },
  };

  const videoStream = gcsUriToStream(params.gcsUri);

  try {
    const response = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody,
      media: {
        mimeType: 'video/mp4',
        body: videoStream,
      },
    });

    const videoId = response.data.id;
    if (!videoId) {
      throw new PlatformError(
        'YouTube upload succeeded but returned no video ID',
        'youtube',
      );
    }

    const platformUrl = `https://www.youtube.com/shorts/${videoId}`;

    log.info(
      { contentId: params.contentId, videoId, platformUrl },
      'YouTube upload completed',
    );

    return {
      platform: 'youtube',
      platformVideoId: videoId,
      platformUrl,
      publishedAt: new Date(),
    };
  } catch (err) {
    // Only map non-AppError errors (AppErrors are already typed correctly)
    if (
      err instanceof PlatformError ||
      err instanceof RateLimitError
    ) {
      throw err;
    }
    // mapYouTubeError always throws (return type: never)
    return mapYouTubeError(err);
  }
}

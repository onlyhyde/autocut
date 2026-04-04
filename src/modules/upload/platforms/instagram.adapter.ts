/**
 * Instagram Reels Upload Adapter
 *
 * Uploads a video as an Instagram Reel using the Graph API two-step flow:
 *
 *   1. POST /{ig-user-id}/media
 *      with media_type=REELS and a signed GCS URL
 *      → Returns a container creation_id
 *
 *   2. Poll GET /{creation_id}?fields=status_code
 *      until status_code is FINISHED (or ERROR/EXPIRED)
 *
 *   3. POST /{ig-user-id}/media_publish
 *      with creation_id → Video goes live
 *
 * A signed GCS URL (with configurable expiry) is generated so Instagram's
 * servers can pull the video from GCS without requiring the file to be
 * transferred through our backend.
 *
 * Reference: https://developers.facebook.com/docs/instagram-api/guides/reels-publishing
 */

import { Storage } from '@google-cloud/storage';
import { createLogger } from '../../../shared/logger.js';
import { PlatformError, RateLimitError } from '../../../shared/errors.js';
import type { PlatformUploadResult } from '../../../shared/types/index.js';
import { appConfig } from '../../../config/index.js';
import { db } from '../../../../drizzle/index.js';
import { createOAuthTokenVault } from '../../auth/oauth-token.vault.js';

const log = createLogger('instagram.adapter');

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

// ─────────────────────────────────────────────────────────────────────────────
// Input params
// ─────────────────────────────────────────────────────────────────────────────

export interface InstagramUploadParams {
  gcsUri: string;
  caption: string;
  tags: string[];
  locale: string;
  contentId: string;
  accountName?: string;
  /** Override the IG business account ID; otherwise resolved from vault metadata */
  igUserId?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Graph API response shapes
// ─────────────────────────────────────────────────────────────────────────────

interface GraphCreateMediaResponse {
  id?: string;
  error?: {
    message: string;
    type: string;
    code: number;
    fbtrace_id: string;
  };
}

interface GraphMediaStatusResponse {
  status_code?: string;
  id?: string;
  error?: {
    message: string;
    code: number;
  };
}

interface GraphPublishResponse {
  id?: string;
  error?: {
    message: string;
    code: number;
  };
}

interface GraphMeResponse {
  id: string;
  instagram_business_account?: { id: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Error mapping
// ─────────────────────────────────────────────────────────────────────────────

function mapInstagramError(code: number, message: string): never {
  // Reference: https://developers.facebook.com/docs/graph-api/guides/error-handling
  if (code === 4 || code === 17 || code === 613) {
    // Too many calls / rate limit / call volume cap
    throw new RateLimitError(3_600);
  }

  if (code === 190 || code === 102) {
    // Access token expired or invalid
    throw new PlatformError(
      `Instagram access token invalid: ${message}`,
      'instagram',
      { platformCode: code, platformMessage: message },
    );
  }

  if (code === 10 || code === 200) {
    // Permission not granted
    throw new PlatformError(
      `Instagram permission denied: ${message}`,
      'instagram',
      { platformCode: code, platformMessage: message },
    );
  }

  throw new PlatformError(
    `Instagram Graph API error [${code}]: ${message}`,
    'instagram',
    { platformCode: code, platformMessage: message },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Token retrieval
// ─────────────────────────────────────────────────────────────────────────────

async function getAccessToken(accountName: string): Promise<string> {
  const vault = createOAuthTokenVault(db, appConfig.security.tokenEncryptionKey);
  const token = await vault.refreshPlatformToken('instagram', accountName);
  return token.accessToken;
}

// ─────────────────────────────────────────────────────────────────────────────
// Business account ID resolution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolves the Instagram Business Account ID associated with the access token.
 * Instagram Graph API requires the ig-user-id (not the Facebook page ID) for media ops.
 */
async function resolveIgUserId(accessToken: string): Promise<string> {
  const url = `${GRAPH_API_BASE}/me?fields=id,instagram_business_account&access_token=${accessToken}`;

  const response = await fetch(url);
  const json = (await response.json()) as GraphMeResponse;

  if (!response.ok) {
    const err = (json as unknown as { error?: { code: number; message: string } }).error;
    mapInstagramError(err?.code ?? response.status, err?.message ?? 'Failed to resolve IG user ID');
  }

  const igId = json.instagram_business_account?.id ?? json.id;
  if (!igId) {
    throw new PlatformError(
      'Could not resolve Instagram Business Account ID from access token',
      'instagram',
    );
  }

  return igId;
}

// ─────────────────────────────────────────────────────────────────────────────
// Signed GCS URL generation
// ─────────────────────────────────────────────────────────────────────────────

async function generateSignedUrl(gcsUri: string): Promise<string> {
  const withoutScheme = gcsUri.replace(/^gs:\/\//, '');
  const slashIdx = withoutScheme.indexOf('/');
  const bucketName = withoutScheme.slice(0, slashIdx);
  const filePath = withoutScheme.slice(slashIdx + 1);

  const storage = new Storage();
  const expiryMinutes = appConfig.gcp.gcsSignedUrlExpiryMinutes;

  const [signedUrl] = await storage
    .bucket(bucketName)
    .file(filePath)
    .getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + expiryMinutes * 60 * 1000,
    });

  log.debug({ gcsUri, expiryMinutes }, 'Generated signed GCS URL for Instagram');

  return signedUrl;
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 1: Create media container
// ─────────────────────────────────────────────────────────────────────────────

async function createMediaContainer(
  igUserId: string,
  accessToken: string,
  videoUrl: string,
  caption: string,
): Promise<string> {
  const url = `${GRAPH_API_BASE}/${igUserId}/media`;

  const params = new URLSearchParams({
    media_type: 'REELS',
    video_url: videoUrl,
    caption: caption.slice(0, 2200), // Instagram caption limit
    share_to_feed: 'true',
    access_token: accessToken,
  });

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const json = (await response.json()) as GraphCreateMediaResponse;

  if (!response.ok || json.error) {
    const code = json.error?.code ?? response.status;
    const message = json.error?.message ?? 'Media container creation failed';
    mapInstagramError(code, message);
  }

  if (!json.id) {
    throw new PlatformError(
      'Instagram media container creation returned no ID',
      'instagram',
    );
  }

  return json.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 2: Poll container status
// ─────────────────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 5_000;
const POLL_MAX_ATTEMPTS = 60; // 5 minutes total

async function waitForContainerReady(
  creationId: string,
  accessToken: string,
): Promise<void> {
  const url = `${GRAPH_API_BASE}/${creationId}?fields=status_code&access_token=${accessToken}`;

  for (let attempt = 1; attempt <= POLL_MAX_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

    const response = await fetch(url);
    const json = (await response.json()) as GraphMediaStatusResponse;

    if (!response.ok || json.error) {
      const code = json.error?.code ?? response.status;
      const message = json.error?.message ?? 'Status poll failed';
      mapInstagramError(code, message);
    }

    const statusCode = json.status_code;
    log.debug({ creationId, statusCode, attempt }, 'Instagram container status');

    if (statusCode === 'FINISHED') {
      return;
    }

    if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
      throw new PlatformError(
        `Instagram media container processing failed with status: ${statusCode}`,
        'instagram',
        { platformCode: statusCode, platformMessage: `Container ${creationId} ${statusCode}` },
      );
    }

    // IN_PROGRESS / PUBLISHED → keep polling
  }

  throw new PlatformError(
    `Instagram media container ${creationId} did not finish processing within ${(POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 60_000} minutes`,
    'instagram',
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 3: Publish media
// ─────────────────────────────────────────────────────────────────────────────

async function publishMedia(
  igUserId: string,
  accessToken: string,
  creationId: string,
): Promise<string> {
  const url = `${GRAPH_API_BASE}/${igUserId}/media_publish`;

  const params = new URLSearchParams({
    creation_id: creationId,
    access_token: accessToken,
  });

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const json = (await response.json()) as GraphPublishResponse;

  if (!response.ok || json.error) {
    const code = json.error?.code ?? response.status;
    const message = json.error?.message ?? 'Media publish failed';
    mapInstagramError(code, message);
  }

  if (!json.id) {
    throw new PlatformError(
      'Instagram media_publish returned no media ID',
      'instagram',
    );
  }

  return json.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main upload function
// ─────────────────────────────────────────────────────────────────────────────

export async function uploadToInstagram(
  params: InstagramUploadParams,
): Promise<PlatformUploadResult> {
  const accountName = params.accountName ?? 'default';

  log.info(
    { contentId: params.contentId, accountName },
    'Starting Instagram Reel upload',
  );

  const accessToken = await getAccessToken(accountName);

  // Resolve IG business account ID
  const igUserId =
    params.igUserId ?? (await resolveIgUserId(accessToken));

  log.debug({ igUserId }, 'Resolved Instagram Business Account ID');

  // Generate a signed URL so Instagram can pull the video from GCS
  const signedVideoUrl = await generateSignedUrl(params.gcsUri);

  // Build caption with hashtags
  const hashtags = params.tags.map((t) => `#${t.replace(/\s+/g, '')}`).join(' ');
  const fullCaption = `${params.caption}\n\n${hashtags}`.trim();

  // Step 1: Create media container
  const creationId = await createMediaContainer(
    igUserId,
    accessToken,
    signedVideoUrl,
    fullCaption,
  );

  log.debug({ creationId }, 'Instagram media container created');

  // Step 2: Poll until FINISHED
  await waitForContainerReady(creationId, accessToken);

  // Step 3: Publish
  const mediaId = await publishMedia(igUserId, accessToken, creationId);

  const platformUrl = `https://www.instagram.com/p/${mediaId}`;

  log.info(
    { contentId: params.contentId, mediaId, platformUrl },
    'Instagram Reel published',
  );

  return {
    platform: 'instagram',
    platformVideoId: mediaId,
    platformUrl,
    publishedAt: new Date(),
  };
}

/**
 * TikTok Upload Adapter
 *
 * Uploads a video to TikTok using the Content Posting API v2.
 *
 * Three-step protocol:
 *   1. POST /v2/post/publish/inbox/video/init/
 *      → Receive upload_url and publish_id
 *   2. PUT <upload_url> in chunks (4 MB default)
 *      → Upload the raw video bytes
 *   3. POST /v2/post/publish/video/
 *      → Publish with metadata (title, privacy, etc.)
 *
 * Reference: https://developers.tiktok.com/doc/content-posting-api-get-started
 */

import { createReadStream, statSync } from 'node:fs';
import { writeFile, unlink, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Storage } from '@google-cloud/storage';
import { createLogger } from '../../../shared/logger.js';
import { PlatformError, RateLimitError } from '../../../shared/errors.js';
import type { PlatformUploadResult } from '../../../shared/types/index.js';
import { appConfig } from '../../../config/index.js';
import { db } from '../../../../drizzle/index.js';
import { createOAuthTokenVault } from '../../auth/oauth-token.vault.js';

const log = createLogger('tiktok.adapter');

const TIKTOK_API_BASE = 'https://open.tiktokapis.com';
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB

// ─────────────────────────────────────────────────────────────────────────────
// Input params
// ─────────────────────────────────────────────────────────────────────────────

export interface TikTokUploadParams {
  gcsUri: string;
  title: string;
  description: string;
  tags: string[];
  locale: string;
  scheduledAt?: string;
  contentId: string;
  accountName?: string;
  /** 'PUBLIC_TO_EVERYONE' | 'MUTUAL_FOLLOW_FRIENDS' | 'SELF_ONLY' */
  privacyLevel?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// TikTok API response shapes
// ─────────────────────────────────────────────────────────────────────────────

interface TikTokInitResponse {
  data: {
    publish_id: string;
    upload_url: string;
  };
  error: {
    code: string;
    message: string;
    log_id: string;
  };
}

interface TikTokPublishResponse {
  data: {
    publish_id: string;
  };
  error: {
    code: string;
    message: string;
    log_id: string;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Error mapping
// ─────────────────────────────────────────────────────────────────────────────

function mapTikTokError(code: string, message: string): never {
  const rateLimitCodes = new Set([
    'rate_limit_exceeded',
    'spam_risk_too_many_pending_share',
    'reach_cap_no_space',
  ]);

  if (rateLimitCodes.has(code)) {
    throw new RateLimitError(3_600);
  }

  const permanentCodes: Record<string, string> = {
    'invalid_param':            'Invalid upload parameters',
    'music_copyright_issue':    'Music copyright violation detected',
    'video_pull_failed':        'TikTok could not retrieve video',
    'user_privacy_settings':    'User privacy settings prevent upload',
    'not_found':                'TikTok resource not found',
    'unauthorized':             'TikTok OAuth token invalid or expired',
  };

  throw new PlatformError(
    `TikTok upload error [${code}]: ${permanentCodes[code] ?? message}`,
    'tiktok',
    { platformCode: code, platformMessage: message },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Token retrieval
// ─────────────────────────────────────────────────────────────────────────────

async function getAccessToken(accountName: string): Promise<string> {
  const vault = createOAuthTokenVault(db, appConfig.security.tokenEncryptionKey);
  const token = await vault.refreshPlatformToken('tiktok', accountName);
  return token.accessToken;
}

// ─────────────────────────────────────────────────────────────────────────────
// GCS → local temp file download
// ─────────────────────────────────────────────────────────────────────────────

async function downloadGcsToTemp(gcsUri: string): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const withoutScheme = gcsUri.replace(/^gs:\/\//, '');
  const slashIdx = withoutScheme.indexOf('/');
  const bucketName = withoutScheme.slice(0, slashIdx);
  const filePath = withoutScheme.slice(slashIdx + 1);

  const storage = new Storage();
  const tmpDir = await mkdtemp(join(tmpdir(), 'autocut-tiktok-'));
  const localPath = join(tmpDir, 'video.mp4');

  await storage.bucket(bucketName).file(filePath).download({ destination: localPath });

  log.debug({ gcsUri, localPath }, 'Downloaded GCS file to temp');

  return {
    filePath: localPath,
    cleanup: async () => {
      await unlink(localPath).catch(() => {});
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 1: Init upload
// ─────────────────────────────────────────────────────────────────────────────

async function initUpload(
  accessToken: string,
  videoSizeBytes: number,
  chunkSize: number,
  totalChunks: number,
): Promise<{ publishId: string; uploadUrl: string }> {
  const url = `${TIKTOK_API_BASE}/v2/post/publish/inbox/video/init/`;

  const body = {
    source_info: {
      source: 'FILE_UPLOAD',
      video_size: videoSizeBytes,
      chunk_size: chunkSize,
      total_chunk_count: totalChunks,
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(body),
  });

  const json = (await response.json()) as TikTokInitResponse;

  if (!response.ok || json.error?.code !== 'ok') {
    const code = json.error?.code ?? `http_${response.status}`;
    const message = json.error?.message ?? 'Init upload failed';
    mapTikTokError(code, message);
  }

  return {
    publishId: json.data.publish_id,
    uploadUrl: json.data.upload_url,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 2: Upload chunks
// ─────────────────────────────────────────────────────────────────────────────

async function uploadChunks(
  uploadUrl: string,
  filePath: string,
  videoSizeBytes: number,
  chunkSize: number,
  totalChunks: number,
): Promise<void> {
  const fileBuffer = await import('node:fs/promises').then((fs) =>
    fs.readFile(filePath),
  );

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, videoSizeBytes);
    const chunk = fileBuffer.slice(start, end);

    const response = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end - 1}/${videoSizeBytes}`,
        'Content-Length': String(chunk.length),
      },
      body: chunk,
    });

    if (!response.ok && response.status !== 206) {
      throw new PlatformError(
        `TikTok chunk upload failed at chunk ${i}: HTTP ${response.status}`,
        'tiktok',
        { platformCode: response.status, platformMessage: response.statusText },
      );
    }

    log.debug({ chunk: i + 1, totalChunks }, 'TikTok chunk uploaded');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 3: Publish
// ─────────────────────────────────────────────────────────────────────────────

async function publishVideo(
  accessToken: string,
  publishId: string,
  params: TikTokUploadParams,
): Promise<string> {
  const url = `${TIKTOK_API_BASE}/v2/post/publish/video/`;

  // Build caption: TikTok uses caption for both title and hashtags
  const hashtags = params.tags.map((t) => `#${t.replace(/\s+/g, '')}`).join(' ');
  const caption = `${params.title} ${hashtags}`.slice(0, 2200); // TikTok caption limit

  const body: Record<string, unknown> = {
    publish_id: publishId,
    post_info: {
      title: params.title.slice(0, 150),
      privacy_level: params.privacyLevel ?? 'PUBLIC_TO_EVERYONE',
      disable_duet: false,
      disable_comment: false,
      disable_stitch: false,
      video_cover_timestamp_ms: 1000,
    },
    source_info: {
      source: 'FILE_UPLOAD',
    },
  };

  if (params.scheduledAt) {
    const scheduleTs = Math.floor(new Date(params.scheduledAt).getTime() / 1000);
    (body['post_info'] as Record<string, unknown>)['auto_add_music'] = false;
    body['schedule_time'] = scheduleTs;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(body),
  });

  const json = (await response.json()) as TikTokPublishResponse;

  if (!response.ok || json.error?.code !== 'ok') {
    const code = json.error?.code ?? `http_${response.status}`;
    const message = json.error?.message ?? 'Publish failed';
    mapTikTokError(code, message);
  }

  return json.data.publish_id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main upload function
// ─────────────────────────────────────────────────────────────────────────────

export async function uploadToTikTok(
  params: TikTokUploadParams,
): Promise<PlatformUploadResult> {
  const accountName = params.accountName ?? 'default';

  log.info(
    { contentId: params.contentId, accountName },
    'Starting TikTok upload',
  );

  const accessToken = await getAccessToken(accountName);

  // Download video from GCS to a temp file (TikTok requires file upload, not a stream)
  const { filePath, cleanup } = await downloadGcsToTemp(params.gcsUri);

  try {
    const { size: videoSizeBytes } = statSync(filePath);
    const totalChunks = Math.ceil(videoSizeBytes / CHUNK_SIZE);

    log.debug(
      { videoSizeBytes, totalChunks, chunkSize: CHUNK_SIZE },
      'TikTok upload: file stats',
    );

    // Step 1: Init
    const { publishId, uploadUrl } = await initUpload(
      accessToken,
      videoSizeBytes,
      CHUNK_SIZE,
      totalChunks,
    );

    // Step 2: Upload chunks
    await uploadChunks(uploadUrl, filePath, videoSizeBytes, CHUNK_SIZE, totalChunks);

    // Step 3: Publish
    const finalPublishId = await publishVideo(accessToken, publishId, params);

    // TikTok does not return the video URL synchronously — it is only
    // available after the video passes moderation (typically seconds to minutes).
    // We use the publish_id as the platform video ID; the actual URL can be
    // retrieved via GET /v2/post/publish/status/fetch/ once processing completes.
    const platformUrl = `https://www.tiktok.com/@me/video/${finalPublishId}`;

    log.info(
      { contentId: params.contentId, publishId: finalPublishId },
      'TikTok upload completed',
    );

    return {
      platform: 'tiktok',
      platformVideoId: finalPublishId,
      platformUrl,
      publishedAt: new Date(),
    };
  } finally {
    await cleanup();
  }
}

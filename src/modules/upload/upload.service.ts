/**
 * Upload Service
 *
 * Orchestrates content uploads to social platforms.
 * Responsibilities:
 *   - Resolve content and localised content metadata from DB
 *   - Route to the appropriate platform adapter
 *   - Record the result in upload_records
 *   - Retry on transient errors (delegated to the adapter layer)
 */

import { createLogger } from '../../shared/logger.js';
import { NotFoundError, PlatformError } from '../../shared/errors.js';
import type { SupportedPlatform, PlatformUploadResult } from '../../shared/types/index.js';
import { contentRepository } from '../content/content.repository.js';
import { uploadToYouTube } from './platforms/youtube.adapter.js';
import { uploadToTikTok } from './platforms/tiktok.adapter.js';
import { uploadToInstagram } from './platforms/instagram.adapter.js';

const log = createLogger('upload.service');

// ─────────────────────────────────────────────────────────────────────────────
// Result type
// ─────────────────────────────────────────────────────────────────────────────

export interface UploadResult {
  contentId: string;
  localizedContentId: string;
  platform: SupportedPlatform;
  platformVideoId: string;
  platformUrl: string;
  publishedAt: Date;
}

// ─────────────────────────────────────────────────────────────────────────────
// Upload params resolved from DB
// ─────────────────────────────────────────────────────────────────────────────

interface ResolvedUploadParams {
  videoGcsUri: string;
  narrationAudioGcsUri: string;
  title: string;
  description: string;
  tags: string[];
  locale: string;
  scheduledAt?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: resolve upload params from DB rows
// ─────────────────────────────────────────────────────────────────────────────

async function resolveUploadParams(
  contentId: string,
  localizedContentId: string,
): Promise<ResolvedUploadParams> {
  const content = await contentRepository.findById(contentId);
  if (!content) {
    throw new NotFoundError('Content', contentId);
  }

  // The localised_contents row holds the locale-specific audio and subtitle URIs.
  // We derive the video GCS URI by convention: the video worker places the final
  // composed video at a known path relative to the content + locale.
  const { localizedContents } = await import('../../../drizzle/schema.js');
  const { db } = await import('../../../drizzle/index.js');
  const { eq } = await import('drizzle-orm');

  const lcRows = await db
    .select()
    .from(localizedContents)
    .where(eq(localizedContents.id, localizedContentId))
    .limit(1);

  const lc = lcRows[0];
  if (!lc) {
    throw new NotFoundError('LocalizedContent', localizedContentId);
  }

  const { appConfig } = await import('../../config/index.js');
  const videoGcsUri = `gs://${appConfig.gcp.gcsBucketName}/videos/${contentId}/${lc.locale}/final.mp4`;

  const title = content.script?.hook ?? `Video ${contentId}`;
  const description = content.script?.body?.join(' ') ?? '';
  const tags: string[] = [];

  return {
    videoGcsUri,
    narrationAudioGcsUri: lc.narrationAudioUrl ?? '',
    title,
    description,
    tags,
    locale: lc.locale,
    scheduledAt: undefined,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform router
// ─────────────────────────────────────────────────────────────────────────────

async function routeToAdapter(
  platform: SupportedPlatform,
  params: ResolvedUploadParams,
  contentId: string,
): Promise<PlatformUploadResult> {
  switch (platform) {
    case 'youtube':
      return uploadToYouTube({
        gcsUri: params.videoGcsUri,
        title: params.title,
        description: params.description,
        tags: params.tags,
        locale: params.locale,
        scheduledAt: params.scheduledAt,
        contentId,
      });

    case 'tiktok':
      return uploadToTikTok({
        gcsUri: params.videoGcsUri,
        title: params.title,
        description: params.description,
        tags: params.tags,
        locale: params.locale,
        scheduledAt: params.scheduledAt,
        contentId,
      });

    case 'instagram':
      return uploadToInstagram({
        gcsUri: params.videoGcsUri,
        caption: `${params.title}\n\n${params.description}`,
        tags: params.tags,
        locale: params.locale,
        contentId,
      });

    default: {
      const exhaustive: never = platform;
      throw new PlatformError(
        `Unsupported platform: ${String(exhaustive)}`,
        exhaustive,
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Uploads content to a single platform and records the result in the DB.
 *
 * @param contentId          - UUID of the content record
 * @param localizedContentId - UUID of the localised_contents row
 * @param platform           - Target social platform
 * @returns                  Upload result with platform video ID and URL
 */
export async function uploadContent(
  contentId: string,
  localizedContentId: string,
  platform: SupportedPlatform,
): Promise<UploadResult> {
  log.info({ contentId, localizedContentId, platform }, 'Upload started');

  const params = await resolveUploadParams(contentId, localizedContentId);

  let result: PlatformUploadResult;
  try {
    result = await routeToAdapter(platform, params, contentId);
  } catch (err) {
    log.error({ contentId, localizedContentId, platform, err }, 'Platform upload failed');
    throw err;
  }

  // Persist the successful upload record
  await contentRepository.recordUpload({
    contentId,
    localizedContentId,
    platform,
    platformVideoId: result.platformVideoId,
    platformUrl: result.platformUrl,
  });

  log.info(
    { contentId, localizedContentId, platform, platformVideoId: result.platformVideoId },
    'Upload recorded successfully',
  );

  return {
    contentId,
    localizedContentId,
    platform,
    platformVideoId: result.platformVideoId,
    platformUrl: result.platformUrl,
    publishedAt: result.publishedAt,
  };
}

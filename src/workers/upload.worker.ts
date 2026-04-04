/**
 * Upload worker.
 *
 * Consumes jobs from the 'upload' queue. Each job routes to a platform-specific
 * uploader (YouTube, TikTok, or Instagram), respects per-platform rate limits,
 * and writes an upload_record row.
 *
 * Dead-letter behaviour:
 *   Jobs that exhaust all retry attempts are moved to the BullMQ failed set.
 *   A separate DLQ processor (not in this file) can be wired to inspect them
 *   and page on-call staff or trigger manual review.
 *
 * State machine transitions:
 *   ready → publishing        (job start)
 *   publishing → published    (success)
 *   publishing → failed       (exhausted retries)
 */

import { Worker } from 'bullmq';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';

import { createLogger } from '../shared/logger.js';
import {
  AppError,
  PlatformError,
  RateLimitError,
  isOperationalError,
} from '../shared/errors.js';
import type { SupportedPlatform } from '../shared/types/platform.types.js';
import { redisConnection, QUEUE_NAMES } from './queue.registry.js';
import { contentRepository } from '../modules/content/content.repository.js';

const log = createLogger('upload.worker');

// ─────────────────────────────────────────────────────────────────────────────
// Platform rate-limit windows (conservative defaults — tune per API quotas)
// ─────────────────────────────────────────────────────────────────────────────

const RATE_LIMIT_MS: Record<SupportedPlatform, number> = {
  youtube: 60_000,    // ~1 upload per minute
  tiktok: 30_000,     // ~2 uploads per minute
  instagram: 30_000,  // ~2 uploads per minute
};

const rateLimitKey = (platform: SupportedPlatform): string =>
  `upload:rate:${platform}:last`;

// ─────────────────────────────────────────────────────────────────────────────
// Job data types
// ─────────────────────────────────────────────────────────────────────────────

export interface UploadJobData {
  contentId: string;
  localizedContentId: string;
  platform: SupportedPlatform;
  /** GCS URI of the composed, locale-specific video */
  gcsUri: string;
  title: string;
  description: string;
  tags: string[];
  /** ISO-8601; undefined = publish immediately */
  scheduledAt?: string;
}

export interface UploadJobResult {
  contentId: string;
  localizedContentId: string;
  platform: SupportedPlatform;
  platformVideoId: string;
  platformUrl: string;
  publishedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform-specific upload stubs
// ─────────────────────────────────────────────────────────────────────────────

async function uploadToYouTube(
  data: UploadJobData,
): Promise<{ platformVideoId: string; platformUrl: string }> {
  log.debug({ contentId: data.contentId }, 'Uploading to YouTube (stub)');

  // Actual implementation would:
  //   1. Resolve OAuth tokens from OAuthTokenVault (decrypted from DB).
  //   2. Construct a YouTube Data API v3 videos.insert request via `googleapis`.
  //   3. Stream the GCS object directly to the YouTube resumable upload endpoint.
  //   4. Map quota errors (HTTP 403 quotaExceeded) to RateLimitError.

  const platformVideoId = `yt-${data.contentId}-stub`;
  return {
    platformVideoId,
    platformUrl: `https://www.youtube.com/watch?v=${platformVideoId}`,
  };
}

async function uploadToTikTok(
  data: UploadJobData,
): Promise<{ platformVideoId: string; platformUrl: string }> {
  log.debug({ contentId: data.contentId }, 'Uploading to TikTok (stub)');

  // Actual implementation would use TikTok Content Posting API v2
  // with the FILE_UPLOAD or PULL_FROM_URL source type.

  const platformVideoId = `tt-${data.contentId}-stub`;
  return {
    platformVideoId,
    platformUrl: `https://www.tiktok.com/@user/video/${platformVideoId}`,
  };
}

async function uploadToInstagram(
  data: UploadJobData,
): Promise<{ platformVideoId: string; platformUrl: string }> {
  log.debug({ contentId: data.contentId }, 'Uploading to Instagram (stub)');

  // Actual implementation would use the Instagram Graph API
  // (two-step: POST /me/media → POST /me/media_publish).

  const platformVideoId = `ig-${data.contentId}-stub`;
  return {
    platformVideoId,
    platformUrl: `https://www.instagram.com/p/${platformVideoId}`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform router
// ─────────────────────────────────────────────────────────────────────────────

async function routeUpload(
  data: UploadJobData,
): Promise<{ platformVideoId: string; platformUrl: string }> {
  switch (data.platform) {
    case 'youtube':
      return uploadToYouTube(data);
    case 'tiktok':
      return uploadToTikTok(data);
    case 'instagram':
      return uploadToInstagram(data);
    default: {
      // TypeScript exhaustive check
      const exhaustive: never = data.platform;
      throw new PlatformError(
        `Unknown platform: ${String(exhaustive)}`,
        // The value is never at this point, but PlatformError needs a SupportedPlatform.
        // Cast is safe: we only get here if an unsupported value arrives at runtime.
        exhaustive,
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate-limit guard (Redis-backed)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Throws RateLimitError if the last upload to the platform was more recent
 * than the configured window. The BullMQ backoff strategy will retry the job.
 */
async function assertRateLimit(platform: SupportedPlatform): Promise<void> {
  const key = rateLimitKey(platform);
  const lastStr = await (redisConnection as Redis).get(key);

  if (lastStr !== null) {
    const elapsed = Date.now() - parseInt(lastStr, 10);
    const window = RATE_LIMIT_MS[platform] ?? 60_000;

    if (elapsed < window) {
      const retryAfterSeconds = Math.ceil((window - elapsed) / 1_000);
      throw new RateLimitError(retryAfterSeconds);
    }
  }
}

async function recordUploadTimestamp(platform: SupportedPlatform): Promise<void> {
  const key = rateLimitKey(platform);
  const windowSeconds = Math.ceil((RATE_LIMIT_MS[platform] ?? 60_000) / 1_000);
  await (redisConnection as Redis).set(key, String(Date.now()), 'EX', windowSeconds);
}

// ─────────────────────────────────────────────────────────────────────────────
// Processor
// ─────────────────────────────────────────────────────────────────────────────

async function processUploadJob(
  job: Job<UploadJobData, UploadJobResult>,
): Promise<UploadJobResult> {
  const { contentId, localizedContentId, platform } = job.data;

  log.info(
    { jobId: job.id, contentId, localizedContentId, platform },
    'Upload job started',
  );

  // Respect per-platform rate limits before attempting the upload.
  await assertRateLimit(platform);
  await job.updateProgress(10);

  // Transition content status to 'publishing'.
  await contentRepository.updateStatus(contentId, 'publishing');
  await job.updateProgress(20);

  let uploadResult: { platformVideoId: string; platformUrl: string };

  try {
    uploadResult = await routeUpload(job.data);
  } catch (err) {
    // Quota / rate limit errors are retry-able — rethrow without DB update.
    if (err instanceof RateLimitError) {
      log.warn(
        { jobId: job.id, platform, retryAfterSeconds: err.retryAfterSeconds },
        'Platform rate limit hit — job will be retried',
      );
      throw err;
    }

    // Permanent platform error — update DB then rethrow so BullMQ records the failure.
    if (err instanceof PlatformError) {
      await contentRepository.updateStatus(contentId, 'failed', {
        errorMessage: err.message,
      });
    }

    throw err;
  }

  await recordUploadTimestamp(platform);
  await job.updateProgress(80);

  // Persist the upload record and advance content status.
  await contentRepository.recordUpload({
    contentId,
    localizedContentId,
    platform,
    platformVideoId: uploadResult.platformVideoId,
    platformUrl: uploadResult.platformUrl,
  });

  // NOTE: In a multi-platform scenario a separate aggregator should check
  // whether all upload jobs for this content have completed before moving
  // to 'published'. For a single-platform flow this is fine as-is.
  await contentRepository.updateStatus(contentId, 'published');
  await job.updateProgress(100);

  const result: UploadJobResult = {
    contentId,
    localizedContentId,
    platform,
    platformVideoId: uploadResult.platformVideoId,
    platformUrl: uploadResult.platformUrl,
    publishedAt: new Date().toISOString(),
  };

  log.info(
    { jobId: job.id, contentId, platform, platformVideoId: uploadResult.platformVideoId },
    'Upload job completed',
  );

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker factory
// ─────────────────────────────────────────────────────────────────────────────

export function createUploadWorker(): Worker<UploadJobData, UploadJobResult> {
  const worker = new Worker<UploadJobData, UploadJobResult>(
    QUEUE_NAMES.UPLOAD,
    processUploadJob,
    {
      connection: redisConnection,
      // Low concurrency to respect platform API rate limits at the process level.
      concurrency: 2,
    },
  );

  worker.on('completed', (job) => {
    log.info(
      { jobId: job.id, platform: job.data.platform },
      'Upload job succeeded',
    );
  });

  worker.on('failed', (job, err) => {
    const isOperational = isOperationalError(err);
    const level = isOperational ? 'warn' : 'error';

    // Jobs that have exhausted all attempts land in the BullMQ failed set
    // (acting as a dead-letter queue). Log at error level for alerting.
    const attemptsMade = job?.attemptsMade ?? 0;
    const maxAttempts = job?.opts.attempts ?? 5;
    const isDlq = attemptsMade >= maxAttempts;

    log[isDlq ? 'error' : level](
      {
        jobId: job?.id,
        contentId: job?.data.contentId,
        platform: job?.data.platform,
        attemptsMade,
        maxAttempts,
        isDlq,
        err,
      },
      isDlq ? 'Upload job moved to dead-letter queue' : 'Upload job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err }, 'Upload worker connection error');
  });

  log.info('Upload worker initialised');

  return worker;
}

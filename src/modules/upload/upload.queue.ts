/**
 * Upload Queue Manager
 *
 * Manages scheduling and enqueuing of upload jobs respecting:
 *   - Per-platform daily quota limits (tracked in Redis)
 *   - Platform-specific scheduling windows
 *   - Priority ordering (youtube > tiktok > instagram)
 *
 * Queue entry is delegated to the BullMQ uploadQueue from queue.registry.ts.
 * This module adds scheduling intelligence on top of raw enqueueing.
 */

import type { Redis } from 'ioredis';
import { createLogger } from '../../shared/logger.js';
import { RateLimitError } from '../../shared/errors.js';
import type { SupportedPlatform } from '../../shared/types/index.js';
import { redisConnection, uploadQueue, QUEUE_NAMES } from '../../workers/queue.registry.js';
import type { UploadJobData } from '../../workers/upload.worker.js';
import { appConfig } from '../../config/index.js';

const log = createLogger('upload.queue');

// ─────────────────────────────────────────────────────────────────────────────
// Daily quota limits per platform
// These are conservative limits well within API quota budgets.
// Adjust based on observed API usage in production.
// ─────────────────────────────────────────────────────────────────────────────

const DAILY_QUOTA: Record<SupportedPlatform, number> = {
  youtube:   50,   // YouTube default quota unit budget limits this to ~30 uploads/day
  tiktok:    100,  // TikTok allows up to 5 per minute; 100/day is conservative
  instagram: 50,   // Instagram limits to 50 API-published posts per day per account
};

// ─────────────────────────────────────────────────────────────────────────────
// Platform job priority (lower number = higher priority in BullMQ)
// ─────────────────────────────────────────────────────────────────────────────

const PLATFORM_PRIORITY: Record<SupportedPlatform, number> = {
  youtube:   1,
  tiktok:    2,
  instagram: 3,
};

// ─────────────────────────────────────────────────────────────────────────────
// Redis key helpers
// ─────────────────────────────────────────────────────────────────────────────

function dailyQuotaKey(platform: SupportedPlatform): string {
  // Key is scoped to the current UTC date so it resets at midnight UTC
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return `upload:quota:daily:${platform}:${today}`;
}

const QUOTA_KEY_TTL_SECONDS = 25 * 60 * 60; // 25 hours (ensures clean-up past midnight)

// ─────────────────────────────────────────────────────────────────────────────
// Quota check and increment
// ─────────────────────────────────────────────────────────────────────────────

async function checkAndIncrementQuota(platform: SupportedPlatform): Promise<void> {
  const redis = redisConnection as Redis;
  const key = dailyQuotaKey(platform);

  // INCR is atomic; no race condition risk
  const newCount = await redis.incr(key);

  // Set expiry on first increment only
  if (newCount === 1) {
    await redis.expire(key, QUOTA_KEY_TTL_SECONDS);
  }

  const limit = DAILY_QUOTA[platform];

  if (newCount > limit) {
    // Decrement back — the upload was not actually enqueued
    await redis.decr(key);

    // Compute seconds until next UTC midnight
    const now = new Date();
    const midnight = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
    ));
    const retryAfterSeconds = Math.ceil((midnight.getTime() - now.getTime()) / 1_000);

    log.warn(
      { platform, currentCount: newCount - 1, limit },
      'Daily upload quota exceeded for platform',
    );

    throw new RateLimitError(retryAfterSeconds);
  }

  log.debug({ platform, count: newCount, limit }, 'Quota incremented');
}

// ─────────────────────────────────────────────────────────────────────────────
// Enqueue helpers
// ─────────────────────────────────────────────────────────────────────────────

interface EnqueueSingleOptions {
  contentId: string;
  localizedContentId: string;
  platform: SupportedPlatform;
  gcsUri: string;
  title: string;
  description: string;
  tags: string[];
  scheduledAt?: string;
}

async function enqueueSingle(opts: EnqueueSingleOptions): Promise<string> {
  await checkAndIncrementQuota(opts.platform);

  const jobData: UploadJobData = {
    contentId: opts.contentId,
    localizedContentId: opts.localizedContentId,
    platform: opts.platform,
    gcsUri: opts.gcsUri,
    title: opts.title,
    description: opts.description,
    tags: opts.tags,
    scheduledAt: opts.scheduledAt,
  };

  const job = await uploadQueue.add(QUEUE_NAMES.UPLOAD, jobData, {
    priority: PLATFORM_PRIORITY[opts.platform],
    // If scheduledAt is provided, delay the job until the scheduled time
    ...(opts.scheduledAt
      ? { delay: Math.max(0, new Date(opts.scheduledAt).getTime() - Date.now()) }
      : {}),
    jobId: `upload:${opts.contentId}:${opts.localizedContentId}:${opts.platform}`,
  });

  log.info(
    {
      jobId: job.id,
      contentId: opts.contentId,
      localizedContentId: opts.localizedContentId,
      platform: opts.platform,
      scheduledAt: opts.scheduledAt,
    },
    'Upload job enqueued',
  );

  return job.id ?? '';
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Enqueues one upload job per platform for the given content + locale.
 *
 * Each platform gets its own job so that a failure on one platform does
 * not block others. Quota checks are performed per-platform before enqueueing.
 *
 * @param contentId          - UUID of the content record
 * @param localizedContentId - UUID of the localised_contents row
 * @param platforms          - Target platforms to upload to
 * @param opts               - Additional job metadata
 */
export async function enqueueUpload(
  contentId: string,
  localizedContentId: string,
  platforms: SupportedPlatform[],
  opts: {
    gcsUri: string;
    title: string;
    description: string;
    tags?: string[];
    scheduledAt?: string;
  },
): Promise<void> {
  if (platforms.length === 0) {
    log.warn({ contentId }, 'enqueueUpload called with empty platforms list');
    return;
  }

  // Sort by priority so highest-priority platforms are enqueued first
  const sorted = [...platforms].sort(
    (a, b) => (PLATFORM_PRIORITY[a] ?? 99) - (PLATFORM_PRIORITY[b] ?? 99),
  );

  const results = await Promise.allSettled(
    sorted.map((platform) =>
      enqueueSingle({
        contentId,
        localizedContentId,
        platform,
        gcsUri: opts.gcsUri,
        title: opts.title,
        description: opts.description,
        tags: opts.tags ?? [],
        scheduledAt: opts.scheduledAt,
      }),
    ),
  );

  const failed: Array<{ platform: SupportedPlatform; reason: unknown }> = [];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const platform = sorted[i];
    if (!result || !platform) continue;

    if (result.status === 'rejected') {
      // Quota exceeded errors are expected and should not propagate as fatal
      if (result.reason instanceof RateLimitError) {
        log.warn(
          { contentId, platform, retryAfterSeconds: result.reason.retryAfterSeconds },
          'Skipped platform upload: daily quota exceeded',
        );
      } else {
        failed.push({ platform, reason: result.reason });
        log.error({ contentId, platform, err: result.reason }, 'Failed to enqueue upload job');
      }
    }
  }

  if (failed.length > 0) {
    const platforms = failed.map((f) => f.platform).join(', ');
    throw new Error(`Failed to enqueue upload jobs for platforms: ${platforms}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Queue status helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the current daily upload count for a platform.
 * Useful for monitoring dashboards and pre-flight checks.
 */
export async function getDailyUploadCount(platform: SupportedPlatform): Promise<number> {
  const redis = redisConnection as Redis;
  const key = dailyQuotaKey(platform);
  const value = await redis.get(key);
  return value ? parseInt(value, 10) : 0;
}

/**
 * Returns remaining daily quota capacity per platform.
 */
export async function getRemainingQuota(): Promise<Record<SupportedPlatform, number>> {
  const platforms: SupportedPlatform[] = ['youtube', 'tiktok', 'instagram'];
  const counts = await Promise.all(platforms.map(getDailyUploadCount));

  return Object.fromEntries(
    platforms.map((p, i) => [p, Math.max(0, DAILY_QUOTA[p] - (counts[i] ?? 0))]),
  ) as Record<SupportedPlatform, number>;
}

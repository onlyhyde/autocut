/**
 * Trend collection worker.
 *
 * Consumes jobs from the 'trend' queue. Each job fetches trending topics from
 * one or more configured sources, persists the result, and enqueues a 'script'
 * job for each topic found.
 *
 * Business logic is intentionally thin here — the heavy lifting lives in a
 * dedicated TrendService (not yet wired). This worker is the correct place to
 * handle retry semantics, timeouts, and progress reporting.
 */

import { Worker } from 'bullmq';
import type { Job } from 'bullmq';

import { createLogger } from '../shared/logger.js';
import { AppError, isOperationalError } from '../shared/errors.js';
import type { TrendingTopic } from '../shared/types/content.types.js';
import { redisConnection, QUEUE_NAMES, scriptQueue } from './queue.registry.js';

const log = createLogger('trend.worker');

// ─────────────────────────────────────────────────────────────────────────────
// Job data types
// ─────────────────────────────────────────────────────────────────────────────

export interface TrendJobData {
  /** External source identifiers to poll (e.g. 'youtube', 'tiktok-hashtag') */
  sources: string[];
  /** Maximum number of trending topics to return across all sources */
  maxTopics: number;
  /** BCP-47 locale hint for region-specific trends */
  locale?: string;
}

export interface TrendJobResult {
  topics: TrendingTopic[];
  fetchedAt: string;
  sourceCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Processor
// ─────────────────────────────────────────────────────────────────────────────

async function processTrendJob(
  job: Job<TrendJobData, TrendJobResult>,
): Promise<TrendJobResult> {
  const { sources, maxTopics, locale = 'ko' } = job.data;

  log.info(
    { jobId: job.id, sources, maxTopics, locale },
    'Trend job started',
  );

  await job.updateProgress(10);

  // ── Stub: replace with actual TrendService.fetchTrends() call ──────────────
  // e.g. const topics = await trendService.fetchTrends({ sources, maxTopics, locale });
  const mockTopics: TrendingTopic[] = sources.slice(0, maxTopics).map(
    (source, idx) => ({
      keyword: `trending-keyword-${idx + 1}`,
      searchVolume: 10_000 * (idx + 1),
      platform: (source.includes('tiktok') ? 'tiktok' : 'youtube') as
        | 'youtube'
        | 'tiktok'
        | 'instagram',
      locale,
      capturedAt: new Date(),
    }),
  );
  // ── End stub ─────────────────────────────────────────────────────────────

  await job.updateProgress(60);

  // Enqueue a script job for each discovered topic.
  // In production a productId would come from the job data or be resolved here.
  for (const topic of mockTopics) {
    await scriptQueue.add(QUEUE_NAMES.SCRIPT, {
      contentId: `stub-content-${Date.now()}`,
      trendData: topic,
      productId: 'stub-product-id',
      style: 'default',
    });
  }

  await job.updateProgress(100);

  const result: TrendJobResult = {
    topics: mockTopics,
    fetchedAt: new Date().toISOString(),
    sourceCount: sources.length,
  };

  log.info(
    { jobId: job.id, topicsFound: result.topics.length },
    'Trend job completed',
  );

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker factory
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates and returns a BullMQ Worker that processes trend jobs.
 * The caller is responsible for calling worker.close() on shutdown.
 */
export function createTrendWorker(): Worker<TrendJobData, TrendJobResult> {
  const worker = new Worker<TrendJobData, TrendJobResult>(
    QUEUE_NAMES.TREND,
    processTrendJob,
    {
      connection: redisConnection,
      concurrency: 2,
    },
  );

  worker.on('completed', (job) => {
    log.info({ jobId: job.id }, 'Trend job succeeded');
  });

  worker.on('failed', (job, err) => {
    const level = isOperationalError(err) ? 'warn' : 'error';
    log[level](
      { jobId: job?.id, err, isOperational: err instanceof AppError && err.isOperational },
      'Trend job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err }, 'Trend worker connection error');
  });

  log.info('Trend worker initialised');

  return worker;
}

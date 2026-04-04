/**
 * Trend collection scheduler.
 *
 * Uses BullMQ repeatable jobs to schedule periodic trend collection.
 * The scheduler manages entries in the 'trend' queue; the actual work
 * runs inside trend.worker.ts which calls TrendService.
 *
 * Repeatable job key: 'trend:scheduled' (used for removal).
 */

import { createLogger } from '../../shared/logger.js';
import { AppError } from '../../shared/errors.js';
import { trendQueue } from '../../workers/queue.registry.js';
import type { TrendJobData } from '../../workers/trend.worker.js';

const log = createLogger('trend.scheduler');

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const REPEATABLE_JOB_NAME = 'trend:collect';
const REPEATABLE_JOB_KEY_PREFIX = 'trend:scheduled';

// Default collection parameters (overridable via startScheduler options)
const DEFAULT_SOURCES = ['google-trends'];
const DEFAULT_MAX_TOPICS = 20;
const DEFAULT_LOCALE = 'ko';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface SchedulerOptions {
  /** Sources to poll on each scheduled run */
  sources?: string[];
  /** Maximum topics per collection run */
  maxTopics?: number;
  /** BCP-47 locale hint for the collection */
  locale?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduler implementation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Adds a BullMQ repeatable job to the trend queue.
 *
 * @param interval - Cron expression OR millisecond interval string.
 *   Cron examples: '0 * * * *' (every hour), '0 6 * * *' (daily at 06:00)
 *   Milliseconds example: pass a number via options if needed (BullMQ supports both).
 * @param options - Optional overrides for collection parameters.
 */
export async function startScheduler(
  interval: string,
  options: SchedulerOptions = {},
): Promise<void> {
  const jobData: TrendJobData = {
    sources: options.sources ?? DEFAULT_SOURCES,
    maxTopics: options.maxTopics ?? DEFAULT_MAX_TOPICS,
    locale: options.locale ?? DEFAULT_LOCALE,
  };

  // Remove any existing repeatable job for this key before adding the new one.
  // This ensures we don't accumulate duplicate schedules on restart.
  await stopScheduler();

  await trendQueue.add(REPEATABLE_JOB_NAME, jobData, {
    repeat: {
      pattern: interval,
      key: REPEATABLE_JOB_KEY_PREFIX,
    },
    jobId: REPEATABLE_JOB_KEY_PREFIX,
    // Repeatable jobs should not be removed on completion so BullMQ can
    // re-schedule them. Individual job results are removed by the queue default.
    removeOnComplete: false,
    removeOnFail: { count: 10 },
  });

  log.info(
    { interval, sources: jobData.sources, maxTopics: jobData.maxTopics },
    'Trend scheduler started',
  );
}

/**
 * Removes all repeatable trend-collection jobs from the queue.
 * In-flight jobs are not cancelled; they will complete normally.
 */
export async function stopScheduler(): Promise<void> {
  const repeatableJobs = await trendQueue.getRepeatableJobs();

  const scheduled = repeatableJobs.filter(
    (job) => job.name === REPEATABLE_JOB_NAME,
  );

  if (scheduled.length === 0) {
    log.debug('No repeatable trend jobs found to remove');
    return;
  }

  await Promise.all(
    scheduled.map((job) =>
      trendQueue.removeRepeatableByKey(job.key).then(() => {
        log.debug({ key: job.key }, 'Repeatable trend job removed');
      }),
    ),
  );

  log.info({ removed: scheduled.length }, 'Trend scheduler stopped');
}

/**
 * Enqueues a one-off trend collection job that runs immediately.
 * Does not affect the repeatable schedule.
 *
 * @param options - Optional overrides for collection parameters.
 * @returns The BullMQ job id.
 */
export async function triggerNow(options: SchedulerOptions = {}): Promise<string> {
  const jobData: TrendJobData = {
    sources: options.sources ?? DEFAULT_SOURCES,
    maxTopics: options.maxTopics ?? DEFAULT_MAX_TOPICS,
    locale: options.locale ?? DEFAULT_LOCALE,
  };

  const job = await trendQueue.add('trend:collect:immediate', jobData, {
    priority: 1, // Higher priority than scheduled jobs
    attempts: 3,
    backoff: { type: 'exponential', delay: 2_000 },
  });

  if (!job.id) {
    throw new AppError(
      'Failed to enqueue immediate trend collection job',
      500,
      'QUEUE_ERROR',
      false,
    );
  }

  log.info(
    { jobId: job.id, sources: jobData.sources, maxTopics: jobData.maxTopics },
    'Immediate trend collection job enqueued',
  );

  return job.id;
}

/**
 * Returns the current repeatable schedule entries for the trend queue.
 * Useful for health-check endpoints.
 */
export async function getSchedulerStatus(): Promise<
  Array<{ key: string; pattern: string; next: number }>
> {
  const repeatableJobs = await trendQueue.getRepeatableJobs();
  return repeatableJobs
    .filter((job) => job.name === REPEATABLE_JOB_NAME)
    .map((job) => ({
      key: job.key,
      pattern: job.pattern ?? '',
      next: job.next ?? 0,
    }));
}

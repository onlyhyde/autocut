/**
 * Central queue registry.
 *
 * Exports a shared Redis connection and one BullMQ Queue instance per pipeline
 * stage. All workers consume from these queues.
 *
 * Queue names are exported as a const object so consumer code can reference
 * them without relying on magic strings.
 */

import { Queue } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import { appConfig } from '../config/index.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('queue.registry');

// ─────────────────────────────────────────────────────────────────────────────
// Queue name constants
// ─────────────────────────────────────────────────────────────────────────────

export const QUEUE_NAMES = {
  TREND: 'trend',
  SCRIPT: 'script',
  VIDEO: 'video',
  UPLOAD: 'upload',
  TRANSLATE: 'translate',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

// ─────────────────────────────────────────────────────────────────────────────
// Shared Redis connection
//
// BullMQ requires a dedicated connection that is NOT used for other commands
// (i.e. no subscribe / blocking calls on the same connection).
// We use `maxRetriesPerRequest: null` which is mandatory for BullMQ workers.
// ─────────────────────────────────────────────────────────────────────────────

export const redisConnection = new IORedis(appConfig.redis.url, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: false,
});

redisConnection.on('connect', () => log.info('Redis connection established'));
redisConnection.on('error', (err: Error) =>
  log.error({ err }, 'Redis connection error'),
);
redisConnection.on('close', () => log.warn('Redis connection closed'));

// ─────────────────────────────────────────────────────────────────────────────
// Default job options
// ─────────────────────────────────────────────────────────────────────────────

const defaultJobOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 2_000,
  },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
};

const uploadJobOptions = {
  ...defaultJobOptions,
  attempts: 5,
};

// ─────────────────────────────────────────────────────────────────────────────
// Queue instances
// ─────────────────────────────────────────────────────────────────────────────

export const trendQueue = new Queue(QUEUE_NAMES.TREND, {
  connection: redisConnection,
  defaultJobOptions,
});

export const scriptQueue = new Queue(QUEUE_NAMES.SCRIPT, {
  connection: redisConnection,
  defaultJobOptions,
});

export const videoQueue = new Queue(QUEUE_NAMES.VIDEO, {
  connection: redisConnection,
  defaultJobOptions,
});

export const uploadQueue = new Queue(QUEUE_NAMES.UPLOAD, {
  connection: redisConnection,
  defaultJobOptions: uploadJobOptions,
});

export const translateQueue = new Queue(QUEUE_NAMES.TRANSLATE, {
  connection: redisConnection,
  defaultJobOptions,
});

// ─────────────────────────────────────────────────────────────────────────────
// Registry map — useful for iteration in health checks / shutdown
// ─────────────────────────────────────────────────────────────────────────────

export const queues: Record<QueueName, Queue> = {
  [QUEUE_NAMES.TREND]: trendQueue,
  [QUEUE_NAMES.SCRIPT]: scriptQueue,
  [QUEUE_NAMES.VIDEO]: videoQueue,
  [QUEUE_NAMES.UPLOAD]: uploadQueue,
  [QUEUE_NAMES.TRANSLATE]: translateQueue,
};

log.info(
  { queues: Object.keys(queues) },
  'Queue registry initialised',
);

/**
 * Script generation worker.
 *
 * Consumes jobs from the 'script' queue. Each job calls the Gemini API (via a
 * ScriptService stub) to generate a VideoScript for a given trending topic and
 * product, then transitions the content record through the state machine.
 *
 * State machine transitions handled here:
 *   pending → scripting → video_rendering  (on success)
 *   scripting → failed                     (on unrecoverable error)
 */

import { Worker } from 'bullmq';
import type { Job } from 'bullmq';

import { createLogger } from '../shared/logger.js';
import { AppError, VideoGenerationError, isOperationalError } from '../shared/errors.js';
import type { TrendingTopic, VideoScript } from '../shared/types/content.types.js';
import { redisConnection, QUEUE_NAMES, videoQueue } from './queue.registry.js';
import { contentRepository } from '../modules/content/content.repository.js';

const log = createLogger('script.worker');

// ─────────────────────────────────────────────────────────────────────────────
// Job data types
// ─────────────────────────────────────────────────────────────────────────────

export interface ScriptJobData {
  contentId: string;
  trendData: TrendingTopic;
  productId: string;
  /** Style preset identifier (maps to VideoStylePreset.id) */
  style: string;
}

export interface ScriptJobResult {
  contentId: string;
  script: VideoScript;
  generatedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Processor
// ─────────────────────────────────────────────────────────────────────────────

async function processScriptJob(
  job: Job<ScriptJobData, ScriptJobResult>,
): Promise<ScriptJobResult> {
  const { contentId, trendData, productId, style } = job.data;

  log.info(
    { jobId: job.id, contentId, productId, keyword: trendData.keyword },
    'Script job started',
  );

  // Transition: pending → scripting
  await contentRepository.updateStatus(contentId, 'scripting');
  await job.updateProgress(10);

  let script: VideoScript;

  try {
    // ── Stub: replace with ScriptService.generate() ───────────────────────
    // e.g.:
    //   const scriptService = new ScriptService(appConfig.ai.geminiApiKey);
    //   script = await scriptService.generate({ trendData, productId, style });
    script = {
      id: `script-${contentId}-${Date.now()}`,
      title: `Video about ${trendData.keyword}`,
      description: `Short-form video targeting "${trendData.keyword}" trend on ${trendData.platform}`,
      segments: [
        {
          index: 0,
          narration: `Did you know about ${trendData.keyword}?`,
          caption: trendData.keyword.toUpperCase(),
          durationSeconds: 5,
          visualPrompt: `Dynamic opening shot related to ${trendData.keyword}`,
          brollKeywords: [trendData.keyword, style],
        },
        {
          index: 1,
          narration: 'Here is why you need to check this out.',
          caption: 'You need this.',
          durationSeconds: 10,
          visualPrompt: 'Product showcase with lifestyle background',
          brollKeywords: ['product', 'lifestyle'],
        },
        {
          index: 2,
          narration: 'Link in bio — do not miss it.',
          caption: 'Link in bio',
          durationSeconds: 5,
          visualPrompt: 'Call-to-action card with brand colours',
          brollKeywords: ['cta', 'branding'],
        },
      ],
      estimatedDurationSeconds: 20,
      locale: trendData.locale,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    // ── End stub ───────────────────────────────────────────────────────────
  } catch (err) {
    await contentRepository.updateStatus(contentId, 'failed', {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw new VideoGenerationError(
      'Gemini script generation failed',
      'script_generation',
      contentId,
      err instanceof Error ? err : undefined,
    );
  }

  await job.updateProgress(70);

  // Persist script to content record (drizzle schema stores it as JSONB)
  // and advance the state machine in a single DB round-trip.
  await contentRepository.updateStatus(contentId, 'video_rendering', {
    script: {
      hook: script.segments[0]?.narration ?? '',
      body: script.segments.slice(1).map((s) => s.narration),
      cta: script.segments.at(-1)?.narration ?? '',
      durationSeconds: script.estimatedDurationSeconds,
      visualNotes: script.segments.map((s) => s.visualPrompt),
    },
  });

  // Enqueue video generation.
  await videoQueue.add(QUEUE_NAMES.VIDEO, { contentId, script });

  await job.updateProgress(100);

  log.info({ jobId: job.id, contentId }, 'Script job completed');

  return { contentId, script, generatedAt: new Date().toISOString() };
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker factory
// ─────────────────────────────────────────────────────────────────────────────

export function createScriptWorker(): Worker<ScriptJobData, ScriptJobResult> {
  const worker = new Worker<ScriptJobData, ScriptJobResult>(
    QUEUE_NAMES.SCRIPT,
    processScriptJob,
    {
      connection: redisConnection,
      concurrency: 3,
    },
  );

  worker.on('completed', (job) => {
    log.info({ jobId: job.id }, 'Script job succeeded');
  });

  worker.on('failed', (job, err) => {
    const level = isOperationalError(err) ? 'warn' : 'error';
    log[level](
      {
        jobId: job?.id,
        contentId: job?.data.contentId,
        err,
        isOperational: err instanceof AppError && err.isOperational,
      },
      'Script job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err }, 'Script worker connection error');
  });

  log.info('Script worker initialised');

  return worker;
}

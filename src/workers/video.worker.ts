/**
 * Video generation worker.
 *
 * Consumes jobs from the 'video' queue. Each job:
 *   1. Calls the Veo 2 API (stub) to generate a raw video clip per segment.
 *   2. Runs FFmpeg post-processing to compose the final file with subtitles,
 *      colour grading, and audio.
 *   3. Uploads the composed file to GCS.
 *   4. Enqueues a 'translate' job.
 *
 * Video generation is the most time-intensive stage (~5-10 min), so the worker
 * uses a long timeout and regular progress updates to prevent false timeouts.
 *
 * State machine transitions:
 *   video_rendering → localizing  (on success)
 *   video_rendering → failed      (on unrecoverable error)
 */

import { Worker } from 'bullmq';
import type { Job } from 'bullmq';

import { createLogger } from '../shared/logger.js';
import { AppError, VideoGenerationError, isOperationalError } from '../shared/errors.js';
import type { VideoScript } from '../shared/types/content.types.js';
import { appConfig } from '../config/index.js';
import { redisConnection, QUEUE_NAMES, translateQueue } from './queue.registry.js';
import { contentRepository } from '../modules/content/content.repository.js';

const log = createLogger('video.worker');

/** 10-minute lock duration — must exceed longest expected job runtime. */
const LOCK_DURATION_MS = 10 * 60 * 1_000;

// ─────────────────────────────────────────────────────────────────────────────
// Job data types
// ─────────────────────────────────────────────────────────────────────────────

export interface VideoJobData {
  contentId: string;
  script: VideoScript;
}

export interface VideoJobResult {
  contentId: string;
  /** GCS URI of the composed video */
  gcsUri: string;
  durationSeconds: number;
  renderedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers (stubs)
// ─────────────────────────────────────────────────────────────────────────────

interface SegmentClip {
  segmentIndex: number;
  localPath: string;
  durationSeconds: number;
}

/**
 * Stub: calls Veo 2 Vertex AI API to generate a video clip for one segment.
 * Replace with actual @google-cloud/aiplatform PredictionServiceClient call.
 */
async function generateSegmentClip(
  segmentIndex: number,
  visualPrompt: string,
  durationSeconds: number,
  _projectId: string,
): Promise<SegmentClip> {
  log.debug({ segmentIndex, visualPrompt }, 'Generating segment clip via Veo 2 (stub)');

  // Actual implementation would:
  //   const client = new PredictionServiceClient({ apiEndpoint: appConfig.gcp.vertexAiEndpoint });
  //   const [response] = await client.predict({ ... });
  //   const gcsUri = response.predictions[0].gcsUri;
  //   await downloadFromGcs(gcsUri, localPath);

  return {
    segmentIndex,
    localPath: `/tmp/segment-${segmentIndex}-stub.mp4`,
    durationSeconds,
  };
}

/**
 * Stub: composes segment clips into a single video using FFmpeg with the
 * style-preset's colour grading filter and embedded subtitles.
 *
 * Replace with actual fluent-ffmpeg chain.
 */
async function composeVideo(
  clips: SegmentClip[],
  contentId: string,
): Promise<string> {
  log.debug(
    { clipCount: clips.length, contentId },
    'Composing video with FFmpeg (stub)',
  );

  // Actual implementation would:
  //   const ffmpeg = Ffmpeg();
  //   clips.forEach((c) => ffmpeg.input(c.localPath));
  //   ffmpeg.complexFilter([...concat, colorGrading]).output(outputPath)...
  //   await new Promise((resolve, reject) => ffmpeg.on('end', resolve).on('error', reject).run());

  return `/tmp/composed-${contentId}.mp4`;
}

/**
 * Stub: uploads a local file to GCS and returns the GCS URI.
 * Replace with actual @google-cloud/storage Storage.bucket().upload() call.
 */
async function uploadToGcs(
  localPath: string,
  contentId: string,
  bucketName: string,
): Promise<string> {
  log.debug({ localPath, contentId, bucketName }, 'Uploading to GCS (stub)');

  // Actual implementation would:
  //   const storage = new Storage({ projectId: appConfig.gcp.projectId });
  //   const destination = `videos/${contentId}/final.mp4`;
  //   await storage.bucket(bucketName).upload(localPath, { destination });
  //   return `gs://${bucketName}/${destination}`;

  return `gs://${bucketName}/videos/${contentId}/final.mp4`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Processor
// ─────────────────────────────────────────────────────────────────────────────

async function processVideoJob(
  job: Job<VideoJobData, VideoJobResult>,
): Promise<VideoJobResult> {
  const { contentId, script } = job.data;

  log.info(
    { jobId: job.id, contentId, segmentCount: script.segments.length },
    'Video job started',
  );

  await job.updateProgress(5);

  const segmentClips: SegmentClip[] = [];
  const totalSegments = script.segments.length;

  // Generate one clip per segment — progress 5 → 60
  for (const segment of script.segments) {
    const clip = await generateSegmentClip(
      segment.index,
      segment.visualPrompt,
      segment.durationSeconds,
      appConfig.gcp.projectId,
    );
    segmentClips.push(clip);

    const segmentProgress = Math.round(
      5 + ((segment.index + 1) / totalSegments) * 55,
    );
    await job.updateProgress(segmentProgress);
  }

  // Compose — progress 60 → 80
  let composedPath: string;
  try {
    composedPath = await composeVideo(segmentClips, contentId);
  } catch (err) {
    await contentRepository.updateStatus(contentId, 'failed', {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw new VideoGenerationError(
      'FFmpeg composition failed',
      'ffmpeg_compose',
      contentId,
      err instanceof Error ? err : undefined,
    );
  }

  await job.updateProgress(80);

  // Upload to GCS — progress 80 → 95
  let gcsUri: string;
  try {
    gcsUri = await uploadToGcs(
      composedPath,
      contentId,
      appConfig.gcp.gcsBucketName,
    );
  } catch (err) {
    await contentRepository.updateStatus(contentId, 'failed', {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw new VideoGenerationError(
      'GCS upload failed',
      'upload_to_gcs',
      contentId,
      err instanceof Error ? err : undefined,
    );
  }

  await job.updateProgress(95);

  // Enqueue translation for each configured target locale.
  await translateQueue.add(QUEUE_NAMES.TRANSLATE, {
    contentId,
    sourceLocale: script.locale,
    targetLocales: appConfig.i18n.targetLocales,
  });

  // Transition: video_rendering → localizing
  await contentRepository.updateStatus(contentId, 'localizing');
  await job.updateProgress(100);

  const result: VideoJobResult = {
    contentId,
    gcsUri,
    durationSeconds: script.estimatedDurationSeconds,
    renderedAt: new Date().toISOString(),
  };

  log.info({ jobId: job.id, contentId, gcsUri }, 'Video job completed');

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker factory
// ─────────────────────────────────────────────────────────────────────────────

export function createVideoWorker(): Worker<VideoJobData, VideoJobResult> {
  const worker = new Worker<VideoJobData, VideoJobResult>(
    QUEUE_NAMES.VIDEO,
    processVideoJob,
    {
      connection: redisConnection,
      // Video generation is slow — only 1 concurrent job per worker instance
      // to avoid resource contention; scale horizontally instead.
      concurrency: 1,
      lockDuration: LOCK_DURATION_MS,
      // Extend the lock every 5 minutes so BullMQ does not reassign a running job.
      lockRenewTime: LOCK_DURATION_MS / 2,
    },
  );

  worker.on('completed', (job) => {
    log.info({ jobId: job.id }, 'Video job succeeded');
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
      'Video job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err }, 'Video worker connection error');
  });

  log.info('Video worker initialised');

  return worker;
}

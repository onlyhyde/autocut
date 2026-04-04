/**
 * Translation worker.
 *
 * Consumes jobs from the 'translate' queue. Each job:
 *   1. Translates the script text for each target locale via Google Translate.
 *   2. Synthesises narration audio via Google Cloud Text-to-Speech.
 *   3. Generates a WebVTT / SRT subtitle file from the translated segments.
 *   4. Uploads audio + subtitle files to GCS.
 *   5. Creates / updates localized_contents rows.
 *   6. Enqueues one 'upload' job per (locale × platform) combination.
 *
 * State machine transitions:
 *   localizing → ready        (all locales processed)
 *   localizing → failed       (unrecoverable error)
 */

import { Worker } from 'bullmq';
import type { Job } from 'bullmq';

import { createLogger } from '../shared/logger.js';
import { AppError, VideoGenerationError, isOperationalError } from '../shared/errors.js';
import { appConfig } from '../config/index.js';
import { redisConnection, QUEUE_NAMES, uploadQueue } from './queue.registry.js';
import { contentRepository } from '../modules/content/content.repository.js';

const log = createLogger('translate.worker');

// ─────────────────────────────────────────────────────────────────────────────
// Job data types
// ─────────────────────────────────────────────────────────────────────────────

export interface TranslateJobData {
  contentId: string;
  sourceLocale: string;
  targetLocales: string[];
}

export interface LocaleResult {
  locale: string;
  localizedContentId: string;
  narrationAudioGcsUri: string;
  subtitleGcsUri: string;
}

export interface TranslateJobResult {
  contentId: string;
  processedLocales: LocaleResult[];
  skippedLocales: string[];
  completedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-locale processing stubs
// ─────────────────────────────────────────────────────────────────────────────

interface TranslatedSegment {
  index: number;
  narration: string;
  caption: string;
}

/**
 * Stub: translates an array of text segments to the target locale.
 * Replace with @google-cloud/translate TranslationServiceClient call.
 */
async function translateSegments(
  segments: TranslatedSegment[],
  sourceLocale: string,
  targetLocale: string,
): Promise<TranslatedSegment[]> {
  log.debug(
    { segmentCount: segments.length, sourceLocale, targetLocale },
    'Translating segments (stub)',
  );

  // Actual implementation:
  //   const client = new TranslationServiceClient();
  //   const [response] = await client.translateText({
  //     parent: `projects/${appConfig.gcp.projectId}/locations/global`,
  //     contents: segments.map((s) => s.narration),
  //     sourceLanguageCode: sourceLocale,
  //     targetLanguageCode: targetLocale,
  //     mimeType: 'text/plain',
  //   });
  //   return segments.map((seg, i) => ({
  //     ...seg,
  //     narration: response.translations[i].translatedText,
  //     caption:   response.translations[i].translatedText,
  //   }));

  return segments.map((seg) => ({
    ...seg,
    narration: `[${targetLocale}] ${seg.narration}`,
    caption: `[${targetLocale}] ${seg.caption}`,
  }));
}

/**
 * Stub: synthesises narration audio for translated segments.
 * Replace with @google-cloud/text-to-speech TextToSpeechClient call.
 */
async function synthesiseNarration(
  segments: TranslatedSegment[],
  locale: string,
  contentId: string,
): Promise<string> {
  log.debug({ locale, contentId }, 'Synthesising TTS narration (stub)');

  // Actual implementation:
  //   const client = new TextToSpeechClient();
  //   const fullText = segments.map((s) => s.narration).join(' ');
  //   const [response] = await client.synthesizeSpeech({
  //     input: { text: fullText },
  //     voice: { languageCode: locale, name: appConfig.gcp.ttsDefaultVoice },
  //     audioConfig: { audioEncoding: 'MP3' },
  //   });
  //   // Write to local tmp, upload to GCS
  //   const gcsUri = await uploadToGcs(response.audioContent, contentId, locale);
  //   return gcsUri;

  return `gs://${appConfig.gcp.gcsBucketName}/audio/${contentId}/${locale}/narration.mp3`;
}

/**
 * Stub: generates a WebVTT subtitle file from translated segments.
 * Replace with actual timing calculation + WebVTT serialiser.
 */
async function generateSubtitles(
  segments: TranslatedSegment[],
  locale: string,
  contentId: string,
): Promise<string> {
  log.debug({ locale, contentId }, 'Generating subtitle file (stub)');

  // Actual implementation:
  //   Build WebVTT string from segment captions + durationSeconds
  //   Upload to GCS and return URI.

  return `gs://${appConfig.gcp.gcsBucketName}/subtitles/${contentId}/${locale}/captions.vtt`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Processor
// ─────────────────────────────────────────────────────────────────────────────

async function processTranslateJob(
  job: Job<TranslateJobData, TranslateJobResult>,
): Promise<TranslateJobResult> {
  const { contentId, sourceLocale, targetLocales } = job.data;

  log.info(
    { jobId: job.id, contentId, sourceLocale, targetLocales },
    'Translate job started',
  );

  // Load original content record to get the script segments.
  const content = await contentRepository.findById(contentId);
  if (!content) {
    throw new VideoGenerationError(
      `Content record not found: ${contentId}`,
      'translation',
      contentId,
    );
  }

  const processedLocales: LocaleResult[] = [];
  const skippedLocales: string[] = [];
  const totalLocales = targetLocales.length;

  for (let i = 0; i < targetLocales.length; i++) {
    const targetLocale = targetLocales[i];

    // Guard: targetLocale should always be defined due to the loop bounds,
    // but noUncheckedIndexedAccess requires the check.
    if (targetLocale === undefined) continue;

    if (targetLocale === sourceLocale) {
      skippedLocales.push(targetLocale);
      continue;
    }

    log.debug({ contentId, targetLocale }, 'Processing locale');

    try {
      // Build a stub segment list from the stored script.
      const sourceSegments: TranslatedSegment[] = content.script
        ? [
            { index: 0, narration: content.script.hook, caption: content.script.hook },
            ...content.script.body.map((text, idx) => ({
              index: idx + 1,
              narration: text,
              caption: text,
            })),
            {
              index: content.script.body.length + 1,
              narration: content.script.cta,
              caption: content.script.cta,
            },
          ]
        : [];

      const translatedSegments = await translateSegments(
        sourceSegments,
        sourceLocale,
        targetLocale,
      );

      const [narrationAudioGcsUri, subtitleGcsUri] = await Promise.all([
        synthesiseNarration(translatedSegments, targetLocale, contentId),
        generateSubtitles(translatedSegments, targetLocale, contentId),
      ]);

      // Upsert localised content row.
      const localizedContentId = await contentRepository.upsertLocalizedContent({
        contentId,
        locale: targetLocale,
        narrationAudioUrl: narrationAudioGcsUri,
        subtitleFileUrl: subtitleGcsUri,
        translatedBy: appConfig.gcp.translationProvider,
        ttsVoice: appConfig.gcp.ttsDefaultVoice,
      });

      processedLocales.push({
        locale: targetLocale,
        localizedContentId,
        narrationAudioGcsUri,
        subtitleGcsUri,
      });

      // Enqueue upload job for each target platform for this locale.
      // The job data intentionally omits the GCS video URI (the video worker
      // should have written it to the localised_contents row); the upload
      // worker resolves it from the DB.
      await uploadQueue.add(QUEUE_NAMES.UPLOAD, {
        contentId,
        localizedContentId,
        platform: 'youtube',
        gcsUri: `gs://${appConfig.gcp.gcsBucketName}/videos/${contentId}/${targetLocale}/final.mp4`,
        title: content.script?.hook ?? '',
        description: '',
        tags: [],
      });
    } catch (err) {
      log.error({ contentId, targetLocale, err }, 'Failed to process locale');
      skippedLocales.push(targetLocale);
      // Continue processing remaining locales rather than aborting everything.
    }

    const overallProgress = Math.round(10 + ((i + 1) / totalLocales) * 85);
    await job.updateProgress(overallProgress);
  }

  // If every locale failed, transition to failed state.
  if (processedLocales.length === 0 && targetLocales.length > 0) {
    await contentRepository.updateStatus(contentId, 'failed', {
      errorMessage: 'All target locales failed during translation',
    });
    throw new VideoGenerationError(
      'All target locales failed during translation',
      'translation',
      contentId,
    );
  }

  // Transition: localizing → ready
  await contentRepository.updateStatus(contentId, 'ready');
  await job.updateProgress(100);

  const result: TranslateJobResult = {
    contentId,
    processedLocales,
    skippedLocales,
    completedAt: new Date().toISOString(),
  };

  log.info(
    {
      jobId: job.id,
      contentId,
      processedCount: processedLocales.length,
      skippedCount: skippedLocales.length,
    },
    'Translate job completed',
  );

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker factory
// ─────────────────────────────────────────────────────────────────────────────

export function createTranslateWorker(): Worker<TranslateJobData, TranslateJobResult> {
  const worker = new Worker<TranslateJobData, TranslateJobResult>(
    QUEUE_NAMES.TRANSLATE,
    processTranslateJob,
    {
      connection: redisConnection,
      concurrency: 3,
    },
  );

  worker.on('completed', (job) => {
    log.info({ jobId: job.id }, 'Translate job succeeded');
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
      'Translate job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err }, 'Translate worker connection error');
  });

  log.info('Translate worker initialised');

  return worker;
}

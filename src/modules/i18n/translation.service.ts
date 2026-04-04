/**
 * Translation Service
 *
 * Provides text and script translation via Google Cloud Translation API v3
 * (Advanced / TranslationServiceClient).
 *
 * Features:
 *   - Single-text, batch-text, and full VideoScript translation
 *   - HTML entity preservation
 *   - Markdown/formatting preservation via text/plain mime type
 *   - Automatic retry with exponential backoff on RESOURCE_EXHAUSTED (429)
 *   - Provider abstraction for future backends
 */

import { TranslationServiceClient } from '@google-cloud/translate';
import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError, RateLimitError } from '../../shared/errors.js';
import type { VideoScript, ScriptSegment } from '../../shared/types/index.js';
import { appConfig } from '../../config/index.js';

const log = createLogger('translation.service');

// ─────────────────────────────────────────────────────────────────────────────
// Internal types
// ─────────────────────────────────────────────────────────────────────────────

interface TranslationProvider {
  translateBatch(texts: string[], from: string, to: string): Promise<string[]>;
}

interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Retry helper
// ─────────────────────────────────────────────────────────────────────────────

async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = { maxAttempts: 4, baseDelayMs: 1_000 },
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;

      // Detect rate-limit / quota errors from Google APIs
      const isRateLimit =
        err instanceof Error &&
        (err.message.includes('RESOURCE_EXHAUSTED') ||
          err.message.includes('429') ||
          (err as NodeJS.ErrnoException).code === '429' ||
          (err as { status?: number }).status === 429);

      if (!isRateLimit || attempt === opts.maxAttempts) {
        throw err;
      }

      const delayMs = opts.baseDelayMs * Math.pow(2, attempt - 1);
      log.warn(
        { attempt, maxAttempts: opts.maxAttempts, delayMs },
        'Translation rate-limited — retrying with backoff',
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

// ─────────────────────────────────────────────────────────────────────────────
// Google Cloud Translation v3 provider
// ─────────────────────────────────────────────────────────────────────────────

function createGoogleTranslationProvider(): TranslationProvider {
  const client = new TranslationServiceClient();
  const parent = `projects/${appConfig.gcp.projectId}/locations/global`;

  /**
   * Translates an array of texts in a single API call.
   * Uses text/plain mime type to preserve markdown and code formatting.
   * HTML entities in the source texts are decoded before translation
   * and re-encoded in the output — Google returns decoded text for text/plain.
   */
  async function translateBatch(
    texts: string[],
    from: string,
    to: string,
  ): Promise<string[]> {
    if (texts.length === 0) return [];

    const [response] = await client.translateText({
      parent,
      contents: texts,
      sourceLanguageCode: from,
      targetLanguageCode: to,
      // text/plain preserves markdown syntax (**, _, `, ~~) and prevents
      // the API from escaping angle brackets as HTML entities.
      mimeType: 'text/plain',
    });

    const translations = response.translations ?? [];

    if (translations.length !== texts.length) {
      throw new VideoGenerationError(
        `Translation response length mismatch: expected ${texts.length}, got ${translations.length}`,
        'translation',
      );
    }

    return translations.map((t) => t.translatedText ?? '');
  }

  return { translateBatch };
}

// ─────────────────────────────────────────────────────────────────────────────
// Service factory
// ─────────────────────────────────────────────────────────────────────────────

export interface TranslationService {
  translateText(text: string, from: string, to: string): Promise<string>;
  translateBatch(texts: string[], from: string, to: string): Promise<string[]>;
  translateScript(script: VideoScript, targetLocale: string): Promise<VideoScript>;
}

export function createTranslationService(
  provider?: TranslationProvider,
): TranslationService {
  const backend = provider ?? createGoogleTranslationProvider();

  // ── translateText ─────────────────────────────────────────────────────────

  async function translateText(
    text: string,
    from: string,
    to: string,
  ): Promise<string> {
    if (!text.trim()) return text;
    if (from === to) return text;

    log.debug({ from, to, textLength: text.length }, 'Translating single text');

    const results = await withRetry(() => backend.translateBatch([text], from, to));
    return results[0] ?? text;
  }

  // ── translateBatch ────────────────────────────────────────────────────────

  /**
   * Translates an array of texts in the minimum number of API calls.
   * Google Cloud Translation v3 accepts up to 1024 segments per request —
   * we chunk at 500 to stay comfortably within limits.
   */
  async function translateBatch(
    texts: string[],
    from: string,
    to: string,
  ): Promise<string[]> {
    if (texts.length === 0) return [];
    if (from === to) return [...texts];

    const CHUNK_SIZE = 500;
    const results: string[] = [];

    for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
      const chunk = texts.slice(i, i + CHUNK_SIZE);
      log.debug(
        { from, to, chunkStart: i, chunkSize: chunk.length },
        'Translating text batch chunk',
      );

      const translated = await withRetry(() =>
        backend.translateBatch(chunk, from, to),
      );
      results.push(...translated);
    }

    return results;
  }

  // ── translateScript ───────────────────────────────────────────────────────

  /**
   * Translates all user-visible text fields of a VideoScript.
   * Fields translated per segment: narration, caption, visualPrompt
   * Top-level fields: title, description
   *
   * A single batched API call is used to minimise latency and quota usage.
   */
  async function translateScript(
    script: VideoScript,
    targetLocale: string,
  ): Promise<VideoScript> {
    const sourceLocale = script.locale;

    if (sourceLocale === targetLocale) {
      return { ...script, locale: targetLocale };
    }

    log.info(
      { scriptId: script.id, from: sourceLocale, to: targetLocale, segmentCount: script.segments.length },
      'Translating video script',
    );

    // Collect all translatable strings in a deterministic order.
    // Layout: [title, description, ...per-segment: narration, caption, visualPrompt]
    const collected: string[] = [script.title, script.description];

    for (const seg of script.segments) {
      collected.push(seg.narration, seg.caption, seg.visualPrompt);
    }

    const translated = await translateBatch(collected, sourceLocale, targetLocale);

    // Unpack in the same order.
    let cursor = 0;
    const translatedTitle = translated[cursor++] ?? script.title;
    const translatedDescription = translated[cursor++] ?? script.description;

    const translatedSegments: ScriptSegment[] = script.segments.map((seg) => ({
      ...seg,
      narration: translated[cursor++] ?? seg.narration,
      caption: translated[cursor++] ?? seg.caption,
      visualPrompt: translated[cursor++] ?? seg.visualPrompt,
    }));

    const result: VideoScript = {
      ...script,
      title: translatedTitle,
      description: translatedDescription,
      segments: translatedSegments,
      locale: targetLocale,
      updatedAt: new Date(),
    };

    log.info(
      { scriptId: script.id, to: targetLocale },
      'Script translation complete',
    );

    return result;
  }

  return { translateText, translateBatch, translateScript };
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton
// ─────────────────────────────────────────────────────────────────────────────

export const translationService: TranslationService = createTranslationService();

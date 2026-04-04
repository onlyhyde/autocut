/**
 * Text-to-Speech Service
 *
 * Synthesises speech from text or a full VideoScript using
 * Google Cloud Text-to-Speech (WaveNet voices).
 *
 * Audio pipeline:
 *   Per-segment synthesis  →  LINEAR16 PCM buffers
 *   Concatenate with silence gaps
 *   Convert final buffer to MP3 for storage
 *
 * GCS upload path: gs://<bucket>/audio/<contentId>/<locale>/narration.mp3
 */

import { TextToSpeechClient } from '@google-cloud/text-to-speech';
import { Storage } from '@google-cloud/storage';
import { writeFile, readFile, unlink, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';
import type { VideoScript } from '../../shared/types/index.js';
import { appConfig } from '../../config/index.js';

const log = createLogger('tts.service');

// ─────────────────────────────────────────────────────────────────────────────
// Voice profile mapping
// BCP-47 locale → Google Cloud TTS WaveNet voice name
// ─────────────────────────────────────────────────────────────────────────────

const VOICE_PROFILES: Record<string, string> = {
  'ko-KR': 'ko-KR-Wavenet-A',
  'ko':    'ko-KR-Wavenet-A',
  'en-US': 'en-US-Wavenet-F',
  'en-GB': 'en-GB-Wavenet-F',
  'en':    'en-US-Wavenet-F',
  'ja-JP': 'ja-JP-Wavenet-B',
  'ja':    'ja-JP-Wavenet-B',
  'zh-TW': 'cmn-TW-Wavenet-A',
  'zh-CN': 'cmn-CN-Wavenet-D',
  'zh':    'cmn-CN-Wavenet-D',
  'es-ES': 'es-ES-Wavenet-C',
  'es':    'es-ES-Wavenet-C',
  'fr-FR': 'fr-FR-Wavenet-E',
  'fr':    'fr-FR-Wavenet-E',
  'de-DE': 'de-DE-Wavenet-F',
  'de':    'de-DE-Wavenet-F',
  'pt-BR': 'pt-BR-Wavenet-E',
  'pt':    'pt-BR-Wavenet-E',
  'id-ID': 'id-ID-Wavenet-C',
  'id':    'id-ID-Wavenet-C',
  'th-TH': 'th-TH-Wavenet-C',
  'th':    'th-TH-Wavenet-C',
  'vi-VN': 'vi-VN-Wavenet-D',
  'vi':    'vi-VN-Wavenet-D',
};

/**
 * Resolves the voice name for a given BCP-47 locale.
 * Falls back to the configured default voice if the locale is unknown.
 */
function resolveVoice(locale: string, override?: string): string {
  if (override) return override;
  // Exact match first, then language-only prefix
  return (
    VOICE_PROFILES[locale] ??
    VOICE_PROFILES[locale.split('-')[0] ?? ''] ??
    appConfig.gcp.ttsDefaultVoice
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SSML builder
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Wraps plain text in SSML for improved prosody.
 * Uses <break> after sentences and a <prosody> envelope to set a natural rate.
 */
function buildSsml(text: string): string {
  // Normalise newlines → sentence breaks
  const sanitised = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  return `<speak><prosody rate="medium">${sanitised}</prosody></speak>`;
}

/**
 * Builds an SSML document for an entire script with appropriate pauses
 * between segments (500 ms between segments).
 */
function buildScriptSsml(
  texts: string[],
  pauseMs = 500,
): string {
  const body = texts
    .map((t) => {
      const sanitised = t
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
      return `<prosody rate="medium">${sanitised}</prosody>`;
    })
    .join(`<break time="${pauseMs}ms"/>`);

  return `<speak>${body}</speak>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// PCM silence buffer helper
// LINEAR16 samples are little-endian signed 16-bit integers at 24000 Hz
// ─────────────────────────────────────────────────────────────────────────────

const SAMPLE_RATE = 24_000; // Hz (Google TTS default for WaveNet LINEAR16)

function silenceBuffer(durationMs: number): Buffer {
  const samples = Math.ceil((SAMPLE_RATE * durationMs) / 1_000);
  return Buffer.alloc(samples * 2, 0); // 2 bytes per sample
}

// ─────────────────────────────────────────────────────────────────────────────
// GCS helpers
// ─────────────────────────────────────────────────────────────────────────────

async function uploadBufferToGcs(
  buffer: Buffer,
  gcsPath: string,
  contentType: string,
): Promise<string> {
  const storage = new Storage();
  const bucket = storage.bucket(appConfig.gcp.gcsBucketName);
  const file = bucket.file(gcsPath);

  await file.save(buffer, {
    metadata: { contentType },
    resumable: false,
  });

  const gcsUri = `gs://${appConfig.gcp.gcsBucketName}/${gcsPath}`;
  log.debug({ gcsUri, sizeBytes: buffer.length }, 'Uploaded audio buffer to GCS');
  return gcsUri;
}

// ─────────────────────────────────────────────────────────────────────────────
// TTS Service
// ─────────────────────────────────────────────────────────────────────────────

export interface TtsService {
  synthesizeSpeech(text: string, locale: string, voice?: string): Promise<Buffer>;
  synthesizeScript(script: VideoScript, locale: string): Promise<string>;
}

export function createTtsService(): TtsService {
  const client = new TextToSpeechClient();

  // ── synthesizeSpeech ──────────────────────────────────────────────────────

  /**
   * Synthesises a single text string and returns a LINEAR16 PCM audio buffer.
   * Use this for per-segment audio when precise timing control is needed.
   */
  async function synthesizeSpeech(
    text: string,
    locale: string,
    voice?: string,
  ): Promise<Buffer> {
    if (!text.trim()) return Buffer.alloc(0);

    const voiceName = resolveVoice(locale, voice);
    const ssml = buildSsml(text);

    log.debug({ locale, voice: voiceName, textLength: text.length }, 'Synthesising speech');

    const [response] = await client.synthesizeSpeech({
      input: { ssml },
      voice: {
        languageCode: locale,
        name: voiceName,
      },
      audioConfig: {
        audioEncoding: 'LINEAR16' as const,
        sampleRateHertz: SAMPLE_RATE,
        // Slight boost for content creation context
        speakingRate: 1.0,
        pitch: 0.0,
      },
    });

    if (!response.audioContent) {
      throw new VideoGenerationError(
        `TTS returned empty audio content for locale ${locale}`,
        'tts_synthesis',
      );
    }

    return Buffer.from(
      typeof response.audioContent === 'string'
        ? Buffer.from(response.audioContent, 'base64')
        : response.audioContent,
    );
  }

  // ── synthesizeScript ──────────────────────────────────────────────────────

  /**
   * Synthesises narration audio for an entire VideoScript.
   *
   * Strategy:
   *   1. Collect all segment narration texts.
   *   2. Build a single SSML document with inter-segment pauses.
   *   3. Request MP3 directly (better for storage and streaming).
   *   4. Upload to GCS and return the GCS URI.
   *
   * Returns: GCS URI of the uploaded MP3 file.
   */
  async function synthesizeScript(
    script: VideoScript,
    locale: string,
  ): Promise<string> {
    if (script.segments.length === 0) {
      throw new VideoGenerationError(
        `Script ${script.id} has no segments to synthesise`,
        'tts_synthesis',
        script.id,
      );
    }

    const voiceName = resolveVoice(locale);
    const narrationTexts = script.segments.map((s) => s.narration);
    const ssml = buildScriptSsml(narrationTexts, 600);

    log.info(
      {
        scriptId: script.id,
        locale,
        voice: voiceName,
        segmentCount: script.segments.length,
      },
      'Synthesising full script narration',
    );

    const [response] = await client.synthesizeSpeech({
      input: { ssml },
      voice: {
        languageCode: locale,
        name: voiceName,
      },
      audioConfig: {
        audioEncoding: 'MP3' as const,
        sampleRateHertz: 24_000,
        speakingRate: 1.0,
        pitch: 0.0,
      },
    });

    if (!response.audioContent) {
      throw new VideoGenerationError(
        `TTS returned empty audio content for script ${script.id}`,
        'tts_synthesis',
        script.id,
      );
    }

    const audioBuffer = Buffer.from(
      typeof response.audioContent === 'string'
        ? Buffer.from(response.audioContent, 'base64')
        : response.audioContent,
    );

    const gcsPath = `audio/${script.id}/${locale}/narration.mp3`;
    const gcsUri = await uploadBufferToGcs(audioBuffer, gcsPath, 'audio/mpeg');

    log.info(
      { scriptId: script.id, locale, gcsUri, sizeBytes: audioBuffer.length },
      'Script narration synthesised and uploaded',
    );

    return gcsUri;
  }

  return { synthesizeSpeech, synthesizeScript };
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton
// ─────────────────────────────────────────────────────────────────────────────

export const ttsService: TtsService = createTtsService();

// ─────────────────────────────────────────────────────────────────────────────
// Re-export voice resolution for use by subtitle generator / workers
// ─────────────────────────────────────────────────────────────────────────────

export { resolveVoice };

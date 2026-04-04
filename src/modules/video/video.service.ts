/**
 * Video Service
 *
 * Orchestrates the full video generation pipeline for a single piece of
 * content:
 *
 *  1. generateVideo   – call Veo 2 (with Gemini CLI fallback) to render raw clip
 *  2. postProcessVideo – subtitle burn, audio mix, format conversion via FFmpeg
 *  3. validateVideo   – quality gate checks before delivery
 *
 * The service is constructed with concrete adapter and processor instances so
 * that the dependencies are injectable and testable.
 */

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';
import type { VideoScript, ContentAsset } from '../../shared/types/index.js';

import { Veo2Adapter } from './veo2.adapter.js';
import { GeminiCliAdapter } from './gemini-cli.adapter.js';
import { FFmpegProcessor, type ComposeInput } from './ffmpeg.processor.js';
import { QualityGate, type QualityResult, type QualityExpectations } from './quality-gate.js';

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

/**
 * A raw video clip returned by the generation model before any post-processing.
 * Aliased from ContentAsset to make the pipeline stages explicit.
 */
export type VideoAsset = ContentAsset;

/**
 * The final, fully-composed and validated video ready for upload.
 */
export interface FinalVideo {
  /** Unique identifier for this render */
  id: string;
  /** Absolute local file path to the composed MP4 */
  localPath: string;
  /** GCS URI for the source raw clip */
  sourceUri: string;
  /** Locale this video was composed for */
  locale: string;
  /** Duration in seconds as measured by ffprobe */
  durationSeconds: number;
  /** File size in bytes */
  sizeBytes: number;
  createdAt: Date;
}

export interface VideoServiceOptions {
  /** Override the temp directory used for intermediate files */
  tempDir?: string;
  /** Narration audio path used during post-processing */
  narrationPath: string;
  /** Background music path used during post-processing */
  bgmPath: string;
  /** ASS subtitle file path for burn-in */
  subtitlePath: string;
  /** Quality expectations to validate against */
  qualityExpectations?: Partial<QualityExpectations>;
}

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const log = createLogger('video.service');

// ─────────────────────────────────────────────
// VideoService
// ─────────────────────────────────────────────

export class VideoService {
  private readonly veo2: Veo2Adapter;
  private readonly geminiCli: GeminiCliAdapter;
  private readonly ffmpeg: FFmpegProcessor;
  private readonly qualityGate: QualityGate;
  private readonly tempDir: string;

  constructor(
    veo2?: Veo2Adapter,
    geminiCli?: GeminiCliAdapter,
    ffmpegProcessor?: FFmpegProcessor,
    qualityGate?: QualityGate,
    tempDir?: string,
  ) {
    this.veo2 = veo2 ?? new Veo2Adapter();
    this.geminiCli = geminiCli ?? new GeminiCliAdapter();
    this.ffmpeg = ffmpegProcessor ?? new FFmpegProcessor(tempDir);
    this.qualityGate = qualityGate ?? new QualityGate();
    this.tempDir = tempDir ?? tmpdir();
  }

  /**
   * Renders a raw video clip from the given script.
   *
   * Attempts Veo 2 first; falls back to Gemini CLI if Veo 2 is unavailable
   * or returns an error. Returns a ContentAsset pointing to the raw GCS clip.
   */
  async generateVideo(script: VideoScript): Promise<VideoAsset> {
    log.info({ scriptId: script.id, title: script.title }, 'Starting video generation');
    const startMs = Date.now();

    // ── Try Veo 2 ────────────────────────────
    try {
      const prompt = this.veo2.buildVideoPrompt(script);
      log.debug({ scriptId: script.id, prompt: prompt.prompt.slice(0, 100) }, 'Veo 2 prompt built');

      const operationId = await this.veo2.generateVideo(prompt);
      const asset = await this.veo2.pollOperation(operationId);

      log.info(
        { scriptId: script.id, gcsUri: asset.storageUri, elapsedMs: Date.now() - startMs },
        'Veo 2 generation succeeded',
      );
      return asset;
    } catch (veo2Err) {
      const message = veo2Err instanceof Error ? veo2Err.message : String(veo2Err);
      log.warn({ scriptId: script.id, err: message }, 'Veo 2 generation failed, trying Gemini CLI fallback');
    }

    // ── Fallback: Gemini CLI ──────────────────
    try {
      const cliAvailable = await this.geminiCli.healthCheck();
      if (!cliAvailable) {
        throw new VideoGenerationError(
          'Gemini CLI binary not found on PATH',
          'video_render',
        );
      }

      const prompt = this.geminiCli.buildVideoPrompt(script);
      const asset = await this.geminiCli.generateVideo(prompt);

      log.info(
        { scriptId: script.id, gcsUri: asset.storageUri, elapsedMs: Date.now() - startMs },
        'Gemini CLI fallback generation succeeded',
      );
      return asset;
    } catch (cliErr) {
      const message = cliErr instanceof Error ? cliErr.message : String(cliErr);
      log.error({ scriptId: script.id, err: message }, 'Gemini CLI fallback also failed');

      throw new VideoGenerationError(
        `Video generation failed via all adapters: ${message}`,
        'video_render',
        script.id,
        cliErr instanceof Error ? cliErr : undefined,
      );
    }
  }

  /**
   * Runs the FFmpeg post-processing pipeline on the raw video asset.
   *
   * Downloads the raw clip (assumes videoPath is a local path or pre-downloaded
   * from GCS), burns subtitles, mixes audio, and encodes to final delivery format.
   */
  async postProcessVideo(
    asset: VideoAsset,
    script: VideoScript,
    locale: string,
    options: VideoServiceOptions,
  ): Promise<FinalVideo> {
    const finalId = randomUUID();
    const outputPath = join(
      options.tempDir ?? this.tempDir,
      `final-${finalId}.mp4`,
    );

    log.info(
      { assetId: asset.id, scriptId: script.id, locale, outputPath },
      'Starting FFmpeg post-processing',
    );
    const startMs = Date.now();

    // Resolve the raw video to a local path.
    // When the storageUri is a GCS path the caller is responsible for
    // downloading it to a local temp file before calling this method.
    const rawVideoPath = asset.storageUri.startsWith('gs://')
      ? this.resolveGcsToLocal(asset.storageUri)
      : asset.storageUri;

    const composeInput: ComposeInput = {
      videoPath: rawVideoPath,
      subtitlePath: options.subtitlePath,
      narrationPath: options.narrationPath,
      bgmPath: options.bgmPath,
      outputPath,
      onProgress: (percent) => {
        log.debug({ scriptId: script.id, locale, percent }, 'Post-processing progress');
      },
    };

    try {
      await this.ffmpeg.composeFinalVideo(composeInput);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new VideoGenerationError(
        `Post-processing failed for script ${script.id}: ${message}`,
        'ffmpeg_compose',
        script.id,
        err instanceof Error ? err : undefined,
      );
    }

    // Stat the output file to capture size
    const { promises: fs } = await import('node:fs');
    const stat = await fs.stat(outputPath);

    const finalVideo: FinalVideo = {
      id: finalId,
      localPath: outputPath,
      sourceUri: asset.storageUri,
      locale,
      durationSeconds: script.estimatedDurationSeconds,
      sizeBytes: stat.size,
      createdAt: new Date(),
    };

    log.info(
      {
        scriptId: script.id,
        locale,
        outputPath,
        sizeBytes: stat.size,
        elapsedMs: Date.now() - startMs,
      },
      'Post-processing complete',
    );

    return finalVideo;
  }

  /**
   * Validates the final video against quality expectations.
   * Throws VideoGenerationError if critical checks fail.
   */
  async validateVideo(
    video: FinalVideo,
    expectations?: Partial<QualityExpectations>,
  ): Promise<QualityResult> {
    log.info({ videoId: video.id, localPath: video.localPath }, 'Running quality gate');

    const qualityExpectations: QualityExpectations = {
      expectedWidth: 1080,
      expectedHeight: 1920,
      expectedDurationSeconds: video.durationSeconds,
      durationToleranceFraction: 0.10,
      ...expectations,
    };

    const result = await this.qualityGate.validate(video.localPath, qualityExpectations);

    if (!result.passed) {
      const issueMessages = result.issues.map((i) => i.message).join('; ');
      log.error(
        { videoId: video.id, score: result.score, issues: result.issues },
        'Video failed quality gate',
      );
      throw new VideoGenerationError(
        `Video quality gate failed (score ${result.score}/100): ${issueMessages}`,
        'ffmpeg_compose',
        video.id,
      );
    }

    log.info(
      { videoId: video.id, score: result.score },
      'Video passed quality gate',
    );

    return result;
  }

  // ── Private helpers ───────────────────────────

  /**
   * Translates a GCS URI to the expected local download path.
   * The actual download must be performed by the caller / worker
   * before invoking postProcessVideo. This helper constructs the
   * conventional local temp path so callers and this service agree on it.
   */
  private resolveGcsToLocal(gcsUri: string): string {
    // gs://bucket/path/to/video.mp4 → /tmp/autocut-gcs-<hash>.mp4
    const parts = gcsUri.replace('gs://', '').split('/');
    const filename = parts[parts.length - 1] ?? 'video.mp4';
    return join(this.tempDir, `gcs-${filename}`);
  }
}

// ─────────────────────────────────────────────
// Singleton factory
// ─────────────────────────────────────────────

let _instance: VideoService | null = null;

/**
 * Returns the shared VideoService singleton.
 * Call once at application startup; subsequent calls return the same instance.
 */
export function getVideoService(): VideoService {
  if (!_instance) {
    _instance = new VideoService();
  }
  return _instance;
}

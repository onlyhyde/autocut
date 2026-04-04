/**
 * FFmpeg Processor
 *
 * Post-processing pipeline for generated video clips:
 *  1. Burn ASS subtitles into the video stream
 *  2. Mix narration audio with background music
 *  3. Re-encode to 9:16 H.264 / AAC MP4
 *
 * Uses fluent-ffmpeg for a declarative command-builder API and exposes a
 * `composeFinalVideo` method that chains all three steps.
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

import ffmpeg from 'fluent-ffmpeg';

import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface FormatOptions {
  /** Target width in pixels (default 1080 for 9:16) */
  width?: number;
  /** Target height in pixels (default 1920 for 9:16) */
  height?: number;
  /** Video codec (default libx264) */
  videoCodec?: string;
  /** Audio codec (default aac) */
  audioCodec?: string;
  /** CRF quality level 0-51 (default 23) */
  crf?: number;
  /** Target frames-per-second (default 30) */
  fps?: number;
  /** Audio bitrate (default 128k) */
  audioBitrate?: string;
}

export interface ComposeInput {
  /** Raw video file path (from Veo 2 or GCS download) */
  videoPath: string;
  /** ASS subtitle file path */
  subtitlePath: string;
  /** Synthesised narration audio file path */
  narrationPath: string;
  /** Background music file path */
  bgmPath: string;
  /** Final output file path */
  outputPath: string;
  /** Volume level for narration (0.0 - 1.0, default 1.0) */
  narrationVolume?: number;
  /** Volume level for BGM (0.0 - 1.0, default 0.15) */
  bgmVolume?: number;
  /** Optional format options */
  formatOptions?: FormatOptions;
  /** Progress callback invoked with 0-100 percentage */
  onProgress?: (percent: number) => void;
}

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const DEFAULT_WIDTH = 1080;
const DEFAULT_HEIGHT = 1920;
const DEFAULT_VIDEO_CODEC = 'libx264';
const DEFAULT_AUDIO_CODEC = 'aac';
const DEFAULT_CRF = 23;
const DEFAULT_FPS = 30;
const DEFAULT_AUDIO_BITRATE = '128k';
const DEFAULT_NARRATION_VOLUME = 1.0;
const DEFAULT_BGM_VOLUME = 0.15;

const log = createLogger('ffmpeg.processor');

// ─────────────────────────────────────────────
// FFmpegProcessor class
// ─────────────────────────────────────────────

export class FFmpegProcessor {
  private readonly tempDir: string;

  constructor(tempDir?: string) {
    this.tempDir = tempDir ?? tmpdir();
  }

  /**
   * Burns ASS-format subtitles into the video using the `ass` filter.
   * Returns the path to the output file.
   */
  async burnSubtitles(
    videoPath: string,
    subtitlePath: string,
    outputPath: string,
  ): Promise<string> {
    await this.ensureOutputDir(outputPath);

    log.info({ videoPath, subtitlePath, outputPath }, 'Burning subtitles');

    await new Promise<void>((resolve, reject) => {
      ffmpeg(videoPath)
        .videoFilters(`ass=${escapeFilterPath(subtitlePath)}`)
        .outputOptions(['-c:a', 'copy'])
        .output(outputPath)
        .on('start', (cmd) => log.debug({ cmd }, 'ffmpeg subtitle command started'))
        .on('error', (err) => {
          log.error({ err, videoPath, subtitlePath }, 'burnSubtitles failed');
          reject(
            new VideoGenerationError(
              `Subtitle burn failed: ${err.message}`,
              'ffmpeg_compose',
              undefined,
              err,
            ),
          );
        })
        .on('end', () => {
          log.debug({ outputPath }, 'Subtitle burn complete');
          resolve();
        })
        .run();
    });

    return outputPath;
  }

  /**
   * Mixes a narration track with a background music track into the final audio
   * stream of the video. The BGM is looped if shorter than the video.
   * Returns the path to the output file.
   */
  async mixAudio(
    videoPath: string,
    narrationPath: string,
    bgmPath: string,
    outputPath: string,
    narrationVolume = DEFAULT_NARRATION_VOLUME,
    bgmVolume = DEFAULT_BGM_VOLUME,
  ): Promise<string> {
    await this.ensureOutputDir(outputPath);

    log.info({ videoPath, narrationPath, bgmPath, outputPath }, 'Mixing audio');

    // amix filter: input 0 = narration, input 1 = BGM (looped)
    // We strip the original video audio and replace with the mix.
    const amixFilter =
      `[1:a]aloop=loop=-1:size=2e+09,volume=${bgmVolume}[bgm];` +
      `[0:a]volume=${narrationVolume}[narr];` +
      `[narr][bgm]amix=inputs=2:duration=first:dropout_transition=3[aout]`;

    await new Promise<void>((resolve, reject) => {
      ffmpeg()
        .input(narrationPath)
        .input(bgmPath)
        .input(videoPath)
        .complexFilter(amixFilter, ['aout'])
        .map('[aout]')
        .map('2:v')
        .outputOptions(['-c:v', 'copy', '-shortest'])
        .output(outputPath)
        .on('start', (cmd) => log.debug({ cmd }, 'ffmpeg audio mix command started'))
        .on('error', (err) => {
          log.error({ err }, 'mixAudio failed');
          reject(
            new VideoGenerationError(
              `Audio mix failed: ${err.message}`,
              'ffmpeg_compose',
              undefined,
              err,
            ),
          );
        })
        .on('end', () => {
          log.debug({ outputPath }, 'Audio mix complete');
          resolve();
        })
        .run();
    });

    return outputPath;
  }

  /**
   * Converts the input video to 9:16 H.264 / AAC MP4.
   * Pads or scales to fit the target resolution without distorting.
   */
  async convertFormat(
    inputPath: string,
    outputPath: string,
    opts: FormatOptions = {},
  ): Promise<string> {
    await this.ensureOutputDir(outputPath);

    const width = opts.width ?? DEFAULT_WIDTH;
    const height = opts.height ?? DEFAULT_HEIGHT;
    const videoCodec = opts.videoCodec ?? DEFAULT_VIDEO_CODEC;
    const audioCodec = opts.audioCodec ?? DEFAULT_AUDIO_CODEC;
    const crf = opts.crf ?? DEFAULT_CRF;
    const fps = opts.fps ?? DEFAULT_FPS;
    const audioBitrate = opts.audioBitrate ?? DEFAULT_AUDIO_BITRATE;

    // Scale to fill, crop to exact target dimensions
    const scaleFilter =
      `scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height}`;

    log.info({ inputPath, outputPath, width, height, videoCodec }, 'Converting video format');

    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputPath)
        .videoFilters(scaleFilter)
        .videoCodec(videoCodec)
        .audioCodec(audioCodec)
        .outputOptions([
          `-crf ${crf}`,
          `-r ${fps}`,
          `-b:a ${audioBitrate}`,
          '-movflags +faststart',
          '-pix_fmt yuv420p',
        ])
        .output(outputPath)
        .on('start', (cmd) => log.debug({ cmd }, 'ffmpeg format convert command started'))
        .on('error', (err) => {
          log.error({ err, inputPath }, 'convertFormat failed');
          reject(
            new VideoGenerationError(
              `Format conversion failed: ${err.message}`,
              'ffmpeg_compose',
              undefined,
              err,
            ),
          );
        })
        .on('end', () => {
          log.debug({ outputPath }, 'Format conversion complete');
          resolve();
        })
        .run();
    });

    return outputPath;
  }

  /**
   * Full post-processing pipeline:
   *  1. Burn subtitles
   *  2. Mix narration + BGM audio
   *  3. Convert to 9:16 H.264 AAC MP4
   *
   * Intermediate temp files are cleaned up on completion or error.
   */
  async composeFinalVideo(input: ComposeInput): Promise<string> {
    const tmpFiles: string[] = [];

    const makeTmp = (suffix: string): string => {
      const p = join(this.tempDir, `autocut-${randomUUID()}${suffix}`);
      tmpFiles.push(p);
      return p;
    };

    const report = (stage: string, percent: number): void => {
      if (input.onProgress) {
        input.onProgress(Math.round(percent));
      }
      log.debug({ stage, percent }, 'Video compose progress');
    };

    try {
      report('subtitles', 0);

      const subtitledPath = makeTmp('.mp4');
      await this.burnSubtitles(input.videoPath, input.subtitlePath, subtitledPath);
      report('subtitles', 33);

      const audioMixedPath = makeTmp('.mp4');
      await this.mixAudio(
        subtitledPath,
        input.narrationPath,
        input.bgmPath,
        audioMixedPath,
        input.narrationVolume ?? DEFAULT_NARRATION_VOLUME,
        input.bgmVolume ?? DEFAULT_BGM_VOLUME,
      );
      report('audio', 66);

      await this.convertFormat(input.videoPath, input.outputPath, input.formatOptions);
      // Replace the raw video input with the audio-mixed version for final encode
      // Re-run convertFormat on the fully mixed intermediate
      await this.convertFormat(audioMixedPath, input.outputPath, input.formatOptions);
      report('format', 100);

      log.info({ outputPath: input.outputPath }, 'Video composition complete');
      return input.outputPath;
    } catch (err) {
      log.error({ err, outputPath: input.outputPath }, 'Video composition failed');
      throw err;
    } finally {
      await this.cleanupTempFiles(tmpFiles);
    }
  }

  // ── Private helpers ───────────────────────────

  private async ensureOutputDir(filePath: string): Promise<void> {
    const dir = dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
  }

  private async cleanupTempFiles(paths: string[]): Promise<void> {
    await Promise.allSettled(
      paths.map(async (p) => {
        try {
          await fs.unlink(p);
          log.debug({ path: p }, 'Removed temp file');
        } catch {
          // Non-fatal: temp files will be cleaned by OS eventually
        }
      }),
    );
  }
}

// ─────────────────────────────────────────────
// Utility
// ─────────────────────────────────────────────

/**
 * Escapes a file path for use inside an ffmpeg filter graph string.
 * Colons and backslashes in Windows paths must be escaped.
 */
function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * Quality Gate
 *
 * Validates a composed video against platform delivery requirements:
 *  - Resolution: 1080 x 1920 (portrait 9:16)
 *  - Duration: within ±10 % of expected
 *  - File size: within per-platform limits
 *  - Video codec: H.264 (avc1)
 *  - Audio presence: at least one audio stream
 *
 * Each check is weighted; the final score (0-100) is the sum of weights
 * of all passing checks. The gate passes when score >= 70 and no critical
 * check has failed.
 */

import ffmpeg from 'fluent-ffmpeg';

import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface QualityExpectations {
  /** Expected width in pixels (default 1080) */
  expectedWidth?: number;
  /** Expected height in pixels (default 1920) */
  expectedHeight?: number;
  /** Expected duration in seconds */
  expectedDurationSeconds: number;
  /** Allowed duration deviation as a fraction (default 0.10 = ±10 %) */
  durationToleranceFraction?: number;
  /** Maximum allowed file size in bytes (default: YouTube limit 256 GB — use platform-specific) */
  maxFileSizeBytes?: number;
  /** Required video codec (default h264) */
  requiredVideoCodec?: string;
}

export type QualityCheckName =
  | 'resolution'
  | 'duration'
  | 'file_size'
  | 'video_codec'
  | 'audio_presence';

export interface QualityIssue {
  check: QualityCheckName;
  message: string;
  actual: string | number;
  expected: string | number;
  /** true = this failure alone causes the gate to fail regardless of score */
  critical: boolean;
}

export interface QualityResult {
  passed: boolean;
  score: number;
  issues: QualityIssue[];
  metadata: VideoMetadata;
}

export interface VideoMetadata {
  width: number;
  height: number;
  durationSeconds: number;
  fileSizeBytes: number;
  videoCodec: string;
  audioCodecPresent: boolean;
  fps: number;
  bitrate: number;
}

// ─────────────────────────────────────────────
// Check weights (must sum to 100)
// ─────────────────────────────────────────────

const CHECK_WEIGHTS: Record<QualityCheckName, number> = {
  resolution: 30,
  video_codec: 25,
  audio_presence: 20,
  duration: 15,
  file_size: 10,
};

// ─────────────────────────────────────────────
// Platform file-size limits (bytes)
// ─────────────────────────────────────────────

export const PLATFORM_MAX_SIZE_BYTES = {
  youtube: 256 * 1024 * 1024 * 1024, // 256 GB
  tiktok: 4 * 1024 * 1024 * 1024,    // 4 GB
  instagram: 4 * 1024 * 1024 * 1024, // 4 GB
} as const;

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const DEFAULT_EXPECTED_WIDTH = 1080;
const DEFAULT_EXPECTED_HEIGHT = 1920;
const DEFAULT_DURATION_TOLERANCE = 0.10;
const DEFAULT_MAX_FILE_SIZE_BYTES = PLATFORM_MAX_SIZE_BYTES.tiktok; // Most restrictive common limit
const DEFAULT_REQUIRED_CODEC = 'h264';
const PASSING_SCORE_THRESHOLD = 70;

const log = createLogger('quality-gate');

// ─────────────────────────────────────────────
// QualityGate class
// ─────────────────────────────────────────────

export class QualityGate {
  /**
   * Probes the video file with ffprobe and validates against the expectations.
   */
  async validate(videoPath: string, expected: QualityExpectations): Promise<QualityResult> {
    log.info({ videoPath }, 'Running quality gate validation');

    let metadata: VideoMetadata;
    try {
      metadata = await this.probeVideo(videoPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new VideoGenerationError(
        `ffprobe failed on ${videoPath}: ${message}`,
        'ffmpeg_compose',
        undefined,
        err instanceof Error ? err : undefined,
      );
    }

    const issues: QualityIssue[] = [];

    const expectedWidth = expected.expectedWidth ?? DEFAULT_EXPECTED_WIDTH;
    const expectedHeight = expected.expectedHeight ?? DEFAULT_EXPECTED_HEIGHT;
    const toleranceFraction = expected.durationToleranceFraction ?? DEFAULT_DURATION_TOLERANCE;
    const maxSizeBytes = expected.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
    const requiredCodec = expected.requiredVideoCodec ?? DEFAULT_REQUIRED_CODEC;

    // ── Resolution check ──────────────────────
    if (metadata.width !== expectedWidth || metadata.height !== expectedHeight) {
      issues.push({
        check: 'resolution',
        message: `Resolution mismatch: got ${metadata.width}x${metadata.height}, expected ${expectedWidth}x${expectedHeight}`,
        actual: `${metadata.width}x${metadata.height}`,
        expected: `${expectedWidth}x${expectedHeight}`,
        critical: true,
      });
    }

    // ── Duration check ────────────────────────
    const minDuration = expected.expectedDurationSeconds * (1 - toleranceFraction);
    const maxDuration = expected.expectedDurationSeconds * (1 + toleranceFraction);
    if (metadata.durationSeconds < minDuration || metadata.durationSeconds > maxDuration) {
      issues.push({
        check: 'duration',
        message:
          `Duration out of tolerance: got ${metadata.durationSeconds.toFixed(2)}s, ` +
          `expected ${minDuration.toFixed(2)}-${maxDuration.toFixed(2)}s`,
        actual: metadata.durationSeconds,
        expected: `${minDuration.toFixed(2)}-${maxDuration.toFixed(2)}`,
        critical: false,
      });
    }

    // ── File size check ───────────────────────
    if (metadata.fileSizeBytes > maxSizeBytes) {
      issues.push({
        check: 'file_size',
        message:
          `File too large: ${formatBytes(metadata.fileSizeBytes)} exceeds limit of ${formatBytes(maxSizeBytes)}`,
        actual: metadata.fileSizeBytes,
        expected: maxSizeBytes,
        critical: true,
      });
    }

    // ── Video codec check ─────────────────────
    const codecMatch =
      metadata.videoCodec.toLowerCase().includes(requiredCodec.toLowerCase()) ||
      requiredCodec.toLowerCase().includes(metadata.videoCodec.toLowerCase());

    if (!codecMatch) {
      issues.push({
        check: 'video_codec',
        message: `Video codec mismatch: got "${metadata.videoCodec}", expected "${requiredCodec}"`,
        actual: metadata.videoCodec,
        expected: requiredCodec,
        critical: true,
      });
    }

    // ── Audio presence check ──────────────────
    if (!metadata.audioCodecPresent) {
      issues.push({
        check: 'audio_presence',
        message: 'No audio stream found in video file',
        actual: 'none',
        expected: 'audio stream present',
        critical: false,
      });
    }

    // ── Score calculation ─────────────────────
    const failedChecks = new Set(issues.map((i) => i.check));
    const score = (Object.keys(CHECK_WEIGHTS) as QualityCheckName[]).reduce(
      (total, checkName) =>
        failedChecks.has(checkName) ? total : total + CHECK_WEIGHTS[checkName],
      0,
    );

    const hasCriticalFailure = issues.some((i) => i.critical);
    const passed = !hasCriticalFailure && score >= PASSING_SCORE_THRESHOLD;

    const result: QualityResult = { passed, score, issues, metadata };

    if (passed) {
      log.info({ videoPath, score, issueCount: issues.length }, 'Quality gate passed');
    } else {
      log.warn(
        { videoPath, score, issues: issues.map((i) => i.check), hasCriticalFailure },
        'Quality gate failed',
      );
    }

    return result;
  }

  // ── Private helpers ───────────────────────────

  private probeVideo(videoPath: string): Promise<VideoMetadata> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(videoPath, async (err, data) => {
        if (err) {
          reject(err);
          return;
        }

        try {
          const { promises: fs } = await import('node:fs');
          const stat = await fs.stat(videoPath);

          const videoStream = data.streams.find((s) => s.codec_type === 'video');
          const audioStream = data.streams.find((s) => s.codec_type === 'audio');

          if (!videoStream) {
            reject(new Error('No video stream found in file'));
            return;
          }

          const fps = parseFps(videoStream.r_frame_rate ?? '0/1');

          resolve({
            width: videoStream.width ?? 0,
            height: videoStream.height ?? 0,
            durationSeconds: parseFloat(data.format.duration?.toString() ?? '0'),
            fileSizeBytes: stat.size,
            videoCodec: videoStream.codec_name ?? 'unknown',
            audioCodecPresent: audioStream !== undefined,
            fps,
            bitrate: parseInt(data.format.bit_rate?.toString() ?? '0', 10),
          });
        } catch (statErr) {
          reject(statErr);
        }
      });
    });
  }
}

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────

function parseFps(rFrameRate: string): number {
  const parts = rFrameRate.split('/');
  if (parts.length === 2) {
    const num = parseFloat(parts[0] ?? '0');
    const den = parseFloat(parts[1] ?? '1');
    return den !== 0 ? num / den : 0;
  }
  return parseFloat(rFrameRate);
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(2)} ${units[unitIndex]}`;
}

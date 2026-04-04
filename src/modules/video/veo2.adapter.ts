/**
 * Veo 2 Adapter
 *
 * Calls the Vertex AI Veo 2 video generation model via its predictLongRunning
 * REST endpoint. Handles:
 *  - Application Default Credentials (ADC) via google-auth-library
 *  - Long-running operation (LRO) polling with exponential backoff
 *  - 5-minute total timeout with per-attempt error mapping
 */

import { google } from 'googleapis';

import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';
import { appConfig } from '../../config/index.js';
import type { VideoScript, ScriptSegment, ContentAsset } from '../../shared/types/index.js';

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface VeoPrompt {
  /** Main generation prompt describing the visual content */
  prompt: string;
  /** Target aspect ratio: portrait for short-form video */
  aspectRatio: '9:16' | '16:9' | '1:1';
  /** Duration in seconds (Veo 2 supports 5-8 s clips) */
  durationSeconds: number;
  /** Optional negative prompt to suppress unwanted content */
  negativePrompt?: string;
  /** Optional seed for reproducibility */
  seed?: number;
}

export interface VeoGenerationRequest {
  instances: Array<{
    prompt: string;
    image?: { bytesBase64Encoded?: string; gcsUri?: string };
  }>;
  parameters: {
    aspectRatio: string;
    durationSeconds: number;
    negativePrompt?: string;
    seed?: number;
    storageUri: string;
  };
}

export interface LroOperation {
  name: string;
  done?: boolean;
  error?: {
    code: number;
    message: string;
    details?: unknown[];
  };
  response?: {
    videos?: Array<{
      gcsUri: string;
      mimeType?: string;
    }>;
  };
}

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const MAX_TOTAL_WAIT_MS = 5 * 60 * 1000; // 5 minutes
const INITIAL_POLL_INTERVAL_MS = 5_000;
const MAX_POLL_INTERVAL_MS = 30_000;
const BACKOFF_MULTIPLIER = 1.5;

const log = createLogger('veo2.adapter');

// ─────────────────────────────────────────────
// Veo2Adapter class
// ─────────────────────────────────────────────

export class Veo2Adapter {
  private readonly region: string;
  private readonly projectId: string;
  private readonly outputBucket: string;

  constructor() {
    this.region = appConfig.gcp.region;
    this.projectId = appConfig.gcp.projectId;
    this.outputBucket = `gs://${appConfig.gcp.gcsBucketName}/veo2-output`;
  }

  /**
   * Submits a video generation request to Veo 2 and returns the operation ID.
   * The caller must poll the operation using `pollOperation`.
   */
  async generateVideo(prompt: VeoPrompt): Promise<string> {
    const url = this.buildEndpointUrl();

    const requestBody: VeoGenerationRequest = {
      instances: [{ prompt: prompt.prompt }],
      parameters: {
        aspectRatio: prompt.aspectRatio,
        durationSeconds: prompt.durationSeconds,
        storageUri: this.outputBucket,
        ...(prompt.negativePrompt ? { negativePrompt: prompt.negativePrompt } : {}),
        ...(prompt.seed !== undefined ? { seed: prompt.seed } : {}),
      },
    };

    log.info(
      { region: this.region, projectId: this.projectId, durationSeconds: prompt.durationSeconds },
      'Submitting Veo 2 generation request',
    );

    const accessToken = await this.getAccessToken();

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const body = await response.text();
      log.error({ statusCode: response.status, body }, 'Veo 2 generation request failed');
      throw new VideoGenerationError(
        `Veo 2 API error ${response.status}: ${body}`,
        'video_render',
        undefined,
      );
    }

    const operation = (await response.json()) as LroOperation;
    const operationId = operation.name;

    log.info({ operationId }, 'Veo 2 LRO submitted successfully');
    return operationId;
  }

  /**
   * Polls the Vertex AI long-running operation until it completes or times out.
   * Uses exponential backoff between polls.
   */
  async pollOperation(operationId: string): Promise<ContentAsset> {
    const startTime = Date.now();
    let intervalMs = INITIAL_POLL_INTERVAL_MS;

    log.info({ operationId }, 'Polling Veo 2 LRO');

    while (true) {
      const elapsed = Date.now() - startTime;

      if (elapsed >= MAX_TOTAL_WAIT_MS) {
        throw new VideoGenerationError(
          `Veo 2 operation timed out after ${MAX_TOTAL_WAIT_MS / 1000}s: ${operationId}`,
          'video_render',
        );
      }

      await sleep(intervalMs);

      const operation = await this.fetchOperation(operationId);

      if (operation.error) {
        log.error(
          { operationId, code: operation.error.code, message: operation.error.message },
          'Veo 2 LRO returned error',
        );
        throw new VideoGenerationError(
          `Veo 2 generation failed (code ${operation.error.code}): ${operation.error.message}`,
          'video_render',
        );
      }

      if (operation.done) {
        const videos = operation.response?.videos;
        if (!videos || videos.length === 0) {
          throw new VideoGenerationError(
            `Veo 2 LRO completed but returned no videos: ${operationId}`,
            'video_render',
          );
        }

        const video = videos[0]!;
        log.info({ operationId, gcsUri: video.gcsUri }, 'Veo 2 generation complete');

        const asset: ContentAsset = {
          id: operationId.split('/').pop() ?? operationId,
          type: 'video',
          storageUri: video.gcsUri,
          mimeType: video.mimeType ?? 'video/mp4',
          sizeBytes: 0, // Size resolved after download / ffprobe
          createdAt: new Date(),
        };

        return asset;
      }

      // Exponential backoff capped at MAX_POLL_INTERVAL_MS
      intervalMs = Math.min(intervalMs * BACKOFF_MULTIPLIER, MAX_POLL_INTERVAL_MS);
      log.debug({ operationId, elapsedMs: elapsed, nextPollMs: intervalMs }, 'LRO still running');
    }
  }

  /**
   * Converts a VideoScript into a Veo 2 prompt.
   * Concatenates visual prompts from all segments and adds style directives.
   */
  buildVideoPrompt(script: VideoScript): VeoPrompt {
    const visualDescriptions = script.segments
      .map((seg: ScriptSegment) => seg.visualPrompt.trim())
      .filter(Boolean)
      .join('. ');

    const brollHints = script.segments
      .flatMap((seg: ScriptSegment) => seg.brollKeywords ?? [])
      .filter(Boolean);

    const brollSuffix = brollHints.length > 0
      ? ` B-roll hints: ${brollHints.join(', ')}.`
      : '';

    const totalDuration = Math.ceil(
      script.segments.reduce((acc: number, seg: ScriptSegment) => acc + seg.durationSeconds, 0),
    );
    // Veo 2 supports clips of 5-8 seconds; clamp to valid range
    const durationSeconds = Math.max(5, Math.min(8, totalDuration));

    const prompt = `${visualDescriptions}${brollSuffix} Vertical 9:16 short-form video. Cinematic quality, vibrant colors, smooth motion.`;

    return {
      prompt,
      aspectRatio: '9:16',
      durationSeconds,
      negativePrompt: 'blurry, low quality, watermark, text overlay, logo, distorted faces',
    };
  }

  // ── Private helpers ───────────────────────────

  private buildEndpointUrl(): string {
    return (
      `https://${this.region}-aiplatform.googleapis.com/v1` +
      `/projects/${this.projectId}/locations/${this.region}` +
      `/publishers/google/models/veo-2:predictLongRunning`
    );
  }

  private buildOperationUrl(operationId: string): string {
    // operationId is the full resource name returned by the LRO API
    return `https://${this.region}-aiplatform.googleapis.com/v1/${operationId}`;
  }

  private async getAccessToken(): Promise<string> {
    const auth = new google.auth.GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      keyFile: appConfig.gcp.applicationCredentials,
    });
    const client = await auth.getClient();
    const tokenResponse = await client.getAccessToken();
    const token = tokenResponse.token;
    if (!token) {
      throw new VideoGenerationError('Failed to obtain GCP access token', 'video_render');
    }
    return token;
  }

  private async fetchOperation(operationId: string): Promise<LroOperation> {
    const accessToken = await this.getAccessToken();

    const url = this.buildOperationUrl(operationId);
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const body = await response.text();
      throw new VideoGenerationError(
        `Failed to poll Veo 2 LRO ${response.status}: ${body}`,
        'video_render',
      );
    }

    return (await response.json()) as LroOperation;
  }
}

// ─────────────────────────────────────────────
// Utility
// ─────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

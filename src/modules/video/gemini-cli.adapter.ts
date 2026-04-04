/**
 * Gemini CLI Adapter
 *
 * Fallback video generation adapter that drives the `gemini` CLI tool as a
 * headless child process. Implements the same high-level interface as
 * Veo2Adapter so the two are interchangeable in the VideoService.
 *
 * The CLI is launched once via `spawn()` and kept alive; subsequent calls
 * use `executeCommand` to write prompts and read responses over stdio.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { createLogger } from '../../shared/logger.js';
import { VideoGenerationError } from '../../shared/errors.js';
import { appConfig } from '../../config/index.js';
import type { VideoScript, ContentAsset } from '../../shared/types/index.js';
import type { VeoPrompt } from './veo2.adapter.js';

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface CLIResult {
  /** Raw stdout text from the CLI */
  stdout: string;
  /** Raw stderr text (may contain non-fatal warnings) */
  stderr: string;
  /** Process exit code */
  exitCode: number;
}

interface PendingCommand {
  resolve: (result: CLIResult) => void;
  reject: (err: Error) => void;
  stdoutBuffer: string;
  stderrBuffer: string;
  /** Sentinel string written to stdout by the CLI after each response */
  sentinel: string;
  timer: ReturnType<typeof setTimeout>;
}

// ─────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────

const CLI_BINARY = 'gemini';
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes per command
const SPAWN_TIMEOUT_MS = 10_000; // 10 s to confirm CLI is ready
const RESPONSE_SENTINEL = '__GEMINI_CLI_END__';

const log = createLogger('gemini-cli.adapter');

// ─────────────────────────────────────────────
// GeminiCliAdapter class
// ─────────────────────────────────────────────

export class GeminiCliAdapter {
  private process: ChildProcess | null = null;
  private pending: PendingCommand | null = null;
  private isReady = false;
  private readonly apiKey: string;

  constructor() {
    this.apiKey = appConfig.ai.geminiApiKey;
  }

  /**
   * Launches the Gemini CLI as a long-running child process.
   * Must be called before any `executeCommand` calls.
   */
  async spawn(): Promise<void> {
    if (this.process && this.isReady) {
      return;
    }

    log.info({ binary: CLI_BINARY }, 'Spawning Gemini CLI process');

    this.process = spawn(CLI_BINARY, ['--non-interactive'], {
      env: {
        ...process.env,
        GEMINI_API_KEY: this.apiKey,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.attachStreamHandlers();

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new VideoGenerationError('Gemini CLI failed to start within timeout', 'video_render'));
      }, SPAWN_TIMEOUT_MS);

      this.process!.once('spawn', () => {
        clearTimeout(timer);
        this.isReady = true;
        log.info({ pid: this.process!.pid }, 'Gemini CLI process started');
        resolve();
      });

      this.process!.once('error', (err) => {
        clearTimeout(timer);
        reject(
          new VideoGenerationError(
            `Gemini CLI spawn error: ${err.message}`,
            'video_render',
            undefined,
            err,
          ),
        );
      });
    });
  }

  /**
   * Sends a prompt string to the running CLI process and waits for the
   * response sentinel line before resolving.
   */
  async executeCommand(prompt: string): Promise<CLIResult> {
    if (!this.process || !this.isReady) {
      throw new VideoGenerationError(
        'Gemini CLI process is not running. Call spawn() first.',
        'video_render',
      );
    }

    if (this.pending) {
      throw new VideoGenerationError(
        'Gemini CLI adapter is busy; concurrent commands are not supported.',
        'video_render',
      );
    }

    log.debug({ promptLength: prompt.length }, 'Sending command to Gemini CLI');

    return new Promise<CLIResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(
          new VideoGenerationError(
            `Gemini CLI command timed out after ${COMMAND_TIMEOUT_MS / 1000}s`,
            'video_render',
          ),
        );
      }, COMMAND_TIMEOUT_MS);

      this.pending = {
        resolve,
        reject,
        stdoutBuffer: '',
        stderrBuffer: '',
        sentinel: RESPONSE_SENTINEL,
        timer,
      };

      // Write the prompt followed by the sentinel echo request
      const payload = `${prompt}\necho "${RESPONSE_SENTINEL}"\n`;
      this.process!.stdin!.write(payload);
    });
  }

  /**
   * Checks if the Gemini CLI binary is available on PATH.
   */
  async healthCheck(): Promise<boolean> {
    return new Promise((resolve) => {
      const probe = spawn(CLI_BINARY, ['--version'], {
        env: { ...process.env, GEMINI_API_KEY: this.apiKey },
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      probe.once('close', (code) => {
        const available = code === 0;
        log.debug({ available }, 'Gemini CLI health check');
        resolve(available);
      });

      probe.once('error', () => {
        log.warn('Gemini CLI binary not found on PATH');
        resolve(false);
      });
    });
  }

  /**
   * Terminates the child process gracefully (SIGTERM → SIGKILL after 3 s).
   */
  async gracefulShutdown(): Promise<void> {
    if (!this.process) {
      return;
    }

    log.info({ pid: this.process.pid }, 'Shutting down Gemini CLI process');
    this.isReady = false;

    return new Promise((resolve) => {
      const forceKill = setTimeout(() => {
        this.process?.kill('SIGKILL');
        resolve();
      }, 3_000);

      this.process!.once('close', () => {
        clearTimeout(forceKill);
        this.process = null;
        log.info('Gemini CLI process terminated');
        resolve();
      });

      this.process!.kill('SIGTERM');
    });
  }

  /**
   * High-level method: generate a video described by the given VeoPrompt.
   * Returns a placeholder ContentAsset whose storageUri points to the
   * GCS path parsed from CLI output.
   */
  async generateVideo(prompt: VeoPrompt): Promise<ContentAsset> {
    await this.spawn();

    const cliPrompt = this.buildCliPrompt(prompt);
    const result = await this.executeCommand(cliPrompt);

    if (result.exitCode !== 0) {
      throw new VideoGenerationError(
        `Gemini CLI exited with code ${result.exitCode}: ${result.stderr}`,
        'video_render',
      );
    }

    const gcsUri = this.extractGcsUri(result.stdout);

    log.info({ gcsUri }, 'Gemini CLI video generation complete');

    return {
      id: randomUUID(),
      type: 'video',
      storageUri: gcsUri,
      mimeType: 'video/mp4',
      sizeBytes: 0,
      createdAt: new Date(),
    };
  }

  /**
   * Converts a VideoScript to a VeoPrompt using the same strategy as Veo2Adapter.
   */
  buildVideoPrompt(script: VideoScript): VeoPrompt {
    const visualDescriptions = script.segments
      .map((seg) => seg.visualPrompt.trim())
      .filter(Boolean)
      .join('. ');

    const totalDuration = Math.ceil(
      script.segments.reduce((acc, seg) => acc + seg.durationSeconds, 0),
    );
    const durationSeconds = Math.max(5, Math.min(8, totalDuration));

    return {
      prompt: `${visualDescriptions} Vertical 9:16 short-form video. Cinematic quality.`,
      aspectRatio: '9:16',
      durationSeconds,
      negativePrompt: 'blurry, low quality, watermark, text overlay',
    };
  }

  // ── Private helpers ───────────────────────────

  private attachStreamHandlers(): void {
    this.process!.stdout!.on('data', (chunk: Buffer) => {
      if (!this.pending) return;

      this.pending.stdoutBuffer += chunk.toString('utf8');

      if (this.pending.stdoutBuffer.includes(this.pending.sentinel)) {
        clearTimeout(this.pending.timer);
        const cmd = this.pending;
        this.pending = null;

        // Strip the sentinel line from output
        const cleanOutput = cmd.stdoutBuffer
          .split('\n')
          .filter((line) => !line.includes(RESPONSE_SENTINEL))
          .join('\n')
          .trim();

        cmd.resolve({ stdout: cleanOutput, stderr: cmd.stderrBuffer, exitCode: 0 });
      }
    });

    this.process!.stderr!.on('data', (chunk: Buffer) => {
      if (this.pending) {
        this.pending.stderrBuffer += chunk.toString('utf8');
      }
    });

    this.process!.once('close', (code) => {
      this.isReady = false;
      if (this.pending) {
        clearTimeout(this.pending.timer);
        const cmd = this.pending;
        this.pending = null;
        cmd.reject(
          new VideoGenerationError(
            `Gemini CLI process exited unexpectedly with code ${code}`,
            'video_render',
          ),
        );
      }
      log.warn({ code }, 'Gemini CLI process closed');
    });

    this.process!.once('error', (err) => {
      this.isReady = false;
      if (this.pending) {
        clearTimeout(this.pending.timer);
        const cmd = this.pending;
        this.pending = null;
        cmd.reject(
          new VideoGenerationError(
            `Gemini CLI process error: ${err.message}`,
            'video_render',
            undefined,
            err,
          ),
        );
      }
      log.error({ err }, 'Gemini CLI process error');
    });
  }

  private buildCliPrompt(prompt: VeoPrompt): string {
    const lines: string[] = [
      `Generate a short-form video with the following specification:`,
      `Prompt: ${prompt.prompt}`,
      `Aspect ratio: ${prompt.aspectRatio}`,
      `Duration: ${prompt.durationSeconds} seconds`,
    ];

    if (prompt.negativePrompt) {
      lines.push(`Avoid: ${prompt.negativePrompt}`);
    }

    lines.push(
      `Output format: MP4`,
      `Return only the GCS URI of the generated video on a single line prefixed with "gcs://"`,
    );

    return lines.join('\n');
  }

  private extractGcsUri(output: string): string {
    const match = output.match(/gcs:\/\/[^\s]+/);
    if (!match) {
      throw new VideoGenerationError(
        `Gemini CLI output did not contain a GCS URI. Output: ${output.slice(0, 200)}`,
        'video_render',
      );
    }
    return match[0];
  }
}

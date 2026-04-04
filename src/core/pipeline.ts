import { EventEmitter } from 'node:events';
import { createLogger } from '../shared/logger.js';
import { AppError } from '../shared/errors.js';
import { PipelineStatus } from './state-machine.js';

// ─────────────────────────────────────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────────────────────────────────────

const log = createLogger('core.pipeline');

// ─────────────────────────────────────────────────────────────────────────────
// Execution context
//
// Stages share state by reading from and writing to a typed context object that
// is threaded through the pipeline.  Generic parameter `T` lets callers attach
// domain-specific payload.
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineContext<T = Record<string, unknown>> {
  /** Identifier of the content record being processed. */
  contentId: string;
  /** The operator / owner of this pipeline run. */
  userId: string;
  /** Mutable payload accumulated across stages. */
  data: T;
  /** Epoch milliseconds when the pipeline was started. */
  startedAt: number;
  /** Map of per-stage durations recorded during execution. */
  stageDurations: Map<string, number>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Stage definition
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineStage<T = Record<string, unknown>> {
  /** Human-readable stage identifier used in logs and events. */
  name: string;
  /**
   * Execute the stage's work.  Receives the shared context and may mutate
   * `ctx.data`.  Should resolve when work succeeds and reject with an Error on
   * failure.
   */
  execute: (ctx: PipelineContext<T>) => Promise<void>;
  /**
   * Optional compensating action called in reverse order when a later stage
   * fails.  Implementations should be idempotent.
   */
  rollback?: (ctx: PipelineContext<T>) => Promise<void>;
  /**
   * Per-stage timeout in milliseconds.  Defaults to 5 minutes when omitted.
   */
  timeoutMs?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline events
// ─────────────────────────────────────────────────────────────────────────────

export type PipelineEventMap<T> = {
  'pipeline:start':   [ctx: PipelineContext<T>];
  'pipeline:success': [ctx: PipelineContext<T>];
  'pipeline:failure': [ctx: PipelineContext<T>, err: Error];
  'stage:start':      [stageName: string, ctx: PipelineContext<T>];
  'stage:success':    [stageName: string, ctx: PipelineContext<T>, durationMs: number];
  'stage:failure':    [stageName: string, ctx: PipelineContext<T>, err: Error];
  'stage:rollback':   [stageName: string, ctx: PipelineContext<T>];
};

// ─────────────────────────────────────────────────────────────────────────────
// Stage timeout error
// ─────────────────────────────────────────────────────────────────────────────

export class StageTimeoutError extends AppError {
  constructor(stageName: string, timeoutMs: number) {
    super(
      `Pipeline stage '${stageName}' timed out after ${timeoutMs} ms`,
      504,
      'PIPELINE_STAGE_TIMEOUT',
      true,
      { stageName, timeoutMs },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Default constants
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_STAGE_TIMEOUT_MS = 5 * 60 * 1_000; // 5 minutes

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline class
// ─────────────────────────────────────────────────────────────────────────────

export class Pipeline<T = Record<string, unknown>> extends EventEmitter {
  private readonly stages: PipelineStage<T>[];

  constructor(stages: PipelineStage<T>[]) {
    super();
    this.stages = [...stages];
  }

  /**
   * Execute all stages sequentially.
   *
   * On success every stage's `execute` has been awaited and `ctx.data` holds
   * the accumulated results.
   *
   * On failure the stage that threw triggers rollback of all previously
   * succeeded stages in reverse order, then re-throws the original error.
   */
  async run(ctx: PipelineContext<T>): Promise<void> {
    this.emit('pipeline:start', ctx);
    log.info({ contentId: ctx.contentId, stages: this.stages.map((s) => s.name) }, 'Pipeline starting');

    const completedStages: PipelineStage<T>[] = [];

    for (const stage of this.stages) {
      const stageStart = Date.now();
      this.emit('stage:start', stage.name, ctx);
      log.debug({ contentId: ctx.contentId, stage: stage.name }, 'Stage starting');

      try {
        await this.runWithTimeout(stage, ctx);

        const durationMs = Date.now() - stageStart;
        ctx.stageDurations.set(stage.name, durationMs);
        completedStages.push(stage);

        this.emit('stage:success', stage.name, ctx, durationMs);
        log.info({ contentId: ctx.contentId, stage: stage.name, durationMs }, 'Stage succeeded');
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));

        this.emit('stage:failure', stage.name, ctx, error);
        log.error(
          { contentId: ctx.contentId, stage: stage.name, err: error },
          'Stage failed — beginning rollback',
        );

        await this.rollback(completedStages, ctx);

        this.emit('pipeline:failure', ctx, error);
        throw error;
      }
    }

    this.emit('pipeline:success', ctx);
    log.info(
      { contentId: ctx.contentId, totalMs: Date.now() - ctx.startedAt },
      'Pipeline completed successfully',
    );
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async runWithTimeout(
    stage: PipelineStage<T>,
    ctx: PipelineContext<T>,
  ): Promise<void> {
    const timeoutMs = stage.timeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new StageTimeoutError(stage.name, timeoutMs));
      }, timeoutMs);

      stage
        .execute(ctx)
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  private async rollback(
    completedStages: PipelineStage<T>[],
    ctx: PipelineContext<T>,
  ): Promise<void> {
    // Walk backwards through the successfully completed stages.
    for (let i = completedStages.length - 1; i >= 0; i--) {
      const stage = completedStages[i]!;
      if (!stage.rollback) continue;

      this.emit('stage:rollback', stage.name, ctx);
      log.warn({ contentId: ctx.contentId, stage: stage.name }, 'Rolling back stage');

      try {
        await stage.rollback(ctx);
      } catch (rollbackErr) {
        // A rollback failure must not mask the original error; log and continue.
        log.error(
          { contentId: ctx.contentId, stage: stage.name, err: rollbackErr },
          'Rollback of stage failed',
        );
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mode-specific pipeline factory
//
// Each mode assembles the same logical stages but wires different control-flow
// stubs for the steps that diverge (script approval, quality review).  The
// actual worker implementations are injected at runtime by the orchestrator;
// the factory only defines the *shape* of the pipeline — which stages are
// present and in what order.
// ─────────────────────────────────────────────────────────────────────────────

export type AppMode = 'auto' | 'semi-auto' | 'manual';

/**
 * A registry of executable stage implementations keyed by stage name.
 * Callers must supply all required stages for the target mode.
 */
export type StageRegistry<T> = Record<string, PipelineStage<T>>;

/**
 * Returns the ordered list of stage names for the given mode.
 *
 *  auto       — skips script-approval and quality-review gates.
 *  semi-auto  — pauses at script-approval; quality-review is automatic.
 *  manual     — pauses at both script-approval and quality-review.
 */
export function getStageSequence(mode: AppMode): string[] {
  const common: string[] = [
    'collect-trends',
    'generate-script',
  ];

  const approval: string[] = mode !== 'auto'
    ? ['await-script-approval']
    : [];

  const render: string[] = [
    'generate-video',
    'post-process',
    'quality-check',
  ];

  const review: string[] = mode === 'manual'
    ? ['await-quality-review']
    : [];

  const publish: string[] = [
    'upload',
  ];

  return [...common, ...approval, ...render, ...review, ...publish];
}

/**
 * Assembles a `Pipeline` from a stage registry and a target mode.
 *
 * Throws when any stage name required by the mode is absent from the registry.
 */
export function createContentPipeline<T = Record<string, unknown>>(
  mode: AppMode,
  registry: StageRegistry<T>,
): Pipeline<T> {
  const sequence = getStageSequence(mode);
  const stages: PipelineStage<T>[] = [];

  for (const name of sequence) {
    const stage = registry[name];
    if (!stage) {
      throw new AppError(
        `Pipeline stage '${name}' required by mode '${mode}' is not registered`,
        500,
        'MISSING_PIPELINE_STAGE',
        false,
        { name, mode },
      );
    }
    stages.push(stage);
  }

  return new Pipeline<T>(stages);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: build a fresh PipelineContext
// ─────────────────────────────────────────────────────────────────────────────

export function createPipelineContext<T = Record<string, unknown>>(
  contentId: string,
  userId: string,
  data: T,
): PipelineContext<T> {
  return {
    contentId,
    userId,
    data,
    startedAt: Date.now(),
    stageDurations: new Map(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Re-export PipelineStatus for convenience
// ─────────────────────────────────────────────────────────────────────────────

export { PipelineStatus };

import { Queue } from 'bullmq';
import { db } from '../../drizzle/index.js';
import { contents, auditLogs } from '../../drizzle/schema.js';
import type { ContentMode, ContentStatus } from '../../drizzle/schema.js';
import { eq } from 'drizzle-orm';
import { createLogger } from '../shared/logger.js';
import { NotFoundError, ConflictError, AppError } from '../shared/errors.js';
import type { ProductReference } from '../shared/types/index.js';
import {
  PipelineStatus,
  assertTransition,
  canTransition,
  getNextStates,
  isTerminal,
} from './state-machine.js';
import type { AppMode } from './pipeline.js';

// ─────────────────────────────────────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────────────────────────────────────

const log = createLogger('core.orchestrator');

// ─────────────────────────────────────────────────────────────────────────────
// BullMQ queue names
// ─────────────────────────────────────────────────────────────────────────────

const QUEUE_NAMES = {
  SCRIPT_GENERATION:  'script-generation',
  VIDEO_GENERATION:   'video-generation',
  POST_PROCESSING:    'post-processing',
  UPLOADING:          'uploading',
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// BullMQ job data types
// ─────────────────────────────────────────────────────────────────────────────

interface ScriptGenerationJobData {
  contentId: string;
  userId: string;
  mode: AppMode;
  retryCount: number;
}

interface VideoGenerationJobData {
  contentId: string;
  userId: string;
  mode: AppMode;
}

interface PostProcessingJobData {
  contentId: string;
  userId: string;
  mode: AppMode;
}

interface UploadJobData {
  contentId: string;
  userId: string;
  mode: AppMode;
  retryCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public input / output shapes
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineInput {
  /** ID of the product to create content for. */
  productId: string;
  /** The user initiating the pipeline run. */
  userId: string;
  /**
   * Execution mode:
   *  - auto      → fully automated, no human gates
   *  - semi-auto → pauses for script approval, automated quality review
   *  - manual    → pauses at script approval and quality review
   */
  mode: AppMode;
  /** Optional style preset identifier forwarded to generation workers. */
  stylePresetId?: string;
  /** Product data required by the script generation worker. */
  product: ProductReference;
}

export interface PipelineHandle {
  contentId: string;
  status: PipelineStatus;
  jobId: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `ContentOrchestrator` is the single entry point for all pipeline lifecycle
 * operations.  It creates and updates database records, validates state-machine
 * transitions, dispatches BullMQ jobs to the appropriate worker queues, and
 * writes every status change to the `audit_logs` table.
 */
export class ContentOrchestrator {
  private readonly scriptQueue:      Queue<ScriptGenerationJobData>;
  private readonly videoQueue:       Queue<VideoGenerationJobData>;
  private readonly postProcessQueue: Queue<PostProcessingJobData>;
  private readonly uploadQueue:      Queue<UploadJobData>;

  constructor(redisUrl: string) {
    const connection = { url: redisUrl };

    this.scriptQueue      = new Queue(QUEUE_NAMES.SCRIPT_GENERATION,  { connection });
    this.videoQueue       = new Queue(QUEUE_NAMES.VIDEO_GENERATION,    { connection });
    this.postProcessQueue = new Queue(QUEUE_NAMES.POST_PROCESSING,     { connection });
    this.uploadQueue      = new Queue(QUEUE_NAMES.UPLOADING,           { connection });
  }

  // ── public API ─────────────────────────────────────────────────────────────

  /**
   * Creates a new content record in `TREND_COLLECTED` status and enqueues a
   * script-generation job to kick off the pipeline.
   */
  async startPipeline(input: PipelineInput): Promise<PipelineHandle> {
    log.info({ userId: input.userId, productId: input.productId, mode: input.mode }, 'Starting pipeline');

    // Create the content row with the coarse DB status that maps to our
    // pipeline start point.
    const [row] = await db
      .insert(contents)
      .values({
        productId: input.productId,
        mode: input.mode as ContentMode,
        status: 'pending',
      })
      .returning();

    if (!row) {
      throw new AppError('Content record insertion returned no rows', 500, 'DB_INSERT_FAILED', false);
    }

    const contentId = row.id;

    await this.writeAuditLog({
      userId:     input.userId,
      action:     'pipeline.start',
      targetId:   contentId,
      targetType: 'content',
      details:    { mode: input.mode, productId: input.productId, initialStatus: PipelineStatus.TREND_COLLECTED },
    });

    // Dispatch the first job.
    const job = await this.scriptQueue.add(
      'generate-script',
      {
        contentId,
        userId:     input.userId,
        mode:       input.mode,
        retryCount: 0,
      },
      {
        attempts:    3,
        backoff:     { type: 'exponential', delay: 10_000 },
        removeOnComplete: { count: 100 },
        removeOnFail:     { count: 50 },
      },
    );

    log.info({ contentId, jobId: job.id }, 'Script generation job enqueued');

    return {
      contentId,
      status: PipelineStatus.TREND_COLLECTED,
      jobId:  job.id ?? contentId,
    };
  }

  /**
   * Resumes a pipeline that is paused at a human-review gate
   * (`SCRIPT_APPROVED` or `REVIEW_APPROVED`).  The next stage is determined
   * from the current DB status via the state machine.
   */
  async resumePipeline(contentId: string): Promise<PipelineHandle> {
    const row = await this.requireContent(contentId);
    const currentStatus = this.dbStatusToPipelineStatus(row.status);

    log.info({ contentId, currentStatus }, 'Resuming pipeline');

    const nextStatuses = getNextStates(currentStatus);
    if (nextStatuses.length === 0) {
      throw new ConflictError(
        `Pipeline for content '${contentId}' is in terminal status '${currentStatus}' and cannot be resumed`,
        { contentId, currentStatus },
      );
    }

    // Resume is only valid from approval-gate statuses.
    const resumableFrom: PipelineStatus[] = [
      PipelineStatus.SCRIPT_APPROVED,
      PipelineStatus.REVIEW_APPROVED,
    ];

    if (!resumableFrom.includes(currentStatus)) {
      throw new ConflictError(
        `Pipeline for content '${contentId}' is not at a resumable gate (current: ${currentStatus})`,
        { contentId, currentStatus, resumableFrom },
      );
    }

    const nextStatus = nextStatuses[0]!;
    assertTransition(currentStatus, nextStatus);

    return this.dispatchForStatus(contentId, row.mode ?? 'auto' as AppMode, nextStatus, 0);
  }

  /**
   * Retries a pipeline from its current failure point.
   * Only valid when the content is in `QUALITY_FAILED`, `UPLOAD_FAILED`, or
   * `REVIEW_REJECTED`.
   */
  async retryPipeline(contentId: string): Promise<PipelineHandle> {
    const row = await this.requireContent(contentId);
    const currentStatus = this.dbStatusToPipelineStatus(row.status);

    log.info({ contentId, currentStatus }, 'Retrying pipeline');

    const retryableFrom: PipelineStatus[] = [
      PipelineStatus.QUALITY_FAILED,
      PipelineStatus.UPLOAD_FAILED,
      PipelineStatus.REVIEW_REJECTED,
    ];

    if (!retryableFrom.includes(currentStatus)) {
      throw new ConflictError(
        `Pipeline for content '${contentId}' is not in a retryable status (current: ${currentStatus})`,
        { contentId, currentStatus, retryableFrom },
      );
    }

    const nextStatuses = getNextStates(currentStatus);
    const nextStatus   = nextStatuses[0]!;

    assertTransition(currentStatus, nextStatus);

    const retryCount = (row.qualityScore ?? 0); // reuse qualityScore field as a retry counter proxy
    return this.dispatchForStatus(contentId, row.mode ?? 'auto' as AppMode, nextStatus, retryCount + 1);
  }

  /**
   * Cancels an in-progress pipeline by marking the content as `failed` and
   * recording the cancellation in the audit log.
   * No-ops when the content is already in a terminal status.
   */
  async cancelPipeline(contentId: string, userId: string): Promise<void> {
    const row = await this.requireContent(contentId);
    const currentStatus = this.dbStatusToPipelineStatus(row.status);

    if (isTerminal(currentStatus)) {
      log.warn({ contentId, currentStatus }, 'Cancel requested on terminal content — no-op');
      return;
    }

    log.info({ contentId, currentStatus }, 'Cancelling pipeline');

    await db
      .update(contents)
      .set({ status: 'failed', errorMessage: 'Pipeline cancelled by user', updatedAt: new Date() })
      .where(eq(contents.id, contentId));

    await this.writeAuditLog({
      userId,
      action:     'pipeline.cancel',
      targetId:   contentId,
      targetType: 'content',
      details:    { previousStatus: currentStatus, cancelledAt: new Date().toISOString() },
    });
  }

  /**
   * Advances a content record to `nextStatus` after validating the transition,
   * persists the change, and writes an audit entry.
   *
   * Called by worker jobs when they complete a stage.
   */
  async advanceStatus(
    contentId:    string,
    userId:       string,
    fromStatus:   PipelineStatus,
    toStatus:     PipelineStatus,
    extras?: {
      errorMessage?: string;
      qualityScore?: number;
    },
  ): Promise<void> {
    assertTransition(fromStatus, toStatus);

    const dbStatus = this.pipelineStatusToDbStatus(toStatus) as ContentStatus;

    await db
      .update(contents)
      .set({
        status:     dbStatus,
        updatedAt:  new Date(),
        ...(extras?.errorMessage !== undefined && { errorMessage: extras.errorMessage }),
        ...(extras?.qualityScore !== undefined && { qualityScore: extras.qualityScore }),
      })
      .where(eq(contents.id, contentId));

    log.info({ contentId, fromStatus, toStatus, dbStatus }, 'Content status advanced');

    await this.writeAuditLog({
      userId,
      action:     'pipeline.status_change',
      targetId:   contentId,
      targetType: 'content',
      details:    { fromStatus, toStatus, ...extras },
    });
  }

  // ── internal helpers ───────────────────────────────────────────────────────

  private async dispatchForStatus(
    contentId:   string,
    mode:        AppMode,
    status:      PipelineStatus,
    retryCount:  number,
  ): Promise<PipelineHandle> {
    let jobId: string;

    switch (status) {
      case PipelineStatus.SCRIPT_GENERATED: {
        const job = await this.scriptQueue.add(
          'generate-script',
          { contentId, userId: 'system', mode, retryCount },
          { attempts: 3, backoff: { type: 'exponential', delay: 10_000 } },
        );
        jobId = job.id ?? contentId;
        break;
      }

      case PipelineStatus.VIDEO_GENERATING: {
        const job = await this.videoQueue.add(
          'generate-video',
          { contentId, userId: 'system', mode },
          { attempts: 2, backoff: { type: 'exponential', delay: 30_000 } },
        );
        jobId = job.id ?? contentId;
        break;
      }

      case PipelineStatus.POST_PROCESSING: {
        const job = await this.postProcessQueue.add(
          'post-process',
          { contentId, userId: 'system', mode },
          { attempts: 2, backoff: { type: 'fixed', delay: 15_000 } },
        );
        jobId = job.id ?? contentId;
        break;
      }

      case PipelineStatus.UPLOADING: {
        const job = await this.uploadQueue.add(
          'upload',
          { contentId, userId: 'system', mode, retryCount },
          {
            attempts:  5,
            backoff:   { type: 'exponential', delay: 20_000 },
            delay:     retryCount > 0 ? Math.min(retryCount * 30_000, 300_000) : 0,
          },
        );
        jobId = job.id ?? contentId;
        break;
      }

      default: {
        // Statuses like AWAITING_REVIEW have no worker — they wait for an
        // external call to resumePipeline.
        jobId = contentId;
        break;
      }
    }

    log.info({ contentId, status, jobId }, 'Job dispatched');
    return { contentId, status, jobId };
  }

  private async requireContent(contentId: string) {
    const rows = await db
      .select()
      .from(contents)
      .where(eq(contents.id, contentId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new NotFoundError('Content', contentId);
    }
    return row;
  }

  private async writeAuditLog(params: {
    userId?:    string;
    action:     string;
    targetType: string;
    targetId:   string;
    details?:   Record<string, unknown>;
  }): Promise<void> {
    try {
      await db.insert(auditLogs).values({
        userId:     params.userId,
        action:     params.action,
        targetType: params.targetType,
        targetId:   params.targetId,
        details:    params.details,
      });
    } catch (err) {
      // Audit log failures must never break the main flow.
      log.error({ err, ...params }, 'Failed to write audit log');
    }
  }

  /**
   * Maps the coarse DB status strings to pipeline statuses.
   *
   * The DB schema uses a condensed set of statuses; we map them to the
   * nearest pipeline status so that resume / retry logic can reason about
   * them using the state machine.
   */
  private dbStatusToPipelineStatus(dbStatus: string): PipelineStatus {
    const map: Record<string, PipelineStatus> = {
      pending:         PipelineStatus.TREND_COLLECTED,
      trend_fetching:  PipelineStatus.TREND_COLLECTED,
      scripting:       PipelineStatus.SCRIPT_GENERATED,
      video_rendering: PipelineStatus.VIDEO_GENERATING,
      quality_check:   PipelineStatus.POST_PROCESSING,
      localizing:      PipelineStatus.POST_PROCESSING,
      ready:           PipelineStatus.QUALITY_PASSED,
      publishing:      PipelineStatus.UPLOADING,
      published:       PipelineStatus.PUBLISHED,
      failed:          PipelineStatus.QUALITY_FAILED,

      // Extended statuses written by workers.
      TREND_COLLECTED:  PipelineStatus.TREND_COLLECTED,
      SCRIPT_GENERATED: PipelineStatus.SCRIPT_GENERATED,
      SCRIPT_APPROVED:  PipelineStatus.SCRIPT_APPROVED,
      VIDEO_GENERATING: PipelineStatus.VIDEO_GENERATING,
      VIDEO_GENERATED:  PipelineStatus.VIDEO_GENERATED,
      POST_PROCESSING:  PipelineStatus.POST_PROCESSING,
      QUALITY_PASSED:   PipelineStatus.QUALITY_PASSED,
      QUALITY_FAILED:   PipelineStatus.QUALITY_FAILED,
      AWAITING_REVIEW:  PipelineStatus.AWAITING_REVIEW,
      REVIEW_APPROVED:  PipelineStatus.REVIEW_APPROVED,
      REVIEW_REJECTED:  PipelineStatus.REVIEW_REJECTED,
      UPLOADING:        PipelineStatus.UPLOADING,
      UPLOAD_SUCCESS:   PipelineStatus.UPLOAD_SUCCESS,
      UPLOAD_FAILED:    PipelineStatus.UPLOAD_FAILED,
      PUBLISHED:        PipelineStatus.PUBLISHED,
    };

    const mapped = map[dbStatus];
    if (!mapped) {
      log.warn({ dbStatus }, 'Unknown DB status encountered; defaulting to TREND_COLLECTED');
      return PipelineStatus.TREND_COLLECTED;
    }
    return mapped;
  }

  /**
   * Maps pipeline statuses back to the string values the DB schema accepts.
   */
  private pipelineStatusToDbStatus(status: PipelineStatus): string {
    const map: Record<PipelineStatus, string> = {
      [PipelineStatus.TREND_COLLECTED]:  'trend_fetching',
      [PipelineStatus.SCRIPT_GENERATED]: 'scripting',
      [PipelineStatus.SCRIPT_APPROVED]:  'scripting',
      [PipelineStatus.VIDEO_GENERATING]: 'video_rendering',
      [PipelineStatus.VIDEO_GENERATED]:  'video_rendering',
      [PipelineStatus.POST_PROCESSING]:  'quality_check',
      [PipelineStatus.QUALITY_PASSED]:   'ready',
      [PipelineStatus.QUALITY_FAILED]:   'failed',
      [PipelineStatus.AWAITING_REVIEW]:  'ready',
      [PipelineStatus.REVIEW_APPROVED]:  'ready',
      [PipelineStatus.REVIEW_REJECTED]:  'failed',
      [PipelineStatus.UPLOADING]:        'publishing',
      [PipelineStatus.UPLOAD_SUCCESS]:   'publishing',
      [PipelineStatus.UPLOAD_FAILED]:    'failed',
      [PipelineStatus.PUBLISHED]:        'published',
    };

    return map[status];
  }

  // ── graceful shutdown ──────────────────────────────────────────────────────

  /**
   * Closes all BullMQ queue connections.  Call during application shutdown.
   */
  async close(): Promise<void> {
    await Promise.all([
      this.scriptQueue.close(),
      this.videoQueue.close(),
      this.postProcessQueue.close(),
      this.uploadQueue.close(),
    ]);
    log.info('Orchestrator queues closed');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton factory
//
// Consumers import `getOrchestrator()` rather than constructing directly so
// that queue connections are shared across the process lifetime.
// ─────────────────────────────────────────────────────────────────────────────

let _instance: ContentOrchestrator | undefined;

export function getOrchestrator(): ContentOrchestrator {
  if (!_instance) {
    const redisUrl = process.env['REDIS_URL'];
    if (!redisUrl) {
      throw new AppError(
        'REDIS_URL environment variable is required for the orchestrator',
        500,
        'MISSING_REDIS_URL',
        false,
      );
    }
    _instance = new ContentOrchestrator(redisUrl);
  }
  return _instance;
}

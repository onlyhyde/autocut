import { AppError } from '../shared/errors.js';

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline-level content status enum
//
// This is distinct from the DB schema's ContentStatus union (which covers the
// coarser-grained storage states) and from the shared ContentStatus enum (which
// covers API response states).  The pipeline engine works at a finer granularity
// so that each discrete processing step is individually observable and
// recoverable.
// ─────────────────────────────────────────────────────────────────────────────

export enum PipelineStatus {
  TREND_COLLECTED   = 'TREND_COLLECTED',
  SCRIPT_GENERATED  = 'SCRIPT_GENERATED',
  SCRIPT_APPROVED   = 'SCRIPT_APPROVED',
  VIDEO_GENERATING  = 'VIDEO_GENERATING',
  VIDEO_GENERATED   = 'VIDEO_GENERATED',
  POST_PROCESSING   = 'POST_PROCESSING',
  QUALITY_PASSED    = 'QUALITY_PASSED',
  QUALITY_FAILED    = 'QUALITY_FAILED',
  AWAITING_REVIEW   = 'AWAITING_REVIEW',
  REVIEW_APPROVED   = 'REVIEW_APPROVED',
  REVIEW_REJECTED   = 'REVIEW_REJECTED',
  UPLOADING         = 'UPLOADING',
  UPLOAD_SUCCESS    = 'UPLOAD_SUCCESS',
  UPLOAD_FAILED     = 'UPLOAD_FAILED',
  PUBLISHED         = 'PUBLISHED',
}

// ─────────────────────────────────────────────────────────────────────────────
// Transition map
//
// Each key is a "from" status; the value is the exhaustive set of valid "to"
// statuses.  Statuses absent as keys (PUBLISHED) are terminal.
// ─────────────────────────────────────────────────────────────────────────────

export const TRANSITION_MAP: Readonly<
  Partial<Record<PipelineStatus, readonly PipelineStatus[]>>
> = Object.freeze({
  [PipelineStatus.TREND_COLLECTED]: [
    PipelineStatus.SCRIPT_GENERATED,
  ],
  [PipelineStatus.SCRIPT_GENERATED]: [
    PipelineStatus.SCRIPT_APPROVED,
    PipelineStatus.VIDEO_GENERATING, // auto mode skips approval
  ],
  [PipelineStatus.SCRIPT_APPROVED]: [
    PipelineStatus.VIDEO_GENERATING,
  ],
  [PipelineStatus.VIDEO_GENERATING]: [
    PipelineStatus.VIDEO_GENERATED,
    PipelineStatus.QUALITY_FAILED,
  ],
  [PipelineStatus.VIDEO_GENERATED]: [
    PipelineStatus.POST_PROCESSING,
  ],
  [PipelineStatus.POST_PROCESSING]: [
    PipelineStatus.QUALITY_PASSED,
    PipelineStatus.QUALITY_FAILED,
  ],
  [PipelineStatus.QUALITY_PASSED]: [
    PipelineStatus.AWAITING_REVIEW,
    PipelineStatus.UPLOADING, // auto mode skips review
  ],
  [PipelineStatus.QUALITY_FAILED]: [
    PipelineStatus.SCRIPT_GENERATED, // retry
  ],
  [PipelineStatus.AWAITING_REVIEW]: [
    PipelineStatus.REVIEW_APPROVED,
    PipelineStatus.REVIEW_REJECTED,
  ],
  [PipelineStatus.REVIEW_APPROVED]: [
    PipelineStatus.UPLOADING,
  ],
  [PipelineStatus.REVIEW_REJECTED]: [
    PipelineStatus.SCRIPT_GENERATED, // retry
  ],
  [PipelineStatus.UPLOADING]: [
    PipelineStatus.UPLOAD_SUCCESS,
    PipelineStatus.UPLOAD_FAILED,
  ],
  [PipelineStatus.UPLOAD_SUCCESS]: [
    PipelineStatus.PUBLISHED,
  ],
  [PipelineStatus.UPLOAD_FAILED]: [
    PipelineStatus.UPLOADING, // retry
  ],
  // PUBLISHED has no outgoing transitions — it is terminal.
});

// ─────────────────────────────────────────────────────────────────────────────
// Error type
// ─────────────────────────────────────────────────────────────────────────────

export class InvalidTransitionError extends AppError {
  constructor(from: PipelineStatus, to: PipelineStatus) {
    super(
      `Invalid state transition: ${from} → ${to}`,
      409,
      'INVALID_STATE_TRANSITION',
      true,
      { from, to, validNext: TRANSITION_MAP[from] ?? [] },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when transitioning from `from` to `to` is a valid move
 * according to the transition map.
 */
export function canTransition(
  from: PipelineStatus,
  to: PipelineStatus,
): boolean {
  const valid = TRANSITION_MAP[from];
  return valid !== undefined && (valid as readonly PipelineStatus[]).includes(to);
}

/**
 * Asserts that the transition from `from` to `to` is valid.
 * Throws `InvalidTransitionError` otherwise.
 */
export function assertTransition(
  from: PipelineStatus,
  to: PipelineStatus,
): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}

/**
 * Returns the list of valid next statuses reachable from `current`.
 * Returns an empty array when `current` is a terminal status.
 */
export function getNextStates(current: PipelineStatus): PipelineStatus[] {
  return [...(TRANSITION_MAP[current] ?? [])];
}

/**
 * Returns true when `status` has no outgoing transitions (i.e. is a sink
 * in the state graph).
 */
export function isTerminal(status: PipelineStatus): boolean {
  const next = TRANSITION_MAP[status];
  return next === undefined || next.length === 0;
}

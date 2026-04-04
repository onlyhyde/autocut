import { describe, it, expect } from 'vitest';
import {
  PipelineStatus,
  TRANSITION_MAP,
  canTransition,
  assertTransition,
  getNextStates,
  isTerminal,
  InvalidTransitionError,
} from '../../../src/core/state-machine';

// Shorthand aliases for readability
const S = PipelineStatus;

// ─────────────────────────────────────────────
// All 15 statuses
// ─────────────────────────────────────────────

const ALL_STATUSES: PipelineStatus[] = [
  S.TREND_COLLECTED,
  S.SCRIPT_GENERATED,
  S.SCRIPT_APPROVED,
  S.VIDEO_GENERATING,
  S.VIDEO_GENERATED,
  S.POST_PROCESSING,
  S.QUALITY_PASSED,
  S.QUALITY_FAILED,
  S.AWAITING_REVIEW,
  S.REVIEW_APPROVED,
  S.REVIEW_REJECTED,
  S.UPLOADING,
  S.UPLOAD_SUCCESS,
  S.UPLOAD_FAILED,
  S.PUBLISHED,
];

describe('state-machine', () => {
  // ── Enum completeness ────────────────────────

  describe('PipelineStatus enum', () => {
    it('defines exactly 15 statuses', () => {
      expect(ALL_STATUSES).toHaveLength(15);
    });
  });

  // ── canTransition ────────────────────────────

  describe('canTransition — valid transitions from PLANNING.md', () => {
    const validCases: [PipelineStatus, PipelineStatus][] = [
      // TREND_COLLECTED
      [S.TREND_COLLECTED,  S.SCRIPT_GENERATED],
      // SCRIPT_GENERATED
      [S.SCRIPT_GENERATED, S.SCRIPT_APPROVED],
      [S.SCRIPT_GENERATED, S.VIDEO_GENERATING],   // auto mode skips approval
      // SCRIPT_APPROVED
      [S.SCRIPT_APPROVED,  S.VIDEO_GENERATING],
      // VIDEO_GENERATING
      [S.VIDEO_GENERATING, S.VIDEO_GENERATED],
      [S.VIDEO_GENERATING, S.QUALITY_FAILED],
      // VIDEO_GENERATED
      [S.VIDEO_GENERATED,  S.POST_PROCESSING],
      // POST_PROCESSING
      [S.POST_PROCESSING,  S.QUALITY_PASSED],
      [S.POST_PROCESSING,  S.QUALITY_FAILED],
      // QUALITY_PASSED
      [S.QUALITY_PASSED,   S.AWAITING_REVIEW],
      [S.QUALITY_PASSED,   S.UPLOADING],           // auto mode skips review
      // QUALITY_FAILED
      [S.QUALITY_FAILED,   S.SCRIPT_GENERATED],    // retry
      // AWAITING_REVIEW
      [S.AWAITING_REVIEW,  S.REVIEW_APPROVED],
      [S.AWAITING_REVIEW,  S.REVIEW_REJECTED],
      // REVIEW_APPROVED
      [S.REVIEW_APPROVED,  S.UPLOADING],
      // REVIEW_REJECTED
      [S.REVIEW_REJECTED,  S.SCRIPT_GENERATED],    // retry
      // UPLOADING
      [S.UPLOADING,        S.UPLOAD_SUCCESS],
      [S.UPLOADING,        S.UPLOAD_FAILED],
      // UPLOAD_SUCCESS
      [S.UPLOAD_SUCCESS,   S.PUBLISHED],
      // UPLOAD_FAILED
      [S.UPLOAD_FAILED,    S.UPLOADING],            // retry
    ];

    it.each(validCases)(
      'canTransition(%s → %s) returns true',
      (from, to) => {
        expect(canTransition(from, to)).toBe(true);
      },
    );
  });

  describe('canTransition — invalid transitions', () => {
    const invalidCases: [PipelineStatus, PipelineStatus][] = [
      // Terminal state has no outgoing transitions
      [S.PUBLISHED,        S.UPLOADING],
      [S.PUBLISHED,        S.UPLOAD_SUCCESS],
      // Backwards / nonsensical transitions
      [S.TREND_COLLECTED,  S.PUBLISHED],
      [S.SCRIPT_GENERATED, S.TREND_COLLECTED],
      [S.QUALITY_PASSED,   S.VIDEO_GENERATING],
      [S.UPLOADING,        S.SCRIPT_GENERATED],
      [S.UPLOAD_SUCCESS,   S.UPLOAD_FAILED],
      // Same-state self-loop (not modelled)
      [S.TREND_COLLECTED,  S.TREND_COLLECTED],
    ];

    it.each(invalidCases)(
      'canTransition(%s → %s) returns false',
      (from, to) => {
        expect(canTransition(from, to)).toBe(false);
      },
    );
  });

  // ── assertTransition ─────────────────────────

  describe('assertTransition', () => {
    it('does NOT throw for a valid transition (TREND_COLLECTED → SCRIPT_GENERATED)', () => {
      expect(() =>
        assertTransition(S.TREND_COLLECTED, S.SCRIPT_GENERATED),
      ).not.toThrow();
    });

    it('does NOT throw for other valid transitions', () => {
      expect(() => assertTransition(S.UPLOADING, S.UPLOAD_SUCCESS)).not.toThrow();
      expect(() => assertTransition(S.UPLOAD_SUCCESS, S.PUBLISHED)).not.toThrow();
    });

    it('throws InvalidTransitionError for an invalid transition', () => {
      expect(() =>
        assertTransition(S.PUBLISHED, S.TREND_COLLECTED),
      ).toThrowError(InvalidTransitionError);
    });

    it('throws InvalidTransitionError with statusCode 409', () => {
      try {
        assertTransition(S.TREND_COLLECTED, S.PUBLISHED);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidTransitionError);
        expect((err as InvalidTransitionError).statusCode).toBe(409);
      }
    });

    it('error message includes the from and to states', () => {
      try {
        assertTransition(S.VIDEO_GENERATING, S.PUBLISHED);
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).toContain(S.VIDEO_GENERATING);
        expect((err as Error).message).toContain(S.PUBLISHED);
      }
    });
  });

  // ── getNextStates ────────────────────────────

  describe('getNextStates', () => {
    it('returns [SCRIPT_GENERATED] for TREND_COLLECTED', () => {
      expect(getNextStates(S.TREND_COLLECTED)).toEqual([S.SCRIPT_GENERATED]);
    });

    it('returns both approval and auto paths from SCRIPT_GENERATED', () => {
      const next = getNextStates(S.SCRIPT_GENERATED);
      expect(next).toContain(S.SCRIPT_APPROVED);
      expect(next).toContain(S.VIDEO_GENERATING);
    });

    it('returns [VIDEO_GENERATING] for SCRIPT_APPROVED', () => {
      expect(getNextStates(S.SCRIPT_APPROVED)).toEqual([S.VIDEO_GENERATING]);
    });

    it('returns both success and failure from VIDEO_GENERATING', () => {
      const next = getNextStates(S.VIDEO_GENERATING);
      expect(next).toContain(S.VIDEO_GENERATED);
      expect(next).toContain(S.QUALITY_FAILED);
    });

    it('returns [POST_PROCESSING] for VIDEO_GENERATED', () => {
      expect(getNextStates(S.VIDEO_GENERATED)).toEqual([S.POST_PROCESSING]);
    });

    it('returns QUALITY_PASSED and QUALITY_FAILED for POST_PROCESSING', () => {
      const next = getNextStates(S.POST_PROCESSING);
      expect(next).toContain(S.QUALITY_PASSED);
      expect(next).toContain(S.QUALITY_FAILED);
    });

    it('returns AWAITING_REVIEW and UPLOADING for QUALITY_PASSED', () => {
      const next = getNextStates(S.QUALITY_PASSED);
      expect(next).toContain(S.AWAITING_REVIEW);
      expect(next).toContain(S.UPLOADING);
    });

    it('returns [SCRIPT_GENERATED] for QUALITY_FAILED (retry)', () => {
      expect(getNextStates(S.QUALITY_FAILED)).toEqual([S.SCRIPT_GENERATED]);
    });

    it('returns REVIEW_APPROVED and REVIEW_REJECTED for AWAITING_REVIEW', () => {
      const next = getNextStates(S.AWAITING_REVIEW);
      expect(next).toContain(S.REVIEW_APPROVED);
      expect(next).toContain(S.REVIEW_REJECTED);
    });

    it('returns [UPLOADING] for REVIEW_APPROVED', () => {
      expect(getNextStates(S.REVIEW_APPROVED)).toEqual([S.UPLOADING]);
    });

    it('returns [SCRIPT_GENERATED] for REVIEW_REJECTED (retry)', () => {
      expect(getNextStates(S.REVIEW_REJECTED)).toEqual([S.SCRIPT_GENERATED]);
    });

    it('returns UPLOAD_SUCCESS and UPLOAD_FAILED for UPLOADING', () => {
      const next = getNextStates(S.UPLOADING);
      expect(next).toContain(S.UPLOAD_SUCCESS);
      expect(next).toContain(S.UPLOAD_FAILED);
    });

    it('returns [PUBLISHED] for UPLOAD_SUCCESS', () => {
      expect(getNextStates(S.UPLOAD_SUCCESS)).toEqual([S.PUBLISHED]);
    });

    it('returns [UPLOADING] for UPLOAD_FAILED (retry)', () => {
      expect(getNextStates(S.UPLOAD_FAILED)).toEqual([S.UPLOADING]);
    });

    it('returns an empty array for terminal status PUBLISHED', () => {
      expect(getNextStates(S.PUBLISHED)).toEqual([]);
    });

    it('returns a new array on each call (not a shared reference)', () => {
      const a = getNextStates(S.TREND_COLLECTED);
      const b = getNextStates(S.TREND_COLLECTED);
      expect(a).not.toBe(b);
    });
  });

  // ── isTerminal ───────────────────────────────

  describe('isTerminal', () => {
    it('returns true ONLY for PUBLISHED', () => {
      for (const status of ALL_STATUSES) {
        if (status === S.PUBLISHED) {
          expect(isTerminal(status)).toBe(true);
        } else {
          expect(isTerminal(status)).toBe(false);
        }
      }
    });
  });

  // ── TRANSITION_MAP immutability ──────────────

  describe('TRANSITION_MAP', () => {
    it('is frozen (immutable)', () => {
      expect(Object.isFrozen(TRANSITION_MAP)).toBe(true);
    });

    it('has no entry for PUBLISHED (it is a terminal state)', () => {
      expect(TRANSITION_MAP[S.PUBLISHED]).toBeUndefined();
    });
  });
});

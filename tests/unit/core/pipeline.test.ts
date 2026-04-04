import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  Pipeline,
  PipelineContext,
  PipelineStage,
  StageTimeoutError,
  createPipelineContext,
} from '../../../src/core/pipeline';

// ─────────────────────────────────────────────
// Helper: build a fresh context for each test
// ─────────────────────────────────────────────

function makeCtx(overrides?: Partial<PipelineContext>): PipelineContext {
  return {
    contentId: 'content-001',
    userId: 'user-001',
    data: {},
    startedAt: Date.now(),
    stageDurations: new Map(),
    ...overrides,
  };
}

// ─────────────────────────────────────────────
// Helper: build a simple stage that resolves immediately
// ─────────────────────────────────────────────

function makeStage(
  name: string,
  opts: {
    execute?: (ctx: PipelineContext) => Promise<void>;
    rollback?: (ctx: PipelineContext) => Promise<void>;
    timeoutMs?: number;
  } = {},
): PipelineStage {
  return {
    name,
    execute: opts.execute ?? vi.fn(async () => {}),
    rollback: opts.rollback,
    timeoutMs: opts.timeoutMs,
  };
}

// ─────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────

describe('Pipeline', () => {
  // ── stage ordering ───────────────────────────

  describe('stage execution order', () => {
    it('executes stages in the order they were registered', async () => {
      const order: string[] = [];

      const stages = ['alpha', 'beta', 'gamma'].map((name) =>
        makeStage(name, {
          execute: async () => {
            order.push(name);
          },
        }),
      );

      const pipeline = new Pipeline(stages);
      await pipeline.run(makeCtx());

      expect(order).toEqual(['alpha', 'beta', 'gamma']);
    });

    it('passes the same context object to every stage', async () => {
      const seenCtxIds: string[] = [];

      const stages = ['s1', 's2'].map((name) =>
        makeStage(name, {
          execute: async (ctx) => {
            seenCtxIds.push(ctx.contentId);
          },
        }),
      );

      const ctx = makeCtx({ contentId: 'ctx-shared' });
      const pipeline = new Pipeline(stages);
      await pipeline.run(ctx);

      expect(seenCtxIds).toEqual(['ctx-shared', 'ctx-shared']);
    });

    it('accumulates mutations to ctx.data across stages', async () => {
      const stages: PipelineStage[] = [
        makeStage('step-1', {
          execute: async (ctx) => {
            (ctx.data as Record<string, unknown>)['step1'] = true;
          },
        }),
        makeStage('step-2', {
          execute: async (ctx) => {
            (ctx.data as Record<string, unknown>)['step2'] =
              (ctx.data as Record<string, unknown>)['step1'] === true ? 'saw-step1' : 'missed';
          },
        }),
      ];

      const ctx = makeCtx();
      const pipeline = new Pipeline(stages);
      await pipeline.run(ctx);

      expect((ctx.data as Record<string, unknown>)['step1']).toBe(true);
      expect((ctx.data as Record<string, unknown>)['step2']).toBe('saw-step1');
    });
  });

  // ── events: stage lifecycle ──────────────────

  describe('stage events', () => {
    it('emits stage:start before each stage executes', async () => {
      const started: string[] = [];
      const stages = ['a', 'b'].map((n) => makeStage(n));
      const pipeline = new Pipeline(stages);

      pipeline.on('stage:start', (name) => started.push(name));
      await pipeline.run(makeCtx());

      expect(started).toEqual(['a', 'b']);
    });

    it('emits stage:success with the stage name and duration after each stage', async () => {
      const successes: Array<{ name: string; duration: number }> = [];
      const stages = ['x', 'y'].map((n) => makeStage(n));
      const pipeline = new Pipeline(stages);

      pipeline.on('stage:success', (name, _ctx, durationMs) => {
        successes.push({ name, duration: durationMs });
      });

      await pipeline.run(makeCtx());

      expect(successes).toHaveLength(2);
      expect(successes[0]!.name).toBe('x');
      expect(successes[1]!.name).toBe('y');
      // Duration is a non-negative number
      for (const { duration } of successes) {
        expect(typeof duration).toBe('number');
        expect(duration).toBeGreaterThanOrEqual(0);
      }
    });

    it('records stage durations in ctx.stageDurations', async () => {
      const stages = ['s1', 's2'].map((n) => makeStage(n));
      const ctx = makeCtx();
      const pipeline = new Pipeline(stages);

      await pipeline.run(ctx);

      expect(ctx.stageDurations.has('s1')).toBe(true);
      expect(ctx.stageDurations.has('s2')).toBe(true);
    });

    it('emits stage:failure when a stage throws', async () => {
      const failures: string[] = [];
      const stages = [
        makeStage('good'),
        makeStage('bad', {
          execute: async () => {
            throw new Error('stage exploded');
          },
        }),
      ];

      const pipeline = new Pipeline(stages);
      pipeline.on('stage:failure', (name) => failures.push(name));

      await expect(pipeline.run(makeCtx())).rejects.toThrow();
      expect(failures).toContain('bad');
    });
  });

  // ── events: pipeline lifecycle ───────────────

  describe('pipeline events', () => {
    it('emits pipeline:success after all stages succeed', async () => {
      let succeeded = false;
      const pipeline = new Pipeline([makeStage('only')]);
      pipeline.on('pipeline:success', () => {
        succeeded = true;
      });

      await pipeline.run(makeCtx());
      expect(succeeded).toBe(true);
    });

    it('emits pipeline:failure when a stage throws, passing the error', async () => {
      const kaboom = new Error('kaboom');
      let capturedErr: Error | undefined;

      const pipeline = new Pipeline([
        makeStage('boom', {
          execute: async () => {
            throw kaboom;
          },
        }),
      ]);

      pipeline.on('pipeline:failure', (_ctx, err) => {
        capturedErr = err;
      });

      await expect(pipeline.run(makeCtx())).rejects.toThrow('kaboom');
      expect(capturedErr).toBe(kaboom);
    });

    it('does NOT emit pipeline:success when a stage fails', async () => {
      let successFired = false;
      const pipeline = new Pipeline([
        makeStage('fail', {
          execute: async () => {
            throw new Error('nope');
          },
        }),
      ]);

      pipeline.on('pipeline:success', () => {
        successFired = true;
      });

      await expect(pipeline.run(makeCtx())).rejects.toThrow();
      expect(successFired).toBe(false);
    });
  });

  // ── rollback ─────────────────────────────────

  describe('rollback on failure', () => {
    it('calls rollback on completed stages in reverse order when a later stage fails', async () => {
      const rollbackOrder: string[] = [];

      const stages: PipelineStage[] = [
        makeStage('stage-1', {
          rollback: async () => {
            rollbackOrder.push('stage-1');
          },
        }),
        makeStage('stage-2', {
          rollback: async () => {
            rollbackOrder.push('stage-2');
          },
        }),
        makeStage('stage-3', {
          execute: async () => {
            throw new Error('stage-3 failed');
          },
          rollback: async () => {
            rollbackOrder.push('stage-3');
          },
        }),
      ];

      const pipeline = new Pipeline(stages);
      await expect(pipeline.run(makeCtx())).rejects.toThrow();

      // stage-3 never completed, so only 1 and 2 should roll back — in reverse
      expect(rollbackOrder).toEqual(['stage-2', 'stage-1']);
    });

    it('skips rollback for stages without a rollback function', async () => {
      const rolled: string[] = [];

      const stages: PipelineStage[] = [
        makeStage('no-rollback'),           // no rollback defined
        makeStage('has-rollback', {
          rollback: async () => {
            rolled.push('has-rollback');
          },
        }),
        makeStage('boom', {
          execute: async () => {
            throw new Error('fail');
          },
        }),
      ];

      const pipeline = new Pipeline(stages);
      await expect(pipeline.run(makeCtx())).rejects.toThrow();

      expect(rolled).toContain('has-rollback');
      expect(rolled).not.toContain('no-rollback');
    });

    it('re-throws the original error after rollback', async () => {
      const originalError = new Error('the original error');

      const stages: PipelineStage[] = [
        makeStage('s1', {
          rollback: async () => {},
        }),
        makeStage('s2', {
          execute: async () => {
            throw originalError;
          },
        }),
      ];

      const pipeline = new Pipeline(stages);
      await expect(pipeline.run(makeCtx())).rejects.toThrow('the original error');
    });

    it('continues rollback of other stages even if one rollback throws', async () => {
      const rolled: string[] = [];

      const stages: PipelineStage[] = [
        makeStage('s1', {
          rollback: async () => {
            rolled.push('s1');
          },
        }),
        makeStage('s2', {
          rollback: async () => {
            throw new Error('rollback also failed');
          },
        }),
        makeStage('s3', {
          execute: async () => {
            throw new Error('original failure');
          },
        }),
      ];

      const pipeline = new Pipeline(stages);
      // Should still throw the original error, not the rollback error
      await expect(pipeline.run(makeCtx())).rejects.toThrow('original failure');
      // s1 rollback should still have been called despite s2 rollback failing
      expect(rolled).toContain('s1');
    });
  });

  // ── timeout ──────────────────────────────────

  describe('stage timeout', () => {
    it('rejects with StageTimeoutError when a stage exceeds its timeoutMs', async () => {
      const stage = makeStage('slow', {
        timeoutMs: 50, // 50 ms
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 500)); // hangs for 500 ms
        },
      });

      const pipeline = new Pipeline([stage]);
      await expect(pipeline.run(makeCtx())).rejects.toBeInstanceOf(StageTimeoutError);
    }, 3000);

    it('StageTimeoutError has statusCode 504', async () => {
      const stage = makeStage('slow', {
        timeoutMs: 30,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
      });

      const pipeline = new Pipeline([stage]);
      try {
        await pipeline.run(makeCtx());
        expect.fail('should have timed out');
      } catch (err) {
        expect(err).toBeInstanceOf(StageTimeoutError);
        expect((err as StageTimeoutError).statusCode).toBe(504);
      }
    }, 3000);

    it('does NOT time out when stage completes within timeoutMs', async () => {
      const stage = makeStage('fast', {
        timeoutMs: 500,
        execute: async () => {
          // completes immediately
        },
      });

      const pipeline = new Pipeline([stage]);
      await expect(pipeline.run(makeCtx())).resolves.toBeUndefined();
    });
  });

  // ── createPipelineContext helper ─────────────

  describe('createPipelineContext()', () => {
    it('creates a context with the correct fields', () => {
      const ctx = createPipelineContext('c-1', 'u-1', { key: 'value' });
      expect(ctx.contentId).toBe('c-1');
      expect(ctx.userId).toBe('u-1');
      expect(ctx.data).toEqual({ key: 'value' });
      expect(ctx.stageDurations).toBeInstanceOf(Map);
      expect(typeof ctx.startedAt).toBe('number');
    });
  });
});

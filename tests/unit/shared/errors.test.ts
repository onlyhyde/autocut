import { describe, it, expect } from 'vitest';
import {
  AppError,
  NotFoundError,
  ValidationError,
  AuthError,
  PlatformError,
  VideoGenerationError,
  RateLimitError,
  ConflictError,
  InvalidTokenError,
  TokenExpiredError,
  isAppError,
  isOperationalError,
} from '../../../src/shared/errors';

describe('errors', () => {
  // ── AppError (base) ──────────────────────────

  describe('AppError', () => {
    it('has the correct statusCode, code, and isOperational properties', () => {
      const err = new AppError('something went wrong', 500, 'INTERNAL', false);
      expect(err.statusCode).toBe(500);
      expect(err.code).toBe('INTERNAL');
      expect(err.isOperational).toBe(false);
    });

    it('defaults isOperational to true', () => {
      const err = new AppError('oops', 500, 'ERR');
      expect(err.isOperational).toBe(true);
    });

    it('sets the message correctly', () => {
      const err = new AppError('hello error', 400, 'BAD');
      expect(err.message).toBe('hello error');
    });

    it('stores optional details', () => {
      const details = { field: 'email', reason: 'invalid' };
      const err = new AppError('bad input', 400, 'VALIDATION', true, details);
      expect(err.details).toEqual(details);
    });

    it('is an instance of Error', () => {
      const err = new AppError('test', 500, 'X');
      expect(err).toBeInstanceOf(Error);
    });

    it('name is set to the class name', () => {
      const err = new AppError('test', 500, 'X');
      expect(err.name).toBe('AppError');
    });
  });

  // ── serialize() ──────────────────────────────

  describe('AppError.serialize()', () => {
    it('returns the correct JSON shape', () => {
      const err = new AppError('bad request', 400, 'BAD_REQUEST', true);
      const serialized = err.serialize();
      expect(serialized).toEqual({
        error: {
          code: 'BAD_REQUEST',
          message: 'bad request',
          statusCode: 400,
        },
      });
    });

    it('includes details when present', () => {
      const details = { field: 'name' };
      const err = new AppError('invalid', 422, 'INVALID', true, details);
      const serialized = err.serialize();
      expect(serialized.error.details).toEqual(details);
    });

    it('omits the details key when details is undefined', () => {
      const err = new AppError('test', 500, 'X');
      const serialized = err.serialize();
      expect('details' in serialized.error).toBe(false);
    });
  });

  // ── NotFoundError ────────────────────────────

  describe('NotFoundError', () => {
    it('has statusCode 404', () => {
      const err = new NotFoundError('Video');
      expect(err.statusCode).toBe(404);
    });

    it('has code NOT_FOUND', () => {
      const err = new NotFoundError('Video');
      expect(err.code).toBe('NOT_FOUND');
    });

    it('message includes the resource name', () => {
      const err = new NotFoundError('Video');
      expect(err.message).toContain('Video');
    });

    it('message includes the id when provided', () => {
      const err = new NotFoundError('Video', 'vid-123');
      expect(err.message).toContain('vid-123');
    });

    it('is operational', () => {
      expect(new NotFoundError('X').isOperational).toBe(true);
    });
  });

  // ── ValidationError ──────────────────────────

  describe('ValidationError', () => {
    it('has statusCode 400', () => {
      const err = new ValidationError('invalid input');
      expect(err.statusCode).toBe(400);
    });

    it('has code VALIDATION_ERROR', () => {
      const err = new ValidationError('invalid input');
      expect(err.code).toBe('VALIDATION_ERROR');
    });

    it('stores issues array in details', () => {
      const issues = [
        { field: 'email', message: 'required' },
        { field: 'name', message: 'too short' },
      ];
      const err = new ValidationError('invalid', issues);
      expect(err.details).toEqual(issues);
    });

    it('works without issues', () => {
      const err = new ValidationError('bad input');
      expect(err.statusCode).toBe(400);
    });
  });

  // ── AuthError ────────────────────────────────

  describe('AuthError', () => {
    it('defaults to statusCode 401', () => {
      const err = new AuthError('not authenticated');
      expect(err.statusCode).toBe(401);
    });

    it('defaults to code UNAUTHORIZED', () => {
      const err = new AuthError('not authenticated');
      expect(err.code).toBe('UNAUTHORIZED');
    });

    it('can be constructed as FORBIDDEN with statusCode 403', () => {
      const err = new AuthError('no access', 'FORBIDDEN', 403);
      expect(err.statusCode).toBe(403);
      expect(err.code).toBe('FORBIDDEN');
    });

    it('accepts all valid AuthErrorCodes', () => {
      const codes = ['UNAUTHORIZED', 'FORBIDDEN', 'TOKEN_EXPIRED', 'TOKEN_INVALID', 'TOKEN_MISSING'] as const;
      for (const code of codes) {
        const err = new AuthError('test', code);
        expect(err.code).toBe(code);
      }
    });
  });

  // ── PlatformError ────────────────────────────

  describe('PlatformError', () => {
    it('has statusCode 502', () => {
      const err = new PlatformError('upstream failed', 'youtube');
      expect(err.statusCode).toBe(502);
    });

    it('has code PLATFORM_ERROR', () => {
      const err = new PlatformError('upstream failed', 'youtube');
      expect(err.code).toBe('PLATFORM_ERROR');
    });

    it('exposes the platform field directly', () => {
      const err = new PlatformError('tiktok error', 'tiktok');
      expect(err.platform).toBe('tiktok');
    });

    it('stores platform in details', () => {
      const err = new PlatformError('ig error', 'instagram', {
        platformCode: 400,
        platformMessage: 'bad media',
      });
      expect((err.details as Record<string, unknown>)['platform']).toBe('instagram');
      expect((err.details as Record<string, unknown>)['platformCode']).toBe(400);
    });
  });

  // ── VideoGenerationError ─────────────────────

  describe('VideoGenerationError', () => {
    it('has statusCode 500', () => {
      const err = new VideoGenerationError('render failed', 'video_render');
      expect(err.statusCode).toBe(500);
    });

    it('has code VIDEO_GENERATION_ERROR', () => {
      const err = new VideoGenerationError('tts failed', 'tts_synthesis');
      expect(err.code).toBe('VIDEO_GENERATION_ERROR');
    });

    it('exposes the stage field', () => {
      const err = new VideoGenerationError('script failed', 'script_generation');
      expect(err.stage).toBe('script_generation');
    });

    it('exposes contentJobId when provided', () => {
      const err = new VideoGenerationError('fail', 'upload_to_gcs', 'job-42');
      expect(err.contentJobId).toBe('job-42');
    });

    it('attaches the cause error', () => {
      const cause = new Error('root cause');
      const err = new VideoGenerationError('wrap', 'ffmpeg_compose', undefined, cause);
      expect(err.cause).toBe(cause);
    });
  });

  // ── RateLimitError ───────────────────────────

  describe('RateLimitError', () => {
    it('has statusCode 429', () => {
      const err = new RateLimitError(30);
      expect(err.statusCode).toBe(429);
    });

    it('has code RATE_LIMIT_EXCEEDED', () => {
      const err = new RateLimitError(30);
      expect(err.code).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('exposes retryAfterSeconds', () => {
      const err = new RateLimitError(60);
      expect(err.retryAfterSeconds).toBe(60);
    });

    it('includes retryAfterSeconds in the message', () => {
      const err = new RateLimitError(45);
      expect(err.message).toContain('45');
    });
  });

  // ── ConflictError ────────────────────────────

  describe('ConflictError', () => {
    it('has statusCode 409', () => {
      const err = new ConflictError('already exists');
      expect(err.statusCode).toBe(409);
    });

    it('has code CONFLICT', () => {
      const err = new ConflictError('duplicate');
      expect(err.code).toBe('CONFLICT');
    });
  });

  // ── InvalidTokenError / TokenExpiredError ────

  describe('token convenience subclasses', () => {
    it('InvalidTokenError has code TOKEN_INVALID and statusCode 401', () => {
      const err = new InvalidTokenError();
      expect(err.code).toBe('TOKEN_INVALID');
      expect(err.statusCode).toBe(401);
    });

    it('TokenExpiredError has code TOKEN_EXPIRED and statusCode 401', () => {
      const err = new TokenExpiredError();
      expect(err.code).toBe('TOKEN_EXPIRED');
      expect(err.statusCode).toBe(401);
    });
  });

  // ── isAppError() type guard ──────────────────

  describe('isAppError()', () => {
    it('returns true for any AppError subclass', () => {
      expect(isAppError(new AppError('x', 500, 'X'))).toBe(true);
      expect(isAppError(new NotFoundError('Y'))).toBe(true);
      expect(isAppError(new ValidationError('z'))).toBe(true);
      expect(isAppError(new RateLimitError(10))).toBe(true);
    });

    it('returns false for a plain Error', () => {
      expect(isAppError(new Error('plain'))).toBe(false);
    });

    it('returns false for null and non-error values', () => {
      expect(isAppError(null)).toBe(false);
      expect(isAppError('string error')).toBe(false);
      expect(isAppError(42)).toBe(false);
      expect(isAppError(undefined)).toBe(false);
    });
  });

  // ── isOperationalError() ─────────────────────

  describe('isOperationalError()', () => {
    it('returns true for operational AppErrors', () => {
      const err = new AppError('operational', 400, 'OP', true);
      expect(isOperationalError(err)).toBe(true);
    });

    it('returns false for non-operational AppErrors', () => {
      const err = new AppError('programmer error', 500, 'BUG', false);
      expect(isOperationalError(err)).toBe(false);
    });

    it('returns false for plain Errors (not AppError)', () => {
      expect(isOperationalError(new Error('plain'))).toBe(false);
    });

    it('NotFoundError is operational', () => {
      expect(isOperationalError(new NotFoundError('Foo'))).toBe(true);
    });

    it('RateLimitError is operational', () => {
      expect(isOperationalError(new RateLimitError(5))).toBe(true);
    });
  });
});

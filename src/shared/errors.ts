import type { SupportedPlatform } from './types/platform.types.js';

// ─────────────────────────────────────────────
// Error serialisation shape returned in API responses
// ─────────────────────────────────────────────

export interface SerializedError {
  error: {
    code: string;
    message: string;
    statusCode: number;
    details?: unknown;
  };
}

// ─────────────────────────────────────────────
// Base error
// ─────────────────────────────────────────────

export class AppError extends Error {
  /** HTTP status code */
  readonly statusCode: number;
  /** Machine-readable string identifier */
  readonly code: string;
  /**
   * true  → expected operational failure (log at warn level, no pager alert)
   * false → programmer error or unexpected condition (log at error level)
   */
  readonly isOperational: boolean;
  /** Optional structured context for debugging */
  readonly details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    isOperational = true,
    details?: unknown,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = isOperational;
    this.details = details;
    // Maintain proper prototype chain in transpiled code
    Object.setPrototypeOf(this, new.target.prototype);
    Error.captureStackTrace(this, this.constructor);
  }

  serialize(): SerializedError {
    return {
      error: {
        code: this.code,
        message: this.message,
        statusCode: this.statusCode,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

// ─────────────────────────────────────────────
// 404 Not Found
// ─────────────────────────────────────────────

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    const message = id
      ? `${resource} with id '${id}' was not found`
      : `${resource} was not found`;
    super(message, 404, 'NOT_FOUND', true);
  }
}

// ─────────────────────────────────────────────
// 400 Validation
// ─────────────────────────────────────────────

export interface ValidationIssue {
  field: string;
  message: string;
}

export class ValidationError extends AppError {
  constructor(message: string, issues?: ValidationIssue[]) {
    super(message, 400, 'VALIDATION_ERROR', true, issues);
  }
}

// ─────────────────────────────────────────────
// 401 / 403 Auth
// ─────────────────────────────────────────────

export type AuthErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_INVALID'
  | 'TOKEN_MISSING';

export class AuthError extends AppError {
  constructor(
    message: string,
    code: AuthErrorCode = 'UNAUTHORIZED',
    statusCode: 401 | 403 = 401,
  ) {
    super(message, statusCode, code, true);
  }
}

// ─────────────────────────────────────────────
// 502 Platform (upstream social platform error)
// ─────────────────────────────────────────────

export interface PlatformErrorDetails {
  platform: SupportedPlatform;
  platformCode?: string | number;
  platformMessage?: string;
}

export class PlatformError extends AppError {
  readonly platform: SupportedPlatform;

  constructor(
    message: string,
    platform: SupportedPlatform,
    details?: Omit<PlatformErrorDetails, 'platform'>,
  ) {
    super(message, 502, 'PLATFORM_ERROR', true, { platform, ...details });
    this.platform = platform;
  }
}

// ─────────────────────────────────────────────
// 500 Video generation
// ─────────────────────────────────────────────

export type VideoGenerationStage =
  | 'script_generation'
  | 'tts_synthesis'
  | 'video_render'
  | 'ffmpeg_compose'
  | 'upload_to_gcs'
  | 'translation';

export class VideoGenerationError extends AppError {
  readonly stage: VideoGenerationStage;
  readonly contentJobId?: string;

  constructor(
    message: string,
    stage: VideoGenerationStage,
    contentJobId?: string,
    cause?: Error,
  ) {
    super(
      message,
      500,
      'VIDEO_GENERATION_ERROR',
      true,
      { stage, contentJobId, cause: cause?.message },
    );
    this.stage = stage;
    this.contentJobId = contentJobId;
    if (cause) {
      this.cause = cause;
    }
  }
}

// ─────────────────────────────────────────────
// 409 Conflict
// ─────────────────────────────────────────────

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'CONFLICT', true, details);
  }
}

// ─────────────────────────────────────────────
// Token-specific auth errors (convenience subclasses)
// ─────────────────────────────────────────────

export class InvalidTokenError extends AuthError {
  constructor(message = 'Token is invalid') {
    super(message, 'TOKEN_INVALID', 401);
  }
}

export class TokenExpiredError extends AuthError {
  constructor(message = 'Token has expired') {
    super(message, 'TOKEN_EXPIRED', 401);
  }
}

// ─────────────────────────────────────────────
// 429 Rate limit
// ─────────────────────────────────────────────

export class RateLimitError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(
      `Rate limit exceeded. Retry after ${retryAfterSeconds} seconds.`,
      429,
      'RATE_LIMIT_EXCEEDED',
      true,
      { retryAfterSeconds },
    );
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// ─────────────────────────────────────────────
// Type guard
// ─────────────────────────────────────────────

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function isOperationalError(err: unknown): boolean {
  return isAppError(err) && err.isOperational;
}

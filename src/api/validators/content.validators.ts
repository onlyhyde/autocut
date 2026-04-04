import { z } from 'zod';

// ─────────────────────────────────────────────
// Shared enums (mirrors drizzle schema values)
// ─────────────────────────────────────────────

const contentStatusValues = [
  'pending',
  'trend_fetching',
  'scripting',
  'video_rendering',
  'quality_check',
  'localizing',
  'ready',
  'publishing',
  'published',
  'failed',
] as const;

const contentModeValues = ['auto', 'semi-auto', 'manual'] as const;

const supportedPlatformValues = ['youtube', 'tiktok', 'instagram'] as const;

// ─────────────────────────────────────────────
// listContentsQuerySchema
// ─────────────────────────────────────────────

export const listContentsQuerySchema = z.object({
  page: z.coerce
    .number()
    .int('page must be an integer')
    .min(1, 'page must be at least 1')
    .default(1),
  limit: z.coerce
    .number()
    .int('limit must be an integer')
    .min(1, 'limit must be at least 1')
    .max(100, 'limit must not exceed 100')
    .default(20),
  status: z.enum(contentStatusValues).optional(),
  platform: z.enum(supportedPlatformValues).optional(),
  productId: z.string().uuid('productId must be a UUID').optional(),
});

export type ListContentsQuery = z.infer<typeof listContentsQuerySchema>;

// ─────────────────────────────────────────────
// createContentSchema
// ─────────────────────────────────────────────

const trendDataSchema = z.object({
  keywords: z.array(z.string()).min(1, 'At least one keyword is required'),
  source: z.string().min(1),
  score: z.number().min(0).max(1),
  fetchedAt: z.string().datetime({ message: 'fetchedAt must be an ISO-8601 datetime' }),
});

const videoScriptSchema = z.object({
  hook: z.string().min(1, 'hook is required'),
  body: z
    .array(z.string().min(1))
    .min(1, 'body must have at least one segment'),
  cta: z.string().min(1, 'cta is required'),
  durationSeconds: z.number().int().positive('durationSeconds must be a positive integer'),
  visualNotes: z.array(z.string()).optional(),
});

/**
 * Discriminated union for the three content pipeline modes.
 *
 * - manual:    caller supplies a full script
 * - semi-auto: caller supplies productId + optional style; AI generates script pending approval
 * - auto:      caller supplies productId + optional style; fully unattended pipeline
 */
export const createContentSchema = z
  .discriminatedUnion('mode', [
    // ── manual ────────────────────────────────────
    z.object({
      mode: z.literal('manual'),
      productId: z.string().uuid('productId must be a UUID'),
      script: videoScriptSchema,
      style: z.string().max(100).optional(),
      trendData: trendDataSchema.optional(),
    }),
    // ── semi-auto ─────────────────────────────────
    z.object({
      mode: z.literal('semi-auto'),
      productId: z.string().uuid('productId must be a UUID'),
      style: z.string().max(100).optional(),
      trendData: trendDataSchema.optional(),
    }),
    // ── auto ──────────────────────────────────────
    z.object({
      mode: z.literal('auto'),
      productId: z.string().uuid('productId must be a UUID'),
      style: z.string().max(100).optional(),
      trendData: trendDataSchema.optional(),
    }),
  ])
  .refine(
    (data) => contentModeValues.includes(data.mode),
    { message: 'mode must be one of: auto, semi-auto, manual' },
  );

export type CreateContentBody = z.infer<typeof createContentSchema>;

// ─────────────────────────────────────────────
// approveContentSchema
// ─────────────────────────────────────────────

export const approveContentSchema = z.object({
  /** Optionally override the script before approval */
  script: videoScriptSchema.optional(),
  /** Reviewer notes attached to the audit trail */
  notes: z.string().max(1000).optional(),
});

export type ApproveContentBody = z.infer<typeof approveContentSchema>;

// ─────────────────────────────────────────────
// rejectContentSchema
// ─────────────────────────────────────────────

export const rejectContentSchema = z.object({
  reason: z
    .string({ required_error: 'A rejection reason is required' })
    .min(1, 'reason must not be empty')
    .max(1000),
});

export type RejectContentBody = z.infer<typeof rejectContentSchema>;

import { describe, it, expect } from 'vitest';
import {
  loginSchema,
  refreshTokenSchema,
} from '../../../src/api/validators/auth.validators';
import {
  listContentsQuerySchema,
  createContentSchema,
  approveContentSchema,
  rejectContentSchema,
} from '../../../src/api/validators/content.validators';

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Extracts flattened error messages from a Zod SafeParseError result */
function errorMessages(result: ReturnType<typeof loginSchema.safeParse>): string[] {
  if (result.success) return [];
  return result.error.issues.map((i) => i.message);
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth validators
// ─────────────────────────────────────────────────────────────────────────────

describe('loginSchema', () => {
  it('accepts valid email and password', () => {
    const result = loginSchema.safeParse({
      email: 'user@example.com',
      password: 'securePass1',
    });
    expect(result.success).toBe(true);
  });

  it('rejects input when email is missing', () => {
    const result = loginSchema.safeParse({ password: 'securePass1' });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /email/i.test(m))).toBe(true);
  });

  it('rejects invalid email format', () => {
    const result = loginSchema.safeParse({
      email: 'not-an-email',
      password: 'securePass1',
    });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /email/i.test(m))).toBe(true);
  });

  it('rejects empty password', () => {
    const result = loginSchema.safeParse({
      email: 'user@example.com',
      password: '',
    });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /password/i.test(m))).toBe(true);
  });

  it('rejects password shorter than 8 characters', () => {
    const result = loginSchema.safeParse({
      email: 'user@example.com',
      password: 'short',
    });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /password/i.test(m))).toBe(true);
  });

  it('rejects input when password is missing', () => {
    const result = loginSchema.safeParse({ email: 'user@example.com' });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /password/i.test(m))).toBe(true);
  });

  it('normalizes email to lowercase', () => {
    const result = loginSchema.safeParse({
      email: 'User@EXAMPLE.COM',
      password: 'securePass1',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.email).toBe('user@example.com');
    }
  });
});

describe('refreshTokenSchema', () => {
  it('accepts a valid refreshToken string', () => {
    const result = refreshTokenSchema.safeParse({
      refreshToken: 'some-valid-token-value',
    });
    expect(result.success).toBe(true);
  });

  it('rejects empty string refreshToken', () => {
    const result = refreshTokenSchema.safeParse({ refreshToken: '' });
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /refreshToken/i.test(m))).toBe(true);
  });

  it('rejects missing refreshToken field', () => {
    const result = refreshTokenSchema.safeParse({});
    expect(result.success).toBe(false);
    const msgs = errorMessages(result as any);
    expect(msgs.some((m) => /refreshToken/i.test(m))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Content validators — listContentsQuerySchema
// ─────────────────────────────────────────────────────────────────────────────

describe('listContentsQuerySchema', () => {
  it('accepts an empty object (all fields are optional with defaults)', () => {
    const result = listContentsQuerySchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('applies default page of 1 when not provided', () => {
    const result = listContentsQuerySchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.page).toBe(1);
    }
  });

  it('applies default limit of 20 when not provided', () => {
    const result = listContentsQuerySchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(20);
    }
  });

  it('coerces page from string to number', () => {
    const result = listContentsQuerySchema.safeParse({ page: '3' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.page).toBe(3);
    }
  });

  it('coerces limit from string to number', () => {
    const result = listContentsQuerySchema.safeParse({ limit: '50' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(50);
    }
  });

  it('rejects an invalid status value', () => {
    const result = listContentsQuerySchema.safeParse({ status: 'not-a-real-status' });
    expect(result.success).toBe(false);
  });

  it('accepts a valid status value', () => {
    const result = listContentsQuerySchema.safeParse({ status: 'pending' });
    expect(result.success).toBe(true);
  });

  it('accepts a valid platform value', () => {
    const result = listContentsQuerySchema.safeParse({ platform: 'youtube' });
    expect(result.success).toBe(true);
  });

  it('rejects an invalid platform value', () => {
    const result = listContentsQuerySchema.safeParse({ platform: 'snapchat' });
    expect(result.success).toBe(false);
  });

  it('rejects page less than 1', () => {
    const result = listContentsQuerySchema.safeParse({ page: '0' });
    expect(result.success).toBe(false);
  });

  it('rejects limit greater than 100', () => {
    const result = listContentsQuerySchema.safeParse({ limit: '101' });
    expect(result.success).toBe(false);
  });

  it('accepts a valid productId UUID', () => {
    const result = listContentsQuerySchema.safeParse({
      productId: '550e8400-e29b-41d4-a716-446655440000',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a non-UUID productId', () => {
    const result = listContentsQuerySchema.safeParse({ productId: 'not-a-uuid' });
    expect(result.success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Content validators — createContentSchema
// ─────────────────────────────────────────────────────────────────────────────

const validScript = {
  hook: 'Opening hook line',
  body: ['Body segment one', 'Body segment two'],
  cta: 'Call to action',
  durationSeconds: 30,
};

const validProductId = '550e8400-e29b-41d4-a716-446655440000';

describe('createContentSchema', () => {
  describe('manual mode', () => {
    it('accepts valid manual mode input with a script', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: validScript,
      });
      expect(result.success).toBe(true);
    });

    it('accepts optional style field in manual mode', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: validScript,
        style: 'energetic',
      });
      expect(result.success).toBe(true);
    });

    it('rejects manual mode when script is missing', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        // script omitted intentionally
      });
      expect(result.success).toBe(false);
    });

    it('rejects manual mode when script.hook is empty', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: { ...validScript, hook: '' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects manual mode when script.body is empty array', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: { ...validScript, body: [] },
      });
      expect(result.success).toBe(false);
    });

    it('rejects manual mode when script.cta is empty', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: { ...validScript, cta: '' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects manual mode when durationSeconds is not a positive integer', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: validProductId,
        script: { ...validScript, durationSeconds: -5 },
      });
      expect(result.success).toBe(false);
    });

    it('rejects manual mode when productId is not a UUID', () => {
      const result = createContentSchema.safeParse({
        mode: 'manual',
        productId: 'not-a-uuid',
        script: validScript,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('auto mode', () => {
    it('accepts valid auto mode input without a script', () => {
      const result = createContentSchema.safeParse({
        mode: 'auto',
        productId: validProductId,
      });
      expect(result.success).toBe(true);
    });

    it('accepts optional style field in auto mode', () => {
      const result = createContentSchema.safeParse({
        mode: 'auto',
        productId: validProductId,
        style: 'calm',
      });
      expect(result.success).toBe(true);
    });

    it('accepts optional trendData in auto mode', () => {
      const result = createContentSchema.safeParse({
        mode: 'auto',
        productId: validProductId,
        trendData: {
          keywords: ['react', 'nextjs'],
          source: 'google-trends',
          score: 0.85,
          fetchedAt: '2024-01-01T00:00:00Z',
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects auto mode when trendData.keywords is empty', () => {
      const result = createContentSchema.safeParse({
        mode: 'auto',
        productId: validProductId,
        trendData: {
          keywords: [],
          source: 'google-trends',
          score: 0.5,
          fetchedAt: '2024-01-01T00:00:00Z',
        },
      });
      expect(result.success).toBe(false);
    });

    it('rejects auto mode when trendData.fetchedAt is not a valid ISO-8601 datetime', () => {
      const result = createContentSchema.safeParse({
        mode: 'auto',
        productId: validProductId,
        trendData: {
          keywords: ['test'],
          source: 'google-trends',
          score: 0.5,
          fetchedAt: 'not-a-datetime',
        },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('semi-auto mode', () => {
    it('accepts valid semi-auto mode input without a script', () => {
      const result = createContentSchema.safeParse({
        mode: 'semi-auto',
        productId: validProductId,
      });
      expect(result.success).toBe(true);
    });
  });

  describe('invalid mode', () => {
    it('rejects an unknown mode value', () => {
      const result = createContentSchema.safeParse({
        mode: 'unknown-mode',
        productId: validProductId,
      });
      expect(result.success).toBe(false);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Content validators — approveContentSchema
// ─────────────────────────────────────────────────────────────────────────────

describe('approveContentSchema', () => {
  it('accepts an empty object (all fields optional)', () => {
    const result = approveContentSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('accepts an optional scriptOverride (script field)', () => {
    const result = approveContentSchema.safeParse({
      script: validScript,
    });
    expect(result.success).toBe(true);
  });

  it('accepts optional notes field', () => {
    const result = approveContentSchema.safeParse({
      notes: 'Looks good, approved.',
    });
    expect(result.success).toBe(true);
  });

  it('accepts both script and notes together', () => {
    const result = approveContentSchema.safeParse({
      script: validScript,
      notes: 'Minor adjustments applied.',
    });
    expect(result.success).toBe(true);
  });

  it('rejects script override when hook is empty', () => {
    const result = approveContentSchema.safeParse({
      script: { ...validScript, hook: '' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects notes exceeding 1000 characters', () => {
    const result = approveContentSchema.safeParse({
      notes: 'a'.repeat(1001),
    });
    expect(result.success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Content validators — rejectContentSchema
// ─────────────────────────────────────────────────────────────────────────────

describe('rejectContentSchema', () => {
  it('accepts a valid reason string', () => {
    const result = rejectContentSchema.safeParse({
      reason: 'Script does not meet brand guidelines.',
    });
    expect(result.success).toBe(true);
  });

  it('rejects missing reason field', () => {
    const result = rejectContentSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('rejects empty reason string', () => {
    const result = rejectContentSchema.safeParse({ reason: '' });
    expect(result.success).toBe(false);
  });

  it('rejects reason exceeding 1000 characters', () => {
    const result = rejectContentSchema.safeParse({ reason: 'x'.repeat(1001) });
    expect(result.success).toBe(false);
  });

  it('accepts reason at exactly 1000 characters', () => {
    const result = rejectContentSchema.safeParse({ reason: 'x'.repeat(1000) });
    expect(result.success).toBe(true);
  });
});

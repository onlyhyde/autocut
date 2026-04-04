import { z } from 'zod';

// ─────────────────────────────────────────────
// login
// ─────────────────────────────────────────────

export const loginSchema = z.object({
  email: z
    .string({ required_error: 'Email is required' })
    .email('Must be a valid email address')
    .toLowerCase()
    .max(255),
  password: z
    .string({ required_error: 'Password is required' })
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must not exceed 128 characters'),
});

export type LoginBody = z.infer<typeof loginSchema>;

// ─────────────────────────────────────────────
// refresh token
// ─────────────────────────────────────────────

export const refreshTokenSchema = z.object({
  refreshToken: z
    .string({ required_error: 'refreshToken is required' })
    .min(1, 'refreshToken must not be empty'),
});

export type RefreshTokenBody = z.infer<typeof refreshTokenSchema>;

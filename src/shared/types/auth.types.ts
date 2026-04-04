// ─────────────────────────────────────────────
// JWT / Auth types
// ─────────────────────────────────────────────

export interface JwtPayload {
  sub: string;   // userId
  email: string;
  role: 'admin' | 'editor' | 'viewer';
}

export type UserRole = JwtPayload['role'];

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
}

// ─────────────────────────────────────────────
// Audit log types (auth-specific)
// ─────────────────────────────────────────────

export type AuthAuditAction =
  | 'auth.login.success'
  | 'auth.login.failure'
  | 'auth.logout'
  | 'auth.token.refresh'
  | 'token.store'
  | 'token.retrieve'
  | 'token.refresh';

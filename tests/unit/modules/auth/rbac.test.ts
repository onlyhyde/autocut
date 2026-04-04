import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  requirePermission,
  requireRole,
  ROLE_PERMISSIONS,
  hasPermission,
} from '../../../../src/modules/auth/rbac.guard';
import type { UserRole } from '../../../../src/shared/types/auth.types';

// ─────────────────────────────────────────────
// Mock Fastify request / reply helpers
// ─────────────────────────────────────────────

function makeRequest(user?: { id: string; role: UserRole }) {
  return { user } as unknown as Parameters<ReturnType<typeof requirePermission>>[0];
}

function makeReply() {
  const reply = {
    _code: 0,
    _body: undefined as unknown,
    code(statusCode: number) {
      this._code = statusCode;
      return this;
    },
    send(body: unknown) {
      this._body = body;
      return this;
    },
  };
  return reply as typeof reply & Parameters<ReturnType<typeof requirePermission>>[1];
}

// ─────────────────────────────────────────────
// Helper: invoke a preHandler and collect the reply
// ─────────────────────────────────────────────

async function invoke(
  handler: ReturnType<typeof requirePermission>,
  user?: { id: string; role: UserRole },
) {
  const request = makeRequest(user);
  const reply = makeReply();
  await handler(request, reply, () => {});
  return reply;
}

// ─────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────

describe('rbac.guard', () => {
  // ── ROLE_PERMISSIONS map ─────────────────────

  describe('ROLE_PERMISSIONS', () => {
    it('admin has wildcard permission "*"', () => {
      expect(ROLE_PERMISSIONS['admin']).toContain('*');
    });

    it('editor has content:read, content:write, content:approve, analytics:read', () => {
      const editorPerms = ROLE_PERMISSIONS['editor'];
      expect(editorPerms).toContain('content:read');
      expect(editorPerms).toContain('content:write');
      expect(editorPerms).toContain('content:approve');
      expect(editorPerms).toContain('analytics:read');
    });

    it('viewer has content:read and analytics:read only', () => {
      const viewerPerms = ROLE_PERMISSIONS['viewer'];
      expect(viewerPerms).toContain('content:read');
      expect(viewerPerms).toContain('analytics:read');
    });

    it('viewer does NOT have content:write', () => {
      expect(ROLE_PERMISSIONS['viewer']).not.toContain('content:write');
    });

    it('viewer does NOT have content:approve', () => {
      expect(ROLE_PERMISSIONS['viewer']).not.toContain('content:approve');
    });
  });

  // ── hasPermission() ──────────────────────────

  describe('hasPermission()', () => {
    it('admin has every specific permission (wildcard)', () => {
      for (const perm of ['content:read', 'content:write', 'analytics:read', 'admin:delete']) {
        expect(hasPermission('admin', perm)).toBe(true);
      }
    });

    it('editor has content:read', () => {
      expect(hasPermission('editor', 'content:read')).toBe(true);
    });

    it('editor has content:write', () => {
      expect(hasPermission('editor', 'content:write')).toBe(true);
    });

    it('editor has content:approve', () => {
      expect(hasPermission('editor', 'content:approve')).toBe(true);
    });

    it('editor has analytics:read', () => {
      expect(hasPermission('editor', 'analytics:read')).toBe(true);
    });

    it('viewer has content:read', () => {
      expect(hasPermission('viewer', 'content:read')).toBe(true);
    });

    it('viewer has analytics:read', () => {
      expect(hasPermission('viewer', 'analytics:read')).toBe(true);
    });

    it('viewer does NOT have content:write', () => {
      expect(hasPermission('viewer', 'content:write')).toBe(false);
    });

    it('viewer does NOT have content:approve', () => {
      expect(hasPermission('viewer', 'content:approve')).toBe(false);
    });

    it('viewer does NOT have analytics:write (not in list)', () => {
      expect(hasPermission('viewer', 'analytics:write')).toBe(false);
    });
  });

  // ── requirePermission — no user ──────────────

  describe('requirePermission — unauthenticated request', () => {
    it('responds with status 401 when request.user is undefined', async () => {
      const handler = requirePermission('content:read');
      const reply = await invoke(handler, undefined);
      expect(reply._code).toBe(401);
    });

    it('sends a serialized error body when no user is present', async () => {
      const handler = requirePermission('content:read');
      const reply = await invoke(handler, undefined);
      expect((reply._body as Record<string, unknown>)['error']).toBeDefined();
    });
  });

  // ── requirePermission — permission denied ────

  describe('requirePermission — insufficient permissions', () => {
    it('responds with status 403 when viewer requests content:write', async () => {
      const handler = requirePermission('content:write');
      const reply = await invoke(handler, { id: 'u1', role: 'viewer' });
      expect(reply._code).toBe(403);
    });

    it('responds with status 403 when viewer requests content:approve', async () => {
      const handler = requirePermission('content:approve');
      const reply = await invoke(handler, { id: 'u1', role: 'viewer' });
      expect(reply._code).toBe(403);
    });

    it('sends a serialized FORBIDDEN error body', async () => {
      const handler = requirePermission('content:write');
      const reply = await invoke(handler, { id: 'u1', role: 'viewer' });
      const body = reply._body as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
    });
  });

  // ── requirePermission — permission granted ───

  describe('requirePermission — permission granted', () => {
    it('does not call reply.code or send when admin has the permission', async () => {
      const reply = makeReply();
      const codeSpy = vi.spyOn(reply, 'code');
      const handler = requirePermission('content:write');
      const request = makeRequest({ id: 'admin1', role: 'admin' });
      await handler(request, reply as unknown as Parameters<typeof handler>[1], () => {});
      expect(codeSpy).not.toHaveBeenCalled();
    });

    it('does not send a response when editor has content:read', async () => {
      const reply = makeReply();
      const sendSpy = vi.spyOn(reply, 'send');
      const handler = requirePermission('content:read');
      const request = makeRequest({ id: 'e1', role: 'editor' });
      await handler(request, reply as unknown as Parameters<typeof handler>[1], () => {});
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('does not send a response when viewer has content:read', async () => {
      const reply = makeReply();
      const sendSpy = vi.spyOn(reply, 'send');
      const handler = requirePermission('content:read');
      const request = makeRequest({ id: 'v1', role: 'viewer' });
      await handler(request, reply as unknown as Parameters<typeof handler>[1], () => {});
      expect(sendSpy).not.toHaveBeenCalled();
    });
  });

  // ── requireRole — matching roles ─────────────

  describe('requireRole — role allowed', () => {
    it('allows admin when requireRole("admin") is used', async () => {
      const reply = makeReply();
      const sendSpy = vi.spyOn(reply, 'send');
      const handler = requireRole('admin');
      const request = makeRequest({ id: 'a1', role: 'admin' });
      await handler(request, reply as unknown as Parameters<typeof handler>[1], () => {});
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('allows editor when requireRole("admin", "editor") is used', async () => {
      const reply = makeReply();
      const sendSpy = vi.spyOn(reply, 'send');
      const handler = requireRole('admin', 'editor');
      const request = makeRequest({ id: 'e1', role: 'editor' });
      await handler(request, reply as unknown as Parameters<typeof handler>[1], () => {});
      expect(sendSpy).not.toHaveBeenCalled();
    });
  });

  // ── requireRole — role not allowed ───────────

  describe('requireRole — role rejected', () => {
    it('rejects viewer when only admin is allowed', async () => {
      const handler = requireRole('admin');
      const reply = await invoke(handler, { id: 'v1', role: 'viewer' });
      expect(reply._code).toBe(403);
    });

    it('rejects editor when only viewer is allowed', async () => {
      const handler = requireRole('viewer');
      const reply = await invoke(handler, { id: 'e1', role: 'editor' });
      expect(reply._code).toBe(403);
    });

    it('sends FORBIDDEN code in the body when role is rejected', async () => {
      const handler = requireRole('admin');
      const reply = await invoke(handler, { id: 'v1', role: 'viewer' });
      const body = reply._body as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
    });
  });

  // ── requireRole — no user ────────────────────

  describe('requireRole — unauthenticated request', () => {
    it('responds with 401 when no user is on the request', async () => {
      const handler = requireRole('admin');
      const reply = await invoke(handler, undefined);
      expect(reply._code).toBe(401);
    });
  });
});

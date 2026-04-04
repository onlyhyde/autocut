import { describe, it, expect } from 'vitest';
import {
  encrypt,
  decrypt,
  sha256,
  secureRandomString,
  secureRandomHex,
  hexKeyToBuffer,
} from '../../../src/shared/crypto';

// ─────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────

const VALID_KEY_A = 'a'.repeat(64); // 64-char hex → valid 32-byte key
const VALID_KEY_B = 'b'.repeat(64); // a different valid key

describe('crypto', () => {
  // ── hexKeyToBuffer ───────────────────────────

  describe('hexKeyToBuffer', () => {
    it('converts a valid 64-char hex string to a 32-byte Buffer', () => {
      const buf = hexKeyToBuffer(VALID_KEY_A);
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBe(32);
    });

    it('throws when the key is shorter than 64 hex chars', () => {
      expect(() => hexKeyToBuffer('abcd')).toThrow();
    });

    it('throws when the key contains non-hex characters', () => {
      const badKey = 'z'.repeat(64);
      expect(() => hexKeyToBuffer(badKey)).toThrow();
    });
  });

  // ── encrypt / decrypt round-trip ─────────────

  describe('encrypt / decrypt round-trip', () => {
    it('decrypts an encrypted string back to the original plaintext', () => {
      const plaintext = 'hello, AutoCut!';
      const ciphertext = encrypt(plaintext, VALID_KEY_A);
      const result = decrypt(ciphertext, VALID_KEY_A);
      expect(result).toBe(plaintext);
    });

    it('round-trips an empty string', () => {
      const ciphertext = encrypt('', VALID_KEY_A);
      expect(decrypt(ciphertext, VALID_KEY_A)).toBe('');
    });

    it('round-trips a long unicode string', () => {
      const plaintext = '🔐'.repeat(500) + ' secret OAuth token';
      const ciphertext = encrypt(plaintext, VALID_KEY_A);
      expect(decrypt(ciphertext, VALID_KEY_A)).toBe(plaintext);
    });

    it('produces a different ciphertext on each call (random IV)', () => {
      const plaintext = 'same input';
      const ct1 = encrypt(plaintext, VALID_KEY_A);
      const ct2 = encrypt(plaintext, VALID_KEY_A);
      expect(ct1).not.toBe(ct2);
    });

    it('produces a different ciphertext when the key differs', () => {
      const plaintext = 'same input';
      const ct1 = encrypt(plaintext, VALID_KEY_A);
      const ct2 = encrypt(plaintext, VALID_KEY_B);
      // Both are valid ciphertexts but their hex content differs
      expect(ct1).not.toBe(ct2);
    });

    it('ciphertext has the iv:authTag:data format (3 colon-separated parts)', () => {
      const ciphertext = encrypt('test', VALID_KEY_A);
      const parts = ciphertext.split(':');
      expect(parts).toHaveLength(3);
      // IV = 12 bytes = 24 hex chars
      expect(parts[0]).toHaveLength(24);
      // Auth tag = 16 bytes = 32 hex chars
      expect(parts[1]).toHaveLength(32);
    });
  });

  // ── decrypt — error cases ────────────────────

  describe('decrypt — error cases', () => {
    it('throws when decrypting with the wrong key', () => {
      const ciphertext = encrypt('secret', VALID_KEY_A);
      expect(() => decrypt(ciphertext, VALID_KEY_B)).toThrow();
    });

    it('throws when the ciphertext data segment is tampered', () => {
      const ciphertext = encrypt('secret', VALID_KEY_A);
      const parts = ciphertext.split(':');
      // Flip a single hex char in the data segment
      const tampered = parts[2]!.replace(/[0-9a-f]/, (c) =>
        c === 'f' ? '0' : String.fromCharCode(c.charCodeAt(0) + 1),
      );
      expect(() => decrypt([parts[0], parts[1], tampered].join(':'), VALID_KEY_A)).toThrow();
    });

    it('throws when the auth tag is tampered', () => {
      const ciphertext = encrypt('secret', VALID_KEY_A);
      const parts = ciphertext.split(':');
      // Replace auth tag with zeros
      const zeroTag = '0'.repeat(32);
      expect(() => decrypt([parts[0], zeroTag, parts[2]].join(':'), VALID_KEY_A)).toThrow();
    });

    it('throws when the ciphertext format is missing a segment', () => {
      expect(() => decrypt('onlytwoparts:here', VALID_KEY_A)).toThrow();
    });

    it('throws when the ciphertext is an empty string', () => {
      expect(() => decrypt('', VALID_KEY_A)).toThrow();
    });
  });

  // ── sha256 ───────────────────────────────────

  describe('sha256', () => {
    it('returns a 64-character lowercase hex string', () => {
      const hash = sha256('hello');
      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is deterministic — same input always yields same hash', () => {
      expect(sha256('AutoCut')).toBe(sha256('AutoCut'));
    });

    it('produces different hashes for different inputs', () => {
      expect(sha256('foo')).not.toBe(sha256('bar'));
    });

    it('accepts a Buffer as input', () => {
      const hash = sha256(Buffer.from('hello'));
      expect(hash).toHaveLength(64);
    });

    it('matches the known SHA-256 of "hello"', () => {
      // Known value: echo -n "hello" | sha256sum
      expect(sha256('hello')).toBe(
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      );
    });
  });

  // ── secureRandomString ───────────────────────

  describe('secureRandomString', () => {
    it('returns a non-empty string by default (32 bytes)', () => {
      const str = secureRandomString();
      expect(str.length).toBeGreaterThan(0);
    });

    it('encoded length matches base64url formula for 32-byte default', () => {
      // base64url of 32 bytes → 43 chars (no padding)
      const str = secureRandomString(32);
      expect(str.length).toBe(43);
    });

    it('encoded length is correct for custom byte lengths', () => {
      // Math.ceil(byteLength * 4 / 3) without padding
      for (const n of [8, 16, 24, 64]) {
        const str = secureRandomString(n);
        // base64url length with no padding
        const expected = Math.ceil((n * 4) / 3);
        expect(str.length).toBe(expected);
      }
    });

    it('produces different values on consecutive calls', () => {
      expect(secureRandomString()).not.toBe(secureRandomString());
    });

    it('only contains URL-safe base64 characters (no +, /, =)', () => {
      const str = secureRandomString(64);
      expect(str).toMatch(/^[A-Za-z0-9\-_]+$/);
    });
  });

  // ── secureRandomHex ──────────────────────────

  describe('secureRandomHex', () => {
    it('returns a 64-char hex string by default (32 bytes)', () => {
      const hex = secureRandomHex();
      expect(hex).toHaveLength(64);
    });

    it('returns the correct length for custom byte lengths', () => {
      for (const n of [8, 16, 32]) {
        expect(secureRandomHex(n)).toHaveLength(n * 2);
      }
    });

    it('only contains lowercase hex characters', () => {
      expect(secureRandomHex()).toMatch(/^[0-9a-f]+$/);
    });

    it('produces different values on consecutive calls', () => {
      expect(secureRandomHex()).not.toBe(secureRandomHex());
    });
  });
});

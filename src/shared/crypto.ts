/**
 * Cryptographic utilities.
 *
 * All functions use Node.js built-in `crypto` only — no external dependencies.
 *
 * Encryption scheme: AES-256-GCM
 *   Stored format:  <iv_hex>:<authTag_hex>:<ciphertext_hex>
 *   IV length    : 12 bytes (96 bits) — NIST recommended for GCM
 *   Auth tag     : 16 bytes (128 bits)
 *   Key          : 32-byte Buffer derived from a 64-char hex string
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm' as const;
const IV_LENGTH = 12; // bytes
const AUTH_TAG_LENGTH = 16; // bytes
const SEPARATOR = ':';

// ─────────────────────────────────────────────
// Key preparation
// ─────────────────────────────────────────────

/**
 * Converts a 64-character hex string (from env) into the 32-byte Buffer
 * that Node's crypto API expects as an AES-256 key.
 *
 * Throws a clear error if the hex string is malformed so that
 * misconfiguration surfaces at startup rather than at encryption time.
 */
export function hexKeyToBuffer(hexKey: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error(
      'TOKEN_ENCRYPTION_KEY must be a 64-character hexadecimal string (32 bytes).',
    );
  }
  return Buffer.from(hexKey, 'hex');
}

// ─────────────────────────────────────────────
// Encrypt
// ─────────────────────────────────────────────

/**
 * Encrypts a plaintext string using AES-256-GCM.
 *
 * @param plaintext  - The string to encrypt (e.g. an OAuth access token).
 * @param keyHex     - 64-char hex key from TOKEN_ENCRYPTION_KEY env var.
 * @returns          Colon-separated string: `<iv>:<authTag>:<ciphertext>` (all hex).
 */
export function encrypt(plaintext: string, keyHex: string): string {
  const key = hexKeyToBuffer(keyHex);
  const iv = randomBytes(IV_LENGTH);

  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [
    iv.toString('hex'),
    authTag.toString('hex'),
    encrypted.toString('hex'),
  ].join(SEPARATOR);
}

// ─────────────────────────────────────────────
// Decrypt
// ─────────────────────────────────────────────

/**
 * Decrypts a ciphertext produced by `encrypt`.
 *
 * @param ciphertext - Colon-separated `<iv>:<authTag>:<data>` (all hex).
 * @param keyHex     - 64-char hex key from TOKEN_ENCRYPTION_KEY env var.
 * @returns          Original plaintext string.
 * @throws           If the format is invalid or the auth tag verification fails.
 */
export function decrypt(ciphertext: string, keyHex: string): string {
  const parts = ciphertext.split(SEPARATOR);
  if (parts.length !== 3) {
    throw new Error(
      'Invalid ciphertext format. Expected <iv>:<authTag>:<data> (hex-encoded, colon-separated).',
    );
  }

  const [ivHex, authTagHex, dataHex] = parts as [string, string, string];

  const key = hexKeyToBuffer(keyHex);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);

  return decrypted.toString('utf8');
}

// ─────────────────────────────────────────────
// SHA-256 hash (content integrity)
// ─────────────────────────────────────────────

/**
 * Returns the lowercase hex-encoded SHA-256 digest of the input.
 * Suitable for content-integrity checksums (not for password hashing).
 */
export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

// ─────────────────────────────────────────────
// Secure random string
// ─────────────────────────────────────────────

/**
 * Generates a cryptographically-secure random string of the requested byte
 * length, returned as a URL-safe base64 string.
 *
 * The encoded string length is approximately `Math.ceil(byteLength * 4 / 3)`.
 *
 * @param byteLength - Number of random bytes to generate (default: 32 → 43 chars).
 */
export function secureRandomString(byteLength = 32): string {
  return randomBytes(byteLength)
    .toString('base64url'); // URL-safe, no padding needed
}

/**
 * Generates a cryptographically-secure random hex string.
 *
 * @param byteLength - Number of random bytes (default: 32 → 64 hex chars).
 */
export function secureRandomHex(byteLength = 32): string {
  return randomBytes(byteLength).toString('hex');
}

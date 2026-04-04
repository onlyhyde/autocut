export type SupportedPlatform = 'youtube' | 'tiktok' | 'instagram';

// ─────────────────────────────────────────────
// OAuth / credential shapes
// ─────────────────────────────────────────────

export interface OAuthCredentials {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scope: string[];
}

export interface YouTubeConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Maximum video duration in seconds (YouTube Shorts ≤ 60 s) */
  maxDurationSeconds: number;
  /** Maximum file size in bytes */
  maxFileSizeBytes: number;
  /** Supported MIME types */
  supportedMimeTypes: string[];
  defaultCategory: string;
}

export interface TikTokConfig {
  clientKey: string;
  clientSecret: string;
  redirectUri: string;
  maxDurationSeconds: number;
  maxFileSizeBytes: number;
  supportedMimeTypes: string[];
}

export interface InstagramConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  maxDurationSeconds: number;
  maxFileSizeBytes: number;
  supportedMimeTypes: string[];
}

export interface PlatformsConfig {
  youtube: YouTubeConfig;
  tiktok: TikTokConfig;
  instagram: InstagramConfig;
}

// ─────────────────────────────────────────────
// Upload / publish shapes
// ─────────────────────────────────────────────

export interface PlatformUploadRequest {
  platform: SupportedPlatform;
  videoPath: string;
  title: string;
  description: string;
  tags: string[];
  /** ISO-8601 scheduled publish time; undefined = publish immediately */
  scheduledAt?: string;
  thumbnailPath?: string;
  locale: string;
}

export interface PlatformUploadResult {
  platform: SupportedPlatform;
  platformVideoId: string;
  platformUrl: string;
  publishedAt: Date;
}

// ─────────────────────────────────────────────
// Token storage shape (stored encrypted in DB)
// ─────────────────────────────────────────────

export interface StoredPlatformToken {
  userId: string;
  platform: SupportedPlatform;
  /** AES-256-GCM ciphertext (hex: iv:tag:data) */
  encryptedAccessToken: string;
  /** AES-256-GCM ciphertext (hex: iv:tag:data) */
  encryptedRefreshToken: string;
  expiresAt: Date;
  scope: string[];
  createdAt: Date;
  updatedAt: Date;
}

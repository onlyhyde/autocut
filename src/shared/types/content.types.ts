import type { SupportedPlatform } from './platform.types.js';

// ─────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────

export enum ContentStatus {
  Draft = 'draft',
  Pending = 'pending',
  Processing = 'processing',
  Ready = 'ready',
  Scheduled = 'scheduled',
  Publishing = 'publishing',
  Published = 'published',
  Failed = 'failed',
  Archived = 'archived',
}

// ─────────────────────────────────────────────
// Script / segment shapes
// ─────────────────────────────────────────────

export interface ScriptSegment {
  /** Sequential index within the script */
  index: number;
  /** Narration text for TTS */
  narration: string;
  /** On-screen caption / subtitle text */
  caption: string;
  /** Duration hint in seconds; may be adjusted after TTS synthesis */
  durationSeconds: number;
  /** Visual direction for the video generation model */
  visualPrompt: string;
  /** Optional B-roll keyword hints */
  brollKeywords?: string[];
}

export interface VideoScript {
  id: string;
  title: string;
  description: string;
  segments: ScriptSegment[];
  /** Total estimated duration in seconds */
  estimatedDurationSeconds: number;
  locale: string;
  createdAt: Date;
  updatedAt: Date;
}

// ─────────────────────────────────────────────
// Style presets
// ─────────────────────────────────────────────

export type VideoAspectRatio = '9:16' | '16:9' | '1:1';
export type VideoResolution = '720p' | '1080p' | '4K';

export interface VideoStylePreset {
  id: string;
  name: string;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  /** ffmpeg filter chain string */
  colorGrading: string;
  /** Target frames-per-second */
  fps: number;
  fontFamily: string;
  primaryColor: string;
  secondaryColor: string;
  /** Additional style directives forwarded to the generation model */
  styleDirectives: string[];
}

// ─────────────────────────────────────────────
// Product / reference
// ─────────────────────────────────────────────

export interface ProductReference {
  id: string;
  name: string;
  /** Short marketing tagline */
  tagline: string;
  /** Bullet-point feature list */
  features: string[];
  /** Public image URL or GCS path */
  imageUrl?: string;
  affiliateUrl?: string;
  price?: number;
  currency?: string;
}

// ─────────────────────────────────────────────
// i18n localisation
// ─────────────────────────────────────────────

export interface LocalizedContent {
  locale: string;
  title: string;
  description: string;
  tags: string[];
  scriptSegments: ScriptSegment[];
}

// ─────────────────────────────────────────────
// Content job / asset
// ─────────────────────────────────────────────

export interface ContentAsset {
  id: string;
  type: 'video' | 'audio' | 'thumbnail' | 'subtitle';
  /** GCS URI */
  storageUri: string;
  /** Signed download URL (short-lived) */
  downloadUrl?: string;
  mimeType: string;
  sizeBytes: number;
  locale?: string;
  createdAt: Date;
}

export interface ContentJob {
  id: string;
  userId: string;
  status: ContentStatus;
  product: ProductReference;
  script: VideoScript;
  stylePreset: VideoStylePreset;
  targetPlatforms: SupportedPlatform[];
  localizedVersions: LocalizedContent[];
  assets: ContentAsset[];
  /** ISO-8601 timestamp; undefined = publish immediately */
  scheduledAt?: string;
  error?: string;
  createdAt: Date;
  updatedAt: Date;
}

// ─────────────────────────────────────────────
// Trend / topic
// ─────────────────────────────────────────────

export interface TrendingTopic {
  keyword: string;
  searchVolume: number;
  platform: SupportedPlatform;
  locale: string;
  capturedAt: Date;
}

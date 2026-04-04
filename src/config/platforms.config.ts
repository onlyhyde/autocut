import { appConfig } from './app.config.js';
import type { PlatformsConfig } from '../shared/types/platform.types.js';

// ─────────────────────────────────────────────
// Per-platform upload limits (bytes / seconds)
// ─────────────────────────────────────────────

const MB = 1024 * 1024;
const GB = 1024 * MB;

// ─────────────────────────────────────────────
// Assembled config
// ─────────────────────────────────────────────

export const platformsConfig: PlatformsConfig = {
  youtube: {
    clientId: appConfig.platforms.youtube.clientId,
    clientSecret: appConfig.platforms.youtube.clientSecret,
    redirectUri: appConfig.platforms.youtube.redirectUri,
    /** YouTube Shorts: max 60 s; regular uploads can be up to 15 min (900 s) by default */
    maxDurationSeconds: 60,
    /** YouTube default max file size: 256 GB, but we cap at 2 GB for Shorts */
    maxFileSizeBytes: 2 * GB,
    supportedMimeTypes: [
      'video/mp4',
      'video/quicktime',
      'video/x-msvideo',
      'video/x-ms-wmv',
      'video/mpeg',
      'video/webm',
    ],
    /** Category ID 22 = People & Blogs; sensible default for product shorts */
    defaultCategory: '22',
  },

  tiktok: {
    clientKey: appConfig.platforms.tiktok.clientKey,
    clientSecret: appConfig.platforms.tiktok.clientSecret,
    redirectUri: appConfig.platforms.tiktok.redirectUri,
    /** TikTok: up to 10 min for standard accounts; 60 s is the practical target */
    maxDurationSeconds: 60,
    /** TikTok max file size: 4 GB; cap at 500 MB to stay well within limits */
    maxFileSizeBytes: 500 * MB,
    supportedMimeTypes: ['video/mp4', 'video/webm'],
  },

  instagram: {
    appId: appConfig.platforms.instagram.appId,
    appSecret: appConfig.platforms.instagram.appSecret,
    redirectUri: appConfig.platforms.instagram.redirectUri,
    /** Instagram Reels: max 90 s */
    maxDurationSeconds: 90,
    /** Instagram max file size: 4 GB; cap at 1 GB */
    maxFileSizeBytes: 1 * GB,
    supportedMimeTypes: ['video/mp4', 'video/quicktime'],
  },
};

// ─────────────────────────────────────────────
// OAuth scope requirements per platform
// ─────────────────────────────────────────────

export const PLATFORM_OAUTH_SCOPES = {
  youtube: [
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtube',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  tiktok: [
    'user.info.basic',
    'video.upload',
    'video.publish',
  ],
  instagram: [
    'instagram_basic',
    'instagram_content_publish',
    'pages_show_list',
    'pages_read_engagement',
  ],
} as const;

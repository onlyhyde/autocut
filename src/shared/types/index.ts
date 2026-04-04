// Platform types
export type {
  SupportedPlatform,
  OAuthCredentials,
  YouTubeConfig,
  TikTokConfig,
  InstagramConfig,
  PlatformsConfig,
  PlatformUploadRequest,
  PlatformUploadResult,
  StoredPlatformToken,
} from './platform.types.js';

// Content types
export {
  ContentStatus,
} from './content.types.js';

export type {
  ScriptSegment,
  VideoScript,
  VideoAspectRatio,
  VideoResolution,
  VideoStylePreset,
  ProductReference,
  LocalizedContent,
  ContentAsset,
  ContentJob,
  TrendingTopic,
} from './content.types.js';

// ─────────────────────────────────────────────
// App-wide config interface (mirrors Zod schema)
// ─────────────────────────────────────────────

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  logLevel: string;
  appMode: 'auto' | 'semi-auto' | 'manual';

  database: {
    url: string;
  };

  redis: {
    url: string;
  };

  gcp: {
    projectId: string;
    region: string;
    applicationCredentials: string;
    vertexAiEndpoint: string;
    gcsBucketName: string;
    gcsSignedUrlExpiryMinutes: number;
    ttsDefaultVoice: string;
    translationProvider: string;
  };

  ai: {
    geminiApiKey: string;
    geminiModel: string;
  };

  security: {
    jwtPrivateKeyPath: string;
    jwtPublicKeyPath: string;
    jwtAccessTokenTtl: string;
    jwtRefreshTokenTtl: string;
    tokenEncryptionKey: string;
  };

  platforms: {
    youtube: {
      clientId: string;
      clientSecret: string;
      redirectUri: string;
    };
    tiktok: {
      clientKey: string;
      clientSecret: string;
      redirectUri: string;
    };
    instagram: {
      appId: string;
      appSecret: string;
      redirectUri: string;
    };
  };

  i18n: {
    sourceLocale: string;
    targetLocales: string[];
  };

  monitoring: {
    prometheusEnabled: boolean;
    prometheusPort: number;
  };
}

// ─────────────────────────────────────────────
// BullMQ job payload types
// ─────────────────────────────────────────────

export interface GenerateScriptJobData {
  contentJobId: string;
  userId: string;
  product: import('./content.types.js').ProductReference;
  targetLocales: string[];
  stylePresetId: string;
}

export interface GenerateVideoJobData {
  contentJobId: string;
  userId: string;
  scriptId: string;
  stylePresetId: string;
  locale: string;
}

export interface TranslateContentJobData {
  contentJobId: string;
  sourceLocale: string;
  targetLocales: string[];
  scriptId: string;
}

export interface PublishVideoJobData {
  contentJobId: string;
  userId: string;
  platform: import('./platform.types.js').SupportedPlatform;
  locale: string;
  scheduledAt?: string;
}

export type QueueJobData =
  | GenerateScriptJobData
  | GenerateVideoJobData
  | TranslateContentJobData
  | PublishVideoJobData;

import { z } from 'zod';

// ─────────────────────────────────────────────
// Helper: parse a comma-separated string into an array
// ─────────────────────────────────────────────

const commaSeparatedList = z
  .string()
  .transform((val) => val.split(',').map((s) => s.trim()).filter(Boolean));

// ─────────────────────────────────────────────
// Zod schema
// ─────────────────────────────────────────────

const AppConfigSchema = z.object({
  // ── App ──────────────────────────────────────
  nodeEnv: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  logLevel: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),
  appMode: z.enum(['auto', 'semi-auto', 'manual']).default('semi-auto'),

  // ── Database ──────────────────────────────────
  database: z.object({
    url: z.string().url('DATABASE_URL must be a valid PostgreSQL connection URL'),
  }),

  // ── Redis ─────────────────────────────────────
  redis: z.object({
    url: z.string().url('REDIS_URL must be a valid Redis connection URL'),
  }),

  // ── GCP ───────────────────────────────────────
  gcp: z.object({
    projectId: z.string().min(1),
    region: z.string().default('us-central1'),
    applicationCredentials: z.string().min(1),
    vertexAiEndpoint: z.string().default('us-central1-aiplatform.googleapis.com'),
    gcsBucketName: z.string().min(1),
    gcsSignedUrlExpiryMinutes: z.coerce.number().int().positive().default(60),
    ttsDefaultVoice: z.string().default('ko-KR-Wavenet-A'),
    translationProvider: z.enum(['google']).default('google'),
  }),

  // ── AI ────────────────────────────────────────
  ai: z.object({
    geminiApiKey: z.string().min(1, 'GEMINI_API_KEY is required'),
    geminiModel: z.string().default('gemini-2.5-pro'),
  }),

  // ── Security ──────────────────────────────────
  security: z.object({
    jwtPrivateKeyPath: z.string().default('./keys/jwt-private.pem'),
    jwtPublicKeyPath: z.string().default('./keys/jwt-public.pem'),
    jwtAccessTokenTtl: z.string().default('15m'),
    jwtRefreshTokenTtl: z.string().default('7d'),
    tokenEncryptionKey: z
      .string()
      .regex(
        /^[0-9a-fA-F]{64}$/,
        'TOKEN_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)',
      ),
  }),

  // ── Platforms OAuth ───────────────────────────
  platforms: z.object({
    youtube: z.object({
      clientId: z.string().default(''),
      clientSecret: z.string().default(''),
      redirectUri: z
        .string()
        .url()
        .default('http://localhost:3000/api/auth/youtube/callback'),
    }),
    tiktok: z.object({
      clientKey: z.string().default(''),
      clientSecret: z.string().default(''),
      redirectUri: z
        .string()
        .url()
        .default('http://localhost:3000/api/auth/tiktok/callback'),
    }),
    instagram: z.object({
      appId: z.string().default(''),
      appSecret: z.string().default(''),
      redirectUri: z
        .string()
        .url()
        .default('http://localhost:3000/api/auth/instagram/callback'),
    }),
  }),

  // ── i18n ──────────────────────────────────────
  i18n: z.object({
    sourceLocale: z.string().default('ko'),
    targetLocales: commaSeparatedList.default('en,ja,zh'),
  }),

  // ── Monitoring ────────────────────────────────
  monitoring: z.object({
    prometheusEnabled: z
      .string()
      .optional()
      .default('false')
      .transform((val) => val === 'true'),
    prometheusPort: z.coerce.number().int().min(1).max(65535).default(9090),
  }),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

// ─────────────────────────────────────────────
// Load and validate from process.env
// ─────────────────────────────────────────────

function loadAppConfig(): AppConfig {
  const raw = {
    nodeEnv: process.env['NODE_ENV'],
    port: process.env['PORT'],
    logLevel: process.env['LOG_LEVEL'],
    appMode: process.env['APP_MODE'],

    database: {
      url: process.env['DATABASE_URL'],
    },

    redis: {
      url: process.env['REDIS_URL'],
    },

    gcp: {
      projectId: process.env['GCP_PROJECT_ID'],
      region: process.env['GCP_REGION'],
      applicationCredentials: process.env['GOOGLE_APPLICATION_CREDENTIALS'],
      vertexAiEndpoint: process.env['VERTEX_AI_ENDPOINT'],
      gcsBucketName: process.env['GCS_BUCKET_NAME'],
      gcsSignedUrlExpiryMinutes: process.env['GCS_SIGNED_URL_EXPIRY_MINUTES'],
      ttsDefaultVoice: process.env['TTS_DEFAULT_VOICE'],
      translationProvider: process.env['TRANSLATION_PROVIDER'],
    },

    ai: {
      geminiApiKey: process.env['GEMINI_API_KEY'],
      geminiModel: process.env['GEMINI_MODEL'],
    },

    security: {
      jwtPrivateKeyPath: process.env['JWT_PRIVATE_KEY_PATH'],
      jwtPublicKeyPath: process.env['JWT_PUBLIC_KEY_PATH'],
      jwtAccessTokenTtl: process.env['JWT_ACCESS_TOKEN_TTL'],
      jwtRefreshTokenTtl: process.env['JWT_REFRESH_TOKEN_TTL'],
      tokenEncryptionKey: process.env['TOKEN_ENCRYPTION_KEY'],
    },

    platforms: {
      youtube: {
        clientId: process.env['YOUTUBE_CLIENT_ID'],
        clientSecret: process.env['YOUTUBE_CLIENT_SECRET'],
        redirectUri: process.env['YOUTUBE_REDIRECT_URI'],
      },
      tiktok: {
        clientKey: process.env['TIKTOK_CLIENT_KEY'],
        clientSecret: process.env['TIKTOK_CLIENT_SECRET'],
        redirectUri: process.env['TIKTOK_REDIRECT_URI'],
      },
      instagram: {
        appId: process.env['INSTAGRAM_APP_ID'],
        appSecret: process.env['INSTAGRAM_APP_SECRET'],
        redirectUri: process.env['INSTAGRAM_REDIRECT_URI'],
      },
    },

    i18n: {
      sourceLocale: process.env['I18N_SOURCE_LOCALE'],
      targetLocales: process.env['I18N_TARGET_LOCALES'],
    },

    monitoring: {
      prometheusEnabled: process.env['PROMETHEUS_ENABLED'],
      prometheusPort: process.env['PROMETHEUS_PORT'],
    },
  };

  const result = AppConfigSchema.safeParse(raw);

  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  [${i.path.join('.')}] ${i.message}`)
      .join('\n');
    throw new Error(`Configuration validation failed:\n${issues}`);
  }

  return result.data;
}

// Singleton — validated once at module load time.
export const appConfig: AppConfig = loadAppConfig();

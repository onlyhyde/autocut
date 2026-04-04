import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  integer,
  timestamp,
  jsonb,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

// ─────────────────────────────────────────────────────────────────────────────
// Shared timestamp helpers
// ─────────────────────────────────────────────────────────────────────────────

const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).defaultNow().notNull();

const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true });

// ─────────────────────────────────────────────────────────────────────────────
// users
// ─────────────────────────────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).unique().notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  role: varchar('role', { length: 20 }).notNull(), // 'admin' | 'editor' | 'viewer'
  mfaSecret: varchar('mfa_secret', { length: 255 }),
  mfaEnabled: boolean('mfa_enabled').default(false).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ─────────────────────────────────────────────────────────────────────────────
// products
// ─────────────────────────────────────────────────────────────────────────────

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  brandName: varchar('brand_name', { length: 255 }).notNull(),
  productName: varchar('product_name', { length: 255 }).notNull(),
  category: varchar('category', { length: 100 }),
  description: text('description'),
  images: jsonb('images').$type<string[]>(),
  targetMarkets: jsonb('target_markets').$type<string[]>(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ─────────────────────────────────────────────────────────────────────────────
// contents
// ─────────────────────────────────────────────────────────────────────────────

export type ContentStatus =
  | 'pending'
  | 'trend_fetching'
  | 'scripting'
  | 'video_rendering'
  | 'quality_check'
  | 'localizing'
  | 'ready'
  | 'publishing'
  | 'published'
  | 'failed';

export type ContentMode = 'auto' | 'semi-auto' | 'manual';

export interface TrendData {
  keywords: string[];
  source: string;
  score: number;
  fetchedAt: string;
}

export interface VideoScript {
  hook: string;
  body: string[];
  cta: string;
  durationSeconds: number;
  visualNotes?: string[];
}

export const contents = pgTable('contents', {
  id: uuid('id').primaryKey().defaultRandom(),
  productId: uuid('product_id')
    .notNull()
    .references(() => products.id),
  trendData: jsonb('trend_data').$type<TrendData>(),
  script: jsonb('script').$type<VideoScript>(),
  status: varchar('status', { length: 50 }).notNull().$type<ContentStatus>(),
  style: varchar('style', { length: 100 }),
  mode: varchar('mode', { length: 20 }).$type<ContentMode>(),
  qualityScore: integer('quality_score'),
  errorMessage: text('error_message'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ─────────────────────────────────────────────────────────────────────────────
// localized_contents
// ─────────────────────────────────────────────────────────────────────────────

export type TranslatedBy = 'google' | 'deepl' | 'manual';
export type ReviewStatus = 'auto' | 'reviewed';

export const localizedContents = pgTable(
  'localized_contents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contentId: uuid('content_id')
      .notNull()
      .references(() => contents.id),
    locale: varchar('locale', { length: 10 }).notNull(),
    title: varchar('title', { length: 500 }),
    description: text('description'),
    hashtags: jsonb('hashtags').$type<string[]>(),
    narrationAudioUrl: text('narration_audio_url'),
    subtitleFileUrl: text('subtitle_file_url'),
    videoUrl: text('video_url'),
    translatedBy: varchar('translated_by', { length: 20 }).$type<TranslatedBy>(),
    ttsVoice: varchar('tts_voice', { length: 100 }),
    reviewStatus: varchar('review_status', { length: 20 }).$type<ReviewStatus>(),
    createdAt: createdAt(),
  },
  (t) => [unique('uq_localized_contents_content_locale').on(t.contentId, t.locale)],
);

// ─────────────────────────────────────────────────────────────────────────────
// upload_records
// ─────────────────────────────────────────────────────────────────────────────

export type UploadPlatform = 'youtube' | 'tiktok' | 'instagram';
export type UploadStatus = 'pending' | 'uploading' | 'success' | 'failed';

export interface UploadAnalytics {
  views: number;
  likes: number;
  comments: number;
  updatedAt: string;
}

export const uploadRecords = pgTable('upload_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  contentId: uuid('content_id')
    .notNull()
    .references(() => contents.id),
  localizedContentId: uuid('localized_content_id')
    .notNull()
    .references(() => localizedContents.id),
  platform: varchar('platform', { length: 20 }).notNull().$type<UploadPlatform>(),
  platformVideoId: varchar('platform_video_id', { length: 255 }),
  status: varchar('status', { length: 30 }).notNull().$type<UploadStatus>(),
  publishedUrl: text('published_url'),
  errorMessage: text('error_message'),
  retryCount: integer('retry_count').default(0).notNull(),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
  analytics: jsonb('analytics').$type<UploadAnalytics>(),
  createdAt: createdAt(),
});

// ─────────────────────────────────────────────────────────────────────────────
// audit_logs
// ─────────────────────────────────────────────────────────────────────────────

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id'),
    action: varchar('action', { length: 100 }).notNull(),
    targetType: varchar('target_type', { length: 50 }),
    targetId: uuid('target_id'),
    details: jsonb('details'),
    ipAddress: varchar('ip_address', { length: 45 }),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
  },
  (t) => [
    index('idx_audit_logs_target').on(t.targetType, t.targetId),
    index('idx_audit_logs_user_id').on(t.userId),
    index('idx_audit_logs_created_at').on(t.createdAt),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// platform_tokens
// ─────────────────────────────────────────────────────────────────────────────

export const platformTokens = pgTable(
  'platform_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    platform: varchar('platform', { length: 20 }).notNull(),
    accountName: varchar('account_name', { length: 255 }),
    accessTokenEnc: text('access_token_enc').notNull(),
    refreshTokenEnc: text('refresh_token_enc'),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
    scopes: jsonb('scopes').$type<string[]>(),
    metadata: jsonb('metadata'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('uq_platform_tokens_platform_account').on(t.platform, t.accountName),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Relations
// ─────────────────────────────────────────────────────────────────────────────

export const productsRelations = relations(products, ({ many }) => ({
  contents: many(contents),
}));

export const contentsRelations = relations(contents, ({ one, many }) => ({
  product: one(products, {
    fields: [contents.productId],
    references: [products.id],
  }),
  localizedContents: many(localizedContents),
  uploadRecords: many(uploadRecords),
}));

export const localizedContentsRelations = relations(
  localizedContents,
  ({ one, many }) => ({
    content: one(contents, {
      fields: [localizedContents.contentId],
      references: [contents.id],
    }),
    uploadRecords: many(uploadRecords),
  }),
);

export const uploadRecordsRelations = relations(uploadRecords, ({ one }) => ({
  content: one(contents, {
    fields: [uploadRecords.contentId],
    references: [contents.id],
  }),
  localizedContent: one(localizedContents, {
    fields: [uploadRecords.localizedContentId],
    references: [localizedContents.id],
  }),
}));

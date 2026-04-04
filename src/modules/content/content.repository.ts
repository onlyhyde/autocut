import { eq, inArray, desc, count, and, type SQL } from 'drizzle-orm';
import { db } from '../../../drizzle/index.js';
import {
  contents,
  localizedContents,
  uploadRecords,
  type ContentStatus,
  type VideoScript,
  type TrendData,
  type ContentMode,
  type TranslatedBy,
  type UploadPlatform,
} from '../../../drizzle/schema.js';

// ─────────────────────────────────────────────────────────────────────────────
// Input / Output types
// ─────────────────────────────────────────────────────────────────────────────

export type ContentRow = typeof contents.$inferSelect;
export type NewContent = typeof contents.$inferInsert;

export interface CreateContentInput {
  productId: string;
  mode: ContentMode;
  style?: string;
  trendData?: TrendData;
  script?: VideoScript;
}

export interface ListContentsOptions {
  page: number;
  pageSize: number;
  productId?: string;
  status?: ContentStatus | ContentStatus[];
}

export interface PaginatedContents {
  items: ContentRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Repository
// ─────────────────────────────────────────────────────────────────────────────

export const contentRepository = {
  /**
   * Fetch a single content record by its UUID.
   * Returns undefined when not found.
   */
  async findById(id: string): Promise<ContentRow | undefined> {
    const rows = await db
      .select()
      .from(contents)
      .where(eq(contents.id, id))
      .limit(1);

    return rows[0];
  },

  /**
   * Fetch all content records matching one or more statuses.
   * Ordered by createdAt descending.
   */
  async findByStatus(
    status: ContentStatus | ContentStatus[],
  ): Promise<ContentRow[]> {
    const statuses = Array.isArray(status) ? status : [status];

    return db
      .select()
      .from(contents)
      .where(inArray(contents.status, statuses))
      .orderBy(desc(contents.createdAt));
  },

  /**
   * Insert a new content record. Initial status is always 'pending'.
   * Returns the inserted row.
   */
  async create(input: CreateContentInput): Promise<ContentRow> {
    const rows = await db
      .insert(contents)
      .values({
        productId: input.productId,
        mode: input.mode,
        style: input.style,
        trendData: input.trendData,
        script: input.script,
        status: 'pending',
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Content insert returned no rows');
    }

    return row;
  },

  /**
   * Update the status (and optional auxiliary fields) of a content record.
   * Silently returns undefined when the record does not exist.
   */
  async updateStatus(
    id: string,
    status: ContentStatus,
    extras?: {
      qualityScore?: number;
      errorMessage?: string;
      script?: VideoScript;
      trendData?: TrendData;
    },
  ): Promise<ContentRow | undefined> {
    const rows = await db
      .update(contents)
      .set({
        status,
        ...(extras?.qualityScore !== undefined && {
          qualityScore: extras.qualityScore,
        }),
        ...(extras?.errorMessage !== undefined && {
          errorMessage: extras.errorMessage,
        }),
        ...(extras?.script !== undefined && { script: extras.script }),
        ...(extras?.trendData !== undefined && { trendData: extras.trendData }),
        updatedAt: new Date(),
      })
      .where(eq(contents.id, id))
      .returning();

    return rows[0];
  },

  /**
   * Updates the script field on an existing content record.
   * Used by the script worker after Gemini generation.
   */
  async updateScript(
    id: string,
    script: VideoScript,
  ): Promise<ContentRow | undefined> {
    const rows = await db
      .update(contents)
      .set({ script, updatedAt: new Date() })
      .where(eq(contents.id, id))
      .returning();
    return rows[0];
  },

  /**
   * Upserts a localized_contents row for a given content + locale pair.
   * Returns the localizedContentId (UUID).
   */
  async upsertLocalizedContent(input: {
    contentId: string;
    locale: string;
    narrationAudioUrl: string;
    subtitleFileUrl: string;
    translatedBy: TranslatedBy;
    ttsVoice: string;
  }): Promise<string> {
    const rows = await db
      .insert(localizedContents)
      .values({
        contentId: input.contentId,
        locale: input.locale,
        narrationAudioUrl: input.narrationAudioUrl,
        subtitleFileUrl: input.subtitleFileUrl,
        translatedBy: input.translatedBy,
        ttsVoice: input.ttsVoice,
        reviewStatus: 'auto',
      })
      .onConflictDoUpdate({
        target: [localizedContents.contentId, localizedContents.locale],
        set: {
          narrationAudioUrl: input.narrationAudioUrl,
          subtitleFileUrl: input.subtitleFileUrl,
          translatedBy: input.translatedBy,
          ttsVoice: input.ttsVoice,
        },
      })
      .returning({ id: localizedContents.id });

    const row = rows[0];
    if (!row) {
      throw new Error('localizedContents upsert returned no rows');
    }
    return row.id;
  },

  /**
   * Creates an upload_records row after a successful platform upload.
   */
  async recordUpload(input: {
    contentId: string;
    localizedContentId: string;
    platform: UploadPlatform;
    platformVideoId: string;
    platformUrl: string;
  }): Promise<void> {
    await db.insert(uploadRecords).values({
      contentId: input.contentId,
      localizedContentId: input.localizedContentId,
      platform: input.platform,
      platformVideoId: input.platformVideoId,
      publishedUrl: input.platformUrl,
      status: 'success',
      uploadedAt: new Date(),
    });
  },

  /**
   * Paginated list of content records.
   * Filters by productId and/or status when provided.
   * Ordered by createdAt descending.
   */
  async list(options: ListContentsOptions): Promise<PaginatedContents> {
    const { page, pageSize, productId, status } = options;
    const offset = (page - 1) * pageSize;

    const conditions: SQL[] = [];

    if (productId) {
      conditions.push(eq(contents.productId, productId));
    }

    if (status !== undefined) {
      const statuses = Array.isArray(status) ? status : [status];
      conditions.push(inArray(contents.status, statuses));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // Run data and count queries in parallel.
    const [rows, [countRow]] = await Promise.all([
      db
        .select()
        .from(contents)
        .where(where)
        .orderBy(desc(contents.createdAt))
        .limit(pageSize)
        .offset(offset),
      db.select({ total: count() }).from(contents).where(where),
    ]);

    const total = countRow?.total ?? 0;

    return {
      items: rows,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  },
};

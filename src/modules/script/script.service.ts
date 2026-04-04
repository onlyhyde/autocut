/**
 * Script generation service.
 *
 * Calls the Gemini 2.5 Pro REST API (native fetch, no SDK) to generate and
 * refine short-form video scripts.
 *
 * Endpoint:
 *   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 *
 * Retry strategy: exponential back-off for transient 429 / 5xx errors.
 */

import { randomUUID } from 'node:crypto';

import { createLogger } from '../../shared/logger.js';
import {
  AppError,
  VideoGenerationError,
  RateLimitError,
} from '../../shared/errors.js';
import type {
  VideoScript,
  TrendingTopic,
  ProductReference,
} from '../../shared/types/index.js';
import { appConfig } from '../../config/index.js';
import { getTemplate } from './prompt-templates/index.js';
import { getStylePreset } from './style-presets/index.js';
import type { GeminiScriptResponse } from './prompt-templates/beauty-product.js';

const log = createLogger('script.service');

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const GEMINI_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/models';

const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1_000;

/** Absolute minimum and maximum video durations accepted by validation */
const MIN_DURATION_SECONDS = 10;
const MAX_DURATION_SECONDS = 180;

// ─────────────────────────────────────────────────────────────────────────────
// Public input types
// ─────────────────────────────────────────────────────────────────────────────

export interface ScriptGenerationInput {
  /** Trending topic that should be woven into the script */
  trendData: TrendingTopic;
  /** Product details for the promotion */
  product: ProductReference;
  /** Style preset id (e.g. 'luxury-beauty') */
  style: string;
  /** BCP-47 locale for the script language (e.g. 'ko', 'en') */
  locale: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal Gemini API types
// ─────────────────────────────────────────────────────────────────────────────

interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

interface GeminiGenerateRequest {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  generationConfig: {
    responseMimeType: 'application/json';
    temperature: number;
    topP: number;
    maxOutputTokens: number;
  };
}

interface GeminiCandidate {
  content: { parts: Array<{ text: string }> };
  finishReason: string;
}

interface GeminiGenerateResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: { blockReason?: string };
  error?: { code: number; message: string; status: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildGeminiUrl(model: string): string {
  return `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${appConfig.ai.geminiApiKey}`;
}

/**
 * Executes a POST request to the Gemini generateContent endpoint with
 * exponential back-off retry for rate-limit and server errors.
 */
async function callGeminiApi(
  requestBody: GeminiGenerateRequest,
): Promise<GeminiGenerateResponse> {
  const url = buildGeminiUrl(appConfig.ai.geminiModel);
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
      log.debug({ attempt, delayMs: delay }, 'Retrying Gemini API call');
      await sleep(delay);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
    } catch (networkErr) {
      lastError = networkErr instanceof Error ? networkErr : new Error(String(networkErr));
      log.warn({ attempt, err: lastError }, 'Gemini API network error, will retry');
      continue;
    }

    // Parse body regardless of status code — error details live in the body
    let body: GeminiGenerateResponse;
    try {
      body = (await response.json()) as GeminiGenerateResponse;
    } catch {
      lastError = new Error(`Gemini API returned non-JSON body (HTTP ${response.status})`);
      if (response.status >= 500) continue;
      break;
    }

    if (response.ok) {
      return body;
    }

    if (response.status === 429) {
      // Rate limit — always retry up to MAX_RETRIES
      const retryAfter = Number(response.headers.get('Retry-After') ?? 60);
      log.warn({ attempt, retryAfter }, 'Gemini rate limit hit');
      if (attempt === MAX_RETRIES) {
        throw new RateLimitError(retryAfter);
      }
      await sleep(retryAfter * 1_000);
      continue;
    }

    if (response.status >= 500) {
      lastError = new Error(body.error?.message ?? `Gemini HTTP ${response.status}`);
      log.warn({ attempt, status: response.status }, 'Gemini server error, will retry');
      continue;
    }

    // 4xx (except 429) — not retryable
    throw new AppError(
      body.error?.message ?? `Gemini API error: HTTP ${response.status}`,
      502,
      'GEMINI_API_ERROR',
      true,
      { status: response.status, geminiStatus: body.error?.status },
    );
  }

  throw new AppError(
    `Gemini API failed after ${MAX_RETRIES + 1} attempts: ${lastError?.message ?? 'unknown error'}`,
    502,
    'GEMINI_API_ERROR',
    true,
    { cause: lastError?.message },
  );
}

/**
 * Extracts the raw JSON text from a Gemini response and deserialises it.
 * Throws VideoGenerationError if the response is empty or malformed.
 */
function extractScript(
  geminiResponse: GeminiGenerateResponse,
  contentJobId?: string,
): GeminiScriptResponse {
  if (geminiResponse.promptFeedback?.blockReason) {
    throw new VideoGenerationError(
      `Gemini blocked the request: ${geminiResponse.promptFeedback.blockReason}`,
      'script_generation',
      contentJobId,
    );
  }

  const candidate = geminiResponse.candidates?.[0];
  if (!candidate) {
    throw new VideoGenerationError(
      'Gemini returned no candidates',
      'script_generation',
      contentJobId,
    );
  }

  const rawText = candidate.content.parts[0]?.text ?? '';
  if (!rawText.trim()) {
    throw new VideoGenerationError(
      'Gemini returned an empty script response',
      'script_generation',
      contentJobId,
    );
  }

  try {
    return JSON.parse(rawText) as GeminiScriptResponse;
  } catch {
    throw new VideoGenerationError(
      `Failed to parse Gemini JSON response: ${rawText.slice(0, 200)}`,
      'script_generation',
      contentJobId,
    );
  }
}

/**
 * Validates the parsed script against business rules.
 * Throws VideoGenerationError if any constraint is violated.
 */
function validateScript(script: GeminiScriptResponse, contentJobId?: string): void {
  if (!script.title?.trim()) {
    throw new VideoGenerationError('Script is missing a title', 'script_generation', contentJobId);
  }

  if (!Array.isArray(script.segments) || script.segments.length === 0) {
    throw new VideoGenerationError(
      'Script has no segments',
      'script_generation',
      contentJobId,
    );
  }

  const duration = script.estimatedDurationSeconds;
  if (duration < MIN_DURATION_SECONDS || duration > MAX_DURATION_SECONDS) {
    throw new VideoGenerationError(
      `Script duration ${duration}s is outside allowed range [${MIN_DURATION_SECONDS}s, ${MAX_DURATION_SECONDS}s]`,
      'script_generation',
      contentJobId,
    );
  }

  for (const seg of script.segments) {
    if (!seg.narration?.trim()) {
      throw new VideoGenerationError(
        `Segment ${seg.index} is missing narration text`,
        'script_generation',
        contentJobId,
      );
    }
    if (!seg.visualPrompt?.trim()) {
      throw new VideoGenerationError(
        `Segment ${seg.index} is missing a visual prompt`,
        'script_generation',
        contentJobId,
      );
    }
  }
}

/**
 * Maps the Gemini response shape to the canonical VideoScript domain type.
 */
function toVideoScript(
  raw: GeminiScriptResponse,
  locale: string,
): VideoScript {
  const now = new Date();
  return {
    id: randomUUID(),
    title: raw.title,
    description: raw.description,
    segments: raw.segments.map((s) => ({
      index: s.index,
      narration: s.narration,
      caption: s.caption,
      durationSeconds: s.durationSeconds,
      visualPrompt: s.visualPrompt,
      brollKeywords: s.brollKeywords ?? [],
    })),
    estimatedDurationSeconds: raw.estimatedDurationSeconds,
    locale,
    createdAt: now,
    updatedAt: now,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Service class
// ─────────────────────────────────────────────────────────────────────────────

export class ScriptService {
  private readonly log = createLogger('script.service');

  /**
   * Generates a VideoScript by calling Gemini 2.5 Pro with an assembled
   * prompt derived from the style preset and trend data.
   */
  async generateScript(input: ScriptGenerationInput): Promise<VideoScript> {
    const { trendData, product, style, locale } = input;

    this.log.info(
      { style, locale, keyword: trendData.keyword, productId: product.id },
      'Generating script',
    );

    const preset = getStylePreset(style);
    const buildPrompt = getTemplate(style);

    const { systemPrompt, userPrompt } = buildPrompt({
      productName: product.name,
      brandName: product.name, // Brand may be a separate field in future
      category: '뷰티',
      trendKeywords: [trendData.keyword],
      targetDuration: preset.durationRange.max,
      style,
      locale,
      tagline: product.tagline,
      features: product.features,
    });

    const requestBody: GeminiGenerateRequest = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.8,
        topP: 0.95,
        maxOutputTokens: 2_048,
      },
    };

    const geminiResponse = await callGeminiApi(requestBody);
    const rawScript = extractScript(geminiResponse);
    validateScript(rawScript);

    const script = toVideoScript(rawScript, locale);

    this.log.info(
      {
        scriptId: script.id,
        segments: script.segments.length,
        estimatedDurationSeconds: script.estimatedDurationSeconds,
      },
      'Script generated successfully',
    );

    return script;
  }

  /**
   * Refines an existing VideoScript based on free-text feedback.
   * Sends the current script as context and asks Gemini to revise it.
   */
  async refineScript(script: VideoScript, feedback: string): Promise<VideoScript> {
    this.log.info({ scriptId: script.id }, 'Refining script');

    const currentScriptJson = JSON.stringify(
      {
        title: script.title,
        description: script.description,
        segments: script.segments,
        estimatedDurationSeconds: script.estimatedDurationSeconds,
      },
      null,
      2,
    );

    const systemPrompt = [
      '당신은 숏폼 뷰티 콘텐츠 전문 스크립트 편집자입니다.',
      '제공된 기존 스크립트를 피드백에 따라 개선합니다.',
      '수정하지 않아도 되는 부분은 원본 그대로 유지하세요.',
      '',
      '반드시 아래 JSON 스키마를 준수하는 유효한 JSON만 출력하세요. 마크다운 코드 블록 없이 순수 JSON만:',
      `{
  "title": "string",
  "description": "string",
  "segments": [
    {
      "index": "number",
      "narration": "string",
      "caption": "string",
      "durationSeconds": "number",
      "visualPrompt": "string",
      "brollKeywords": ["string"]
    }
  ],
  "estimatedDurationSeconds": "number"
}`,
    ].join('\n');

    const userPrompt = [
      '## 기존 스크립트',
      '```json',
      currentScriptJson,
      '```',
      '',
      '## 피드백',
      feedback,
      '',
      '위 피드백을 반영하여 스크립트를 개선해 주세요.',
    ].join('\n');

    const requestBody: GeminiGenerateRequest = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.6,
        topP: 0.9,
        maxOutputTokens: 2_048,
      },
    };

    const geminiResponse = await callGeminiApi(requestBody);
    const rawScript = extractScript(geminiResponse, script.id);
    validateScript(rawScript, script.id);

    const refined = toVideoScript(rawScript, script.locale);
    // Preserve the original script id and createdAt
    refined.id = script.id;
    refined.createdAt = script.createdAt;

    this.log.info({ scriptId: refined.id }, 'Script refined successfully');

    return refined;
  }
}

/** Singleton service instance */
export const scriptService = new ScriptService();

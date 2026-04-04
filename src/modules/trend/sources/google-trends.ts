/**
 * Google Trends source adapter.
 *
 * Fetches trending search topics via the public Google Trends RSS/Atom feed.
 *
 * Endpoint:
 *   https://trends.google.com/trends/trendingsearches/daily/rss?geo={geo}
 *
 * The feed returns the top ~20 daily trending searches for the given country.
 * No authentication is required for this public endpoint.
 *
 * NOTE: Google does not publish an official API for trending searches. This
 * adapter uses the undocumented daily-trends RSS feed which may change without
 * notice. Results are normalised to TrendingTopic with platform set to
 * 'youtube' (Google Search trends most closely correlate with YouTube intent).
 */

import { createLogger } from '../../../shared/logger.js';
import { AppError } from '../../../shared/errors.js';
import type { TrendingTopic } from '../../../shared/types/index.js';

const log = createLogger('trend.source.google-trends');

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const GOOGLE_TRENDS_RSS_BASE =
  'https://trends.google.com/trends/trendingsearches/daily/rss';

const DEFAULT_GEO = 'KR';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;
const INITIAL_BACKOFF_MS = 1_000;

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

export interface GoogleTrendsOptions {
  /** ISO 3166-1 alpha-2 country code. Defaults to 'KR'. */
  geo?: string;
  /**
   * Optional topic category filter string (e.g. '0' = all, '7' = science).
   * Not universally respected by the RSS endpoint; kept for forward compat.
   */
  category?: string;
  /** Maximum topics to return. Defaults to 20 (the full feed). */
  limit?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetches the RSS feed text with retry on network or server-side failures.
 */
async function fetchRssFeed(url: string): Promise<string> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
      log.debug({ attempt, delayMs: delay }, 'Retrying Google Trends RSS fetch');
      await sleep(delay);
    }

    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; AutoCut-TrendBot/1.0; +https://autocut.app)',
          Accept: 'application/rss+xml, application/xml, text/xml',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.ok) {
        return await response.text();
      }

      if (response.status >= 500) {
        lastError = new Error(`Google Trends RSS HTTP ${response.status}`);
        log.warn({ attempt, status: response.status }, 'Google Trends server error');
        continue;
      }

      // 4xx errors are not retryable
      throw new AppError(
        `Google Trends RSS returned HTTP ${response.status}`,
        502,
        'TREND_SOURCE_ERROR',
        true,
        { url, status: response.status },
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      log.warn({ attempt, err: lastError }, 'Google Trends fetch error');
    }
  }

  throw new AppError(
    `Google Trends fetch failed after ${MAX_RETRIES + 1} attempts: ${lastError?.message ?? 'unknown'}`,
    502,
    'TREND_SOURCE_ERROR',
    true,
    { cause: lastError?.message },
  );
}

/**
 * Minimal XML item extraction without a full XML parser dependency.
 *
 * The Google Trends RSS structure is stable enough for regex extraction:
 *   <item>
 *     <title>keyword text</title>
 *     <ht:approx_traffic>1,000,000+</ht:approx_traffic>
 *     ...
 *   </item>
 */
interface ParsedTrendItem {
  keyword: string;
  approximateTraffic: number;
}

function parseRssFeed(xml: string): ParsedTrendItem[] {
  const items: ParsedTrendItem[] = [];

  // Extract all <item> blocks
  const itemPattern = /<item>([\s\S]*?)<\/item>/g;
  let itemMatch: RegExpExecArray | null;

  while ((itemMatch = itemPattern.exec(xml)) !== null) {
    const itemXml = itemMatch[1] ?? '';

    // Extract <title> — supports both CDATA and plain text encoding
    const titleMatch = /<title><!\[CDATA\[(.*?)\]\]><\/title>|<title>(.*?)<\/title>/i.exec(itemXml);
    const keyword = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').trim();
    if (!keyword) continue;

    // Extract approximate traffic count from ht namespace element
    const trafficMatch = /<ht:approx_traffic>([\d,+]+)<\/ht:approx_traffic>/i.exec(itemXml);
    const trafficRaw = (trafficMatch?.[1] ?? '0').replace(/[^0-9]/g, '');
    const approximateTraffic = parseInt(trafficRaw, 10) || 0;

    items.push({ keyword, approximateTraffic });
  }

  return items;
}

// ─────────────────────────────────────────────────────────────────────────────
// Locale mapping helpers
// ─────────────────────────────────────────────────────────────────────────────

const GEO_LOCALE_MAP: Record<string, string> = {
  KR: 'ko',
  US: 'en',
  GB: 'en',
  JP: 'ja',
  CN: 'zh',
  TW: 'zh-TW',
  FR: 'fr',
  DE: 'de',
  AU: 'en',
  CA: 'en',
  IN: 'en',
  BR: 'pt',
  MX: 'es',
};

function geoToLocale(geo: string): string {
  return GEO_LOCALE_MAP[geo] ?? 'en';
}

// ─────────────────────────────────────────────────────────────────────────────
// Main adapter function
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetches trending topics from Google Trends RSS feed and normalises them
 * to the TrendingTopic domain shape.
 *
 * @param options - Geo region, category filter, and result limit.
 * @returns Array of TrendingTopic ordered by approximate search volume.
 */
export async function fetchGoogleTrends(
  options: GoogleTrendsOptions = {},
): Promise<TrendingTopic[]> {
  const geo = (options.geo ?? DEFAULT_GEO).toUpperCase();
  const limit = options.limit ?? 20;

  const url = new URL(GOOGLE_TRENDS_RSS_BASE);
  url.searchParams.set('geo', geo);

  log.debug({ geo, limit }, 'Fetching Google Trends RSS');

  const rawXml = await fetchRssFeed(url.toString());
  const parsedItems = parseRssFeed(rawXml);

  if (parsedItems.length === 0) {
    log.warn({ geo, url: url.toString() }, 'Google Trends RSS returned no items');
  }

  const capturedAt = new Date();
  const locale = geoToLocale(geo);

  const topics: TrendingTopic[] = parsedItems
    .slice(0, limit)
    .map((item) => ({
      keyword: item.keyword,
      searchVolume: item.approximateTraffic,
      // Google Search trends correlate most strongly with YouTube intent
      platform: 'youtube' as const,
      locale,
      capturedAt,
    }));

  log.info({ geo, topicsFound: topics.length }, 'Google Trends fetch completed');

  return topics;
}

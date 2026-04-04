/**
 * Trend collection service.
 *
 * Aggregates trending topics from multiple configured sources, deduplicates
 * overlapping keywords, and returns a ranked list sorted by relevance score.
 *
 * Relevance scoring:
 *   - Base score: normalised search volume (0–100)
 *   - Bonus: +20 if the keyword appears in multiple sources
 *   - Bonus: +10 if the keyword appears on more than one platform
 */

import { createLogger } from '../../shared/logger.js';
import { AppError } from '../../shared/errors.js';
import type { TrendingTopic } from '../../shared/types/index.js';
import {
  getSources,
  registeredSourceNames,
  type TrendSourceOptions,
} from './sources/index.js';

const log = createLogger('trend.service');

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** Levenshtein distance threshold below which two keywords are considered duplicates */
const DEDUP_SIMILARITY_THRESHOLD = 0.8;

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Normalise a keyword for deduplication comparison */
function normaliseKeyword(kw: string): string {
  return kw.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Simple character-bigram Jaccard similarity for deduplication.
 * Returns a value in [0, 1]; 1.0 = identical.
 */
function jaccardSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;

  const bigrams = (str: string): Set<string> => {
    const s = new Set<string>();
    for (let i = 0; i < str.length - 1; i++) {
      s.add(str.slice(i, i + 2));
    }
    return s;
  };

  const aBigrams = bigrams(a);
  const bBigrams = bigrams(b);

  let intersection = 0;
  for (const bg of aBigrams) {
    if (bBigrams.has(bg)) intersection++;
  }

  const union = aBigrams.size + bBigrams.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Deduplicates a flat list of TrendingTopics.
 *
 * When two keywords are similar enough (Jaccard >= DEDUP_SIMILARITY_THRESHOLD)
 * the one with the higher search volume is kept. The other's search volume
 * is added to the winner so the merged signal isn't lost.
 */
function deduplicateTopics(topics: TrendingTopic[]): TrendingTopic[] {
  const normalised = topics.map((t) => ({
    topic: t,
    key: normaliseKeyword(t.keyword),
  }));

  const kept: Array<{ topic: TrendingTopic; key: string }> = [];

  for (const candidate of normalised) {
    let merged = false;

    for (const winner of kept) {
      const similarity = jaccardSimilarity(candidate.key, winner.key);
      if (similarity >= DEDUP_SIMILARITY_THRESHOLD) {
        // Merge: keep the higher-volume entry but accumulate total volume
        if (candidate.topic.searchVolume > winner.topic.searchVolume) {
          winner.topic = {
            ...candidate.topic,
            searchVolume: candidate.topic.searchVolume + winner.topic.searchVolume,
          };
          winner.key = candidate.key;
        } else {
          winner.topic = {
            ...winner.topic,
            searchVolume: winner.topic.searchVolume + candidate.topic.searchVolume,
          };
        }
        merged = true;
        break;
      }
    }

    if (!merged) {
      kept.push({ topic: { ...candidate.topic }, key: candidate.key });
    }
  }

  return kept.map((k) => k.topic);
}

/**
 * Scores a topic for ranking.
 *
 * @param topic - The topic to score.
 * @param sourceCount - How many sources reported this keyword.
 * @param maxVolume - Highest search volume in the current result set (for normalisation).
 */
function scoreTopicRelevance(
  topic: TrendingTopic,
  sourceCount: number,
  maxVolume: number,
): number {
  const normalisedVolume = maxVolume > 0 ? (topic.searchVolume / maxVolume) * 100 : 0;
  const multiSourceBonus = sourceCount > 1 ? 20 : 0;
  return normalisedVolume + multiSourceBonus;
}

// ─────────────────────────────────────────────────────────────────────────────
// Service class
// ─────────────────────────────────────────────────────────────────────────────

export interface CollectTrendsOptions extends TrendSourceOptions {
  /** If true, a failure from one source does not abort the whole collection */
  tolerateSourceErrors?: boolean;
}

export class TrendService {
  private readonly log = createLogger('trend.service');

  /**
   * Collects trending topics from the given source names, deduplicates and
   * ranks them, then returns up to `maxTopics` entries.
   *
   * @param sources - Source names to poll (must be registered in sources/index.ts).
   * @param maxTopics - Maximum number of topics to return.
   * @param options - Forwarded to each source adapter (geo, category, etc.).
   */
  async collectTrends(
    sources: string[],
    maxTopics: number,
    options: CollectTrendsOptions = {},
  ): Promise<TrendingTopic[]> {
    const { tolerateSourceErrors = true, ...sourceOptions } = options;

    if (sources.length === 0) {
      throw new AppError(
        'At least one trend source must be specified',
        400,
        'VALIDATION_ERROR',
        true,
      );
    }

    const activeSources = getSources(sources);
    const unknownSources = sources.filter(
      (s) => !registeredSourceNames().includes(s),
    );

    if (unknownSources.length > 0) {
      this.log.warn(
        { unknownSources, registered: registeredSourceNames() },
        'Some requested trend sources are not registered and will be skipped',
      );
    }

    if (activeSources.length === 0) {
      throw new AppError(
        `None of the requested sources are registered: ${sources.join(', ')}`,
        400,
        'VALIDATION_ERROR',
        true,
        { registered: registeredSourceNames() },
      );
    }

    this.log.info(
      { sources: activeSources.map((s) => s.name), maxTopics },
      'Starting trend collection',
    );

    // Fetch from all sources concurrently
    const fetchResults = await Promise.allSettled(
      activeSources.map((source) =>
        source.fetch({ ...sourceOptions, limit: maxTopics * 2 }).then((topics) => ({
          source: source.name,
          topics,
        })),
      ),
    );

    // Aggregate results, tracking per-keyword source counts
    const allTopics: TrendingTopic[] = [];
    const keywordSourceCount = new Map<string, number>();

    for (const result of fetchResults) {
      if (result.status === 'rejected') {
        const err = result.reason as Error;
        if (tolerateSourceErrors) {
          this.log.warn({ err: err.message }, 'Trend source fetch failed, continuing');
          continue;
        }
        throw err;
      }

      const { source, topics } = result.value;
      this.log.debug({ source, topicsFound: topics.length }, 'Source fetch completed');

      for (const topic of topics) {
        const key = normaliseKeyword(topic.keyword);
        keywordSourceCount.set(key, (keywordSourceCount.get(key) ?? 0) + 1);
        allTopics.push(topic);
      }
    }

    if (allTopics.length === 0) {
      this.log.warn({ sources }, 'No trending topics collected from any source');
      return [];
    }

    // Deduplicate similar keywords
    const deduped = deduplicateTopics(allTopics);

    // Score and rank
    const maxVolume = Math.max(...deduped.map((t) => t.searchVolume), 0);

    const ranked = deduped
      .map((topic) => ({
        topic,
        score: scoreTopicRelevance(
          topic,
          keywordSourceCount.get(normaliseKeyword(topic.keyword)) ?? 1,
          maxVolume,
        ),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxTopics)
      .map((entry) => entry.topic);

    this.log.info(
      { sourcesPolled: activeSources.length, deduped: deduped.length, returned: ranked.length },
      'Trend collection completed',
    );

    return ranked;
  }
}

/** Singleton service instance */
export const trendService = new TrendService();

/**
 * Trend source registry.
 *
 * Maps source name strings to their fetch adapter functions.
 * All adapters conform to the TrendSource type: they receive an options
 * object and return a Promise of TrendingTopic[].
 *
 * Adding a new source:
 *   1. Create the adapter in this directory (e.g. tiktok-hashtag.ts)
 *   2. Import it here and add it to SOURCE_REGISTRY
 */

import type { TrendingTopic } from '../../../shared/types/index.js';
import {
  fetchGoogleTrends,
  type GoogleTrendsOptions,
} from './google-trends.js';

// ─────────────────────────────────────────────────────────────────────────────
// Source contract
// ─────────────────────────────────────────────────────────────────────────────

/** Options passed through to each source adapter */
export type TrendSourceOptions = GoogleTrendsOptions & {
  /** Maximum results to return */
  limit?: number;
};

/** A trend source is a named, callable fetch function */
export interface TrendSource {
  name: string;
  fetch: (options?: TrendSourceOptions) => Promise<TrendingTopic[]>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────────────────────

const SOURCE_REGISTRY = new Map<string, TrendSource>([
  [
    'google-trends',
    {
      name: 'google-trends',
      fetch: (options) => fetchGoogleTrends(options),
    },
  ],
]);

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns TrendSource objects for the given names.
 * Unknown names are silently skipped (logged upstream in TrendService).
 */
export function getSources(names: string[]): TrendSource[] {
  return names
    .map((name) => SOURCE_REGISTRY.get(name))
    .filter((source): source is TrendSource => source !== undefined);
}

/**
 * Returns the names of all registered sources.
 */
export function registeredSourceNames(): string[] {
  return Array.from(SOURCE_REGISTRY.keys());
}

export type { TrendingTopic };

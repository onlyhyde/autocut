/**
 * Prompt template registry.
 *
 * Maps style preset ids to the appropriate template builder function.
 * All templates conform to PromptTemplate and return a { systemPrompt, userPrompt } pair.
 */

import {
  buildBeautyProductPrompt,
  type BeautyProductTemplateVars,
  type PromptPair,
} from './beauty-product.js';

// ─────────────────────────────────────────────────────────────────────────────
// Shared template contract
// ─────────────────────────────────────────────────────────────────────────────

/** Common variable shape accepted by every template function */
export type TemplateVars = BeautyProductTemplateVars;

/** A template function: receives vars, returns a Gemini-ready prompt pair */
export type PromptTemplate = (vars: TemplateVars) => PromptPair;

// ─────────────────────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Style id → template function map.
 *
 * All current presets produce beauty-product-style scripts. The registry
 * exists so future presets can register entirely different template logic
 * (e.g. a tech-product template with different JSON schema guidance).
 */
const TEMPLATE_REGISTRY = new Map<string, PromptTemplate>([
  ['luxury-beauty', buildBeautyProductPrompt],
  ['casual-review', buildBeautyProductPrompt],
  ['tutorial', buildBeautyProductPrompt],
  ['before-after', buildBeautyProductPrompt],
  ['asmr-unboxing', buildBeautyProductPrompt],
]);

/** Fallback used when no registered template matches the style id */
const DEFAULT_TEMPLATE: PromptTemplate = buildBeautyProductPrompt;

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the template function for the given style id.
 * Falls back to the default beauty-product template if the style is unknown.
 */
export function getTemplate(style: string): PromptTemplate {
  return TEMPLATE_REGISTRY.get(style) ?? DEFAULT_TEMPLATE;
}

/**
 * Returns all registered style ids.
 */
export function registeredStyles(): string[] {
  return Array.from(TEMPLATE_REGISTRY.keys());
}

// Re-export underlying types so callers can import from a single location.
export type { PromptPair, BeautyProductTemplateVars };
export { buildBeautyProductPrompt };

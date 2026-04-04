// App config (Zod-validated environment variables)
export { appConfig } from './app.config.js';
export type { AppConfig } from './app.config.js';

// Security config (JWT, encryption, rate limiting, CORS)
export {
  jwtConfig,
  tokenEncryptionConfig,
  rateLimitConfig,
  corsConfig,
} from './security.config.js';
export type {
  JwtConfig,
  TokenEncryptionConfig,
  RateLimitConfig,
  CorsConfig,
} from './security.config.js';

// Platforms config (OAuth credentials + upload limits)
export { platformsConfig, PLATFORM_OAUTH_SCOPES } from './platforms.config.js';

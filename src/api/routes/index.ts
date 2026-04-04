/**
 * Route registry — registers all API route plugins on the Fastify instance.
 *
 * Import order matters for dependency tracking:
 *   1. Health routes  (no auth dependency, registered on root)
 *   2. Auth routes    (public + protected, depends on auth-middleware)
 *   3. Content routes (protected, depends on auth-middleware)
 *   4. Upload routes  (protected, depends on auth-middleware)
 *   5. Platform routes(protected, depends on auth-middleware)
 */

import type { FastifyInstance } from 'fastify';
import healthRoutes from './health.routes.js';
import authRoutes from './auth.routes.js';
import contentRoutes from './content.routes.js';
import uploadRoutes from './upload.routes.js';
import platformRoutes from './platform.routes.js';

export async function registerRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(healthRoutes);
  await fastify.register(authRoutes);
  await fastify.register(contentRoutes);
  await fastify.register(uploadRoutes);
  await fastify.register(platformRoutes);
}

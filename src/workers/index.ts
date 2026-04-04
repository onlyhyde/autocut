/**
 * Worker process entry point.
 *
 * Starts all BullMQ workers and exposes a lightweight health-check HTTP server
 * on port 3001 (separate from the main API on port 3000).
 *
 * Graceful shutdown (SIGTERM / SIGINT):
 *   1. Stop accepting new jobs on every worker.
 *   2. Wait for in-progress jobs to finish (or timeout after 30 s).
 *   3. Close all queues and the shared Redis connection.
 *   4. Shut down the health-check server.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Worker } from 'bullmq';

import { createLogger } from '../shared/logger.js';
import { queues, redisConnection } from './queue.registry.js';
import { createTrendWorker } from './trend.worker.js';
import { createScriptWorker } from './script.worker.js';
import { createVideoWorker } from './video.worker.js';
import { createUploadWorker } from './upload.worker.js';
import { createTranslateWorker } from './translate.worker.js';

const log = createLogger('worker.main');

const HEALTH_PORT = Number(process.env['WORKER_HEALTH_PORT'] ?? 3001);
/** Maximum milliseconds to wait for in-flight jobs to drain on shutdown. */
const SHUTDOWN_TIMEOUT_MS = 30_000;

// ─────────────────────────────────────────────────────────────────────────────
// Initialise workers
// ─────────────────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const workers: Worker<any, any>[] = [
  createTrendWorker(),
  createScriptWorker(),
  createVideoWorker(),
  createUploadWorker(),
  createTranslateWorker(),
];

log.info({ workerCount: workers.length }, 'All workers started');

// ─────────────────────────────────────────────────────────────────────────────
// Health-check HTTP server
// ─────────────────────────────────────────────────────────────────────────────

async function collectWorkerHealth(): Promise<Record<string, unknown>> {
  const workerStats = await Promise.all(
    workers.map(async (w) => ({
      name: w.name,
      isRunning: w.isRunning(),
      isPaused: await w.isPaused(),
      concurrency: w.concurrency,
    })),
  );

  return {
    status: 'ok',
    uptime: process.uptime(),
    pid: process.pid,
    workers: workerStats,
    queues: Object.keys(queues),
  };
}

function handleHealthRequest(
  _req: IncomingMessage,
  res: ServerResponse,
): void {
  collectWorkerHealth()
    .then((health) => {
      const body = JSON.stringify(health);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    })
    .catch((err: unknown) => {
      log.error({ err }, 'Health check failed');
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'health check failed' }));
    });
}

const healthServer = createServer(handleHealthRequest);

healthServer.listen(HEALTH_PORT, () => {
  log.info({ port: HEALTH_PORT }, 'Worker health-check server listening');
});

healthServer.on('error', (err) => {
  log.error({ err }, 'Health-check server error');
});

// ─────────────────────────────────────────────────────────────────────────────
// Graceful shutdown
// ─────────────────────────────────────────────────────────────────────────────

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  log.info({ signal }, 'Shutdown signal received — draining workers');

  const drainTimeout = setTimeout(() => {
    log.error('Shutdown timeout exceeded — forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  drainTimeout.unref(); // Do not hold the event loop open if everything closes cleanly.

  try {
    // Close all workers (waits for current jobs to finish by default).
    await Promise.all(workers.map((w) => w.close()));
    log.info('All workers closed');

    // Close all queue instances.
    await Promise.all(Object.values(queues).map((q) => q.close()));
    log.info('All queues closed');

    // Disconnect shared Redis connection.
    await redisConnection.quit();
    log.info('Redis connection closed');

    // Stop accepting new health-check requests.
    await new Promise<void>((resolve, reject) => {
      healthServer.close((err) => (err ? reject(err) : resolve()));
    });
    log.info('Health-check server closed');

    clearTimeout(drainTimeout);
    log.info('Graceful shutdown complete');
    process.exit(0);
  } catch (err) {
    log.error({ err }, 'Error during shutdown');
    clearTimeout(drainTimeout);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Catch unhandled promise rejections so they are logged before the process exits.
process.on('unhandledRejection', (reason) => {
  log.error({ reason }, 'Unhandled promise rejection');
  void shutdown('unhandledRejection');
});

process.on('uncaughtException', (err) => {
  log.fatal({ err }, 'Uncaught exception');
  void shutdown('uncaughtException');
});

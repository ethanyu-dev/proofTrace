import http from 'node:http';
import {
  createStorageFromEnv,
  evaluateOperationalAlerts,
  isMetricsAuthorized,
  sanitizeDependenciesForProbe,
} from '@prooftrace/storage';
import { RedisIngestWorker } from './worker.js';

function startWorkerOpsServer(params: {
  port: number;
  hostname: string;
  worker: RedisIngestWorker;
  checkHealth: () => ReturnType<Awaited<ReturnType<typeof createStorageFromEnv>>['checkHealth']>;
  logger: Awaited<ReturnType<typeof createStorageFromEnv>>['logger'];
}): http.Server {
  const { port, hostname, worker, checkHealth, logger } = params;

  const server = http.createServer((req, res) => {
    void (async () => {
      const urlPath = (req.url ?? '/').split('?')[0];

      if (urlPath === '/healthz') {
        const status = worker.getStatus();
        const healthy = status.last_tick_age_ms < 60_000;
        res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: healthy ? 'ok' : 'stalled',
            service: 'ingest-worker',
            last_tick_age_ms: status.last_tick_age_ms,
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      if (urlPath === '/readyz') {
        const status = worker.getStatus();
        if (!status.running || status.draining) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: status.draining ? 'draining' : 'starting', ready: false }));
          return;
        }
        const depHealth = await checkHealth();
        const ready = depHealth.ok && status.consecutive_errors < 10;
        const getHeader = (name: string) => {
          const val = req.headers[name.toLowerCase()];
          return Array.isArray(val) ? val[0] : val;
        };
        const includeDetails =
          process.env.NODE_ENV !== 'production' ||
          (Boolean(process.env.METRICS_BEARER_TOKEN?.trim()) && isMetricsAuthorized(getHeader));
        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: ready ? 'ready' : 'degraded',
            ready,
            dependencies: sanitizeDependenciesForProbe(depHealth.dependencies, includeDetails),
            worker: status,
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      if (urlPath === '/health') {
        const status = worker.getStatus();
        const depHealth = await checkHealth();
        const alerts = evaluateOperationalAlerts({
          service: 'ingest-worker',
          runtime: worker.metrics.getNodeRuntimeSnapshot(),
          dependencies: depHealth.dependencies,
          queue: status.queue,
          workerConsecutiveErrors: status.consecutive_errors,
          workerLastTickAgeMs: status.last_tick_age_ms,
        });
        res.writeHead(depHealth.ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: depHealth.ok ? 'ok' : 'degraded',
            service: 'ingest-worker',
            worker: status,
            dependencies: depHealth.dependencies,
            alerts,
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      if (urlPath === '/metrics') {
        const getHeader = (name: string) => {
          const val = req.headers[name.toLowerCase()];
          return Array.isArray(val) ? val[0] : val;
        };
        if (!isMetricsAuthorized(getHeader)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized metrics scrape' }));
          return;
        }
        await worker.refreshQueueHealth(false, { evaluateAlerts: false });
        const body = worker.metrics.renderPrometheus();
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(body);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    })().catch((err) => {
      logger.error('Worker ops HTTP handler failed', { url: req.url, err });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal ops server error' }));
      }
    });
  });

  server.listen(port, hostname, () => {
    logger.info('ingest-worker ops HTTP server started', {
      hostname,
      port,
      endpoints: ['/healthz', '/readyz', '/health', '/metrics'],
    });
  });

  return server;
}

async function main() {
  const storage = await createStorageFromEnv({
    SERVICE_NAME: 'ingest-worker',
    ...process.env,
    QUEUE_DRIVER: 'redis',
    BLOB_DRIVER: 'none',
  });

  if (!storage.redisQueue) {
    throw new Error('REDIS_URL must be configured to run ingest-worker');
  }

  const logger = storage.logger.child('ingest-worker');
  const parseFiniteEnv = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const worker = new RedisIngestWorker({
    redisQueue: storage.redisQueue,
    analytics: storage.analytics,
    controlPlane: storage.controlPlane,
    checkHealth: storage.checkHealth,
    metrics: storage.metrics,
    logger,
    alerts: storage.alerts,
    batchFlushSize: parseFiniteEnv(process.env.BATCH_FLUSH_SIZE, 2000),
    batchFlushMs: parseFiniteEnv(process.env.BATCH_FLUSH_MS, 15_000),
    alertCheckIntervalMs: Math.max(15_000, parseFiniteEnv(process.env.ALERT_CHECK_INTERVAL_MS, 60_000)),
    identityDedupeTtlMs: parseFiniteEnv(process.env.WORKER_IDENTITY_DEDUPE_TTL_MS, 30 * 60_000),
    reclaimIdleMs: parseFiniteEnv(process.env.WORKER_RECLAIM_IDLE_MS, 30_000),
    maxDeliveries: parseFiniteEnv(process.env.WORKER_MAX_DELIVERIES, 5),
  });

  let opsServer: http.Server | null = null;
  if (process.env.WORKER_HTTP_DISABLED !== '1') {
    const port = Number(process.env.WORKER_METRICS_PORT || process.env.PORT || 4002);
    const hostname = process.env.HOST ?? '::';
    opsServer = startWorkerOpsServer({
      port,
      hostname,
      worker,
      checkHealth: storage.checkHealth,
      logger,
    });
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('ingest-worker received shutdown signal, draining pending batch', { signal });
    worker.stop();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  logger.info('ingest-worker started Redis Streams consumer loop', {
    stream: storage.redisQueue.streamKey,
    group: storage.redisQueue.consumerGroup,
  });
  await worker.start();

  if (opsServer) {
    const srv = opsServer;
    await Promise.race([
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeIdleConnections?.();
      }),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          srv.closeAllConnections?.();
          resolve();
        }, 5_000).unref()
      ),
    ]);
  }
  await storage.close();
  logger.info('ingest-worker stopped cleanly');
}

main().catch((err) => {
  console.error('[ingest-worker] fatal error:', err);
  process.exit(1);
});

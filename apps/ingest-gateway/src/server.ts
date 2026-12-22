import { serve } from '@hono/node-server';
import { createStorageFromEnv, evaluateOperationalAlerts } from '@prooftrace/storage';
import { createIngestGatewayApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT ?? 4001);
  const storage = await createStorageFromEnv({
    SERVICE_NAME: 'ingest-gateway',
    ...process.env,
  });
  const logger = storage.logger.child('ingest-gateway');
  const asyncReplayPersist =
    process.env.REPLAY_ASYNC_PERSIST !== '0' && process.env.DEPLOY_MODE !== 'serverless';
  const gateway = createIngestGatewayApp({ storage, asyncReplayPersist });

  // Optional proactive background alert monitor for standalone ingest-gateway deployments
  let alertTimer: ReturnType<typeof setInterval> | null = null;
  const monitorEnabled =
    process.env.ALERT_MONITOR_ENABLED === '1' || storage.alerts.isWebhookConfigured();
  if (monitorEnabled) {
    const parsedInterval = Number(process.env.ALERT_CHECK_INTERVAL_MS ?? 60_000);
    const intervalMs = Number.isFinite(parsedInterval) ? Math.max(15_000, parsedInterval) : 60_000;
    alertTimer = setInterval(() => {
      void (async () => {
        try {
          const [depHealth, queueHealth] = await Promise.all([
            storage.checkHealth(),
            storage.redisQueue
              ? storage.redisQueue.getQueueHealth().catch(() => null)
              : storage.queue.getQueueHealth
                ? storage.queue.getQueueHealth().catch(() => null)
                : Promise.resolve(null),
          ]);
          const alerts = evaluateOperationalAlerts({
            service: 'ingest-gateway',
            runtime: storage.metrics.getNodeRuntimeSnapshot(),
            dependencies: depHealth.dependencies,
            pgPool: storage.controlPlane.getPoolStats ? storage.controlPlane.getPoolStats() : null,
            queue: queueHealth,
            projectSignals: gateway.getProjectAlertSignals(),
          });
          await storage.alerts.notify(alerts);
        } catch (err) {
          logger.warn('Standalone gateway alert evaluation cycle failed', { err });
        }
      })();
    }, intervalMs);
    alertTimer.unref();
  }

  const hostname = process.env.HOST ?? '::';
  const server = serve({ fetch: gateway.app.fetch, port, hostname }, (info) => {
    logger.info('ingest-gateway started', {
      hostname,
      port: info.port,
      queue_mode: storage.queue.mode,
      alert_monitor: monitorEnabled,
    });
  });

  let shuttingDown = false;
  const drainDelayMs = Number(
    process.env.SHUTDOWN_DRAIN_DELAY_MS ??
      (process.env.NODE_ENV === 'production' && process.env.DEPLOY_MODE !== 'serverless' ? 3_000 : 0)
  );
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    gateway.setDraining(true);
    if (alertTimer) {
      clearInterval(alertTimer);
      alertTimer = null;
    }
    logger.info('ingest-gateway shutting down gracefully', {
      signal,
      drain_delay_ms: drainDelayMs,
    });

    const forceTimer = setTimeout(() => {
      logger.error('ingest-gateway forced shutdown after timeout');
      process.exit(1);
    }, Math.max(10_000, drainDelayMs + 10_000));
    forceTimer.unref();

    // Allow Kubernetes / load balancers to observe /readyz 503 and stop sending new traffic before close
    if (drainDelayMs > 0) {
      await new Promise((r) => setTimeout(r, drainDelayMs));
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await gateway.flushPendingWork();
    await storage.close();
    clearTimeout(forceTimer);
    logger.info('ingest-gateway stopped cleanly');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[ingest-gateway] fatal startup error:', err);
  process.exit(1);
});

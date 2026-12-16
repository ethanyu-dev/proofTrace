import { serve } from '@hono/node-server';
import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT ?? 4001);
  const storage = await createStorageFromEnv({
    SERVICE_NAME: 'ingest-gateway',
    ...process.env,
  });
  const logger = storage.logger.child('ingest-gateway');
  const gateway = createIngestGatewayApp({ storage });

  const hostname = process.env.HOST ?? '::';
  const server = serve({ fetch: gateway.app.fetch, port, hostname }, (info) => {
    logger.info('ingest-gateway started', {
      hostname,
      port: info.port,
      queue_mode: storage.queue.mode,
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    gateway.setDraining(true);
    logger.info('ingest-gateway shutting down gracefully', { signal });

    const forceTimer = setTimeout(() => {
      logger.error('ingest-gateway forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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

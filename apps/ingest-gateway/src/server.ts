import { serve } from '@hono/node-server';
import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT ?? 4001);
  const storage = await createStorageFromEnv(process.env);
  const { app } = createIngestGatewayApp({ storage });

  const hostname = process.env.HOST ?? '::';
  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log(
      `[ingest-gateway] listening on http://[${hostname}]:${info.port} (queue=${storage.queue.mode})`
    );
  });

  const shutdown = async () => {
    console.log('[ingest-gateway] shutting down gracefully...');
    server.close();
    await storage.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[ingest-gateway] fatal startup error:', err);
  process.exit(1);
});

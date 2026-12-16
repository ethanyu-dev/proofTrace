import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createStorageFromEnv } from '@behavior-infra/storage';
import { createIngestGatewayApp } from '@behavior-infra/ingest-gateway';
import { createConsoleApiApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const unifiedMode = process.env.UNIFIED_MODE !== '0';
  const enableDemoApi = process.env.ENABLE_DEMO_API === '1';

  const storage = await createStorageFromEnv(process.env);
  const rootApp = new Hono();

  const consoleApp = createConsoleApiApp({ storage, enableDemoApi });
  if (unifiedMode) {
    const { app: ingestApp } = createIngestGatewayApp({ storage });
    rootApp.route('/', ingestApp);
  }
  rootApp.route('/', consoleApp);

  const server = serve({ fetch: rootApp.fetch, port }, (info) => {
    console.log(
      `[console-api] listening on http://localhost:${info.port} (unified=${unifiedMode}, demoApi=${enableDemoApi}, queue=${storage.queue.mode})`
    );
  });

  const shutdown = async () => {
    console.log('[console-api] shutting down...');
    server.close();
    await storage.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[console-api] fatal startup error:', err);
  process.exit(1);
});

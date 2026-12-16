import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from './app.js';
import { parseAuthOptionsFromEnv } from './auth.js';

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const unifiedMode = process.env.UNIFIED_MODE !== '0';
  const enableDemoApi = process.env.ENABLE_DEMO_API === '1';

  const authOptions = parseAuthOptionsFromEnv(process.env);
  const storage = await createStorageFromEnv(process.env);
  const rootApp = new Hono();

  let invalidateProjectCache: ((apiKey?: string) => void) | undefined;
  if (unifiedMode) {
    const gateway = createIngestGatewayApp({ storage });
    invalidateProjectCache = gateway.invalidateProjectCache;
    rootApp.route('/', gateway.app);
  }
  const consoleApp = createConsoleApiApp({
    storage,
    enableDemoApi,
    auth: authOptions,
    onProjectMutated: invalidateProjectCache,
  });
  rootApp.route('/', consoleApp);

  const hostname = process.env.HOST ?? '::';
  const server = serve({ fetch: rootApp.fetch, port, hostname }, (info) => {
    console.log(
      `[console-api] listening on http://[${hostname}]:${info.port} (unified=${unifiedMode}, demoApi=${enableDemoApi}, queue=${storage.queue.mode})`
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

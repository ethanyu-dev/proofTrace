import { Hono } from 'hono';
import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from './app.js';
import { parseAuthOptionsFromEnv } from './auth.js';

let appPromise: Promise<Hono> | null = null;

function getApp(): Promise<Hono> {
  if (!appPromise) {
    appPromise = (async () => {
      const authOptions = parseAuthOptionsFromEnv(process.env);
      const storage = await createStorageFromEnv({
        SERVICE_NAME: 'prooftrace-vercel',
        ...process.env,
        DEPLOY_MODE: 'serverless',
        QUEUE_DRIVER: process.env.QUEUE_DRIVER ?? 'direct',
      });
      const rootApp = new Hono();
      const gateway = createIngestGatewayApp({
        storage,
        disableHealthRoutes: true,
      });
      const consoleApp = createConsoleApiApp({
        storage,
        auth: authOptions,
        onProjectMutated: gateway.invalidateProjectCache,
        getGatewayAlertSignals: gateway.getProjectAlertSignals,
        disableMetricsRoute: true,
      });
      rootApp.route('/', gateway.app);
      rootApp.route('/', consoleApp);
      return rootApp;
    })().catch((err) => {
      // Never poison cold-start promise cache on transient startup failure
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

const fetchHandler = async (
  req: Request,
  env?: unknown,
  executionCtx?: { waitUntil: (promise: Promise<unknown>) => void }
): Promise<Response> => {
  const app = await getApp();
  return app.fetch(req, env as Record<string, unknown> | undefined, executionCtx as never);
};

export const GET = fetchHandler;
export const POST = fetchHandler;
export const PUT = fetchHandler;
export const PATCH = fetchHandler;
export const DELETE = fetchHandler;
export const OPTIONS = fetchHandler;

export default {
  fetch: fetchHandler,
};

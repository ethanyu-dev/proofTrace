import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from './app.js';
import type { Hono } from 'hono';

let appPromise: Promise<Hono> | null = null;

function getApp(): Promise<Hono> {
  if (!appPromise) {
    appPromise = createStorageFromEnv({
      ...process.env,
      DEPLOY_MODE: 'serverless',
      QUEUE_DRIVER: process.env.QUEUE_DRIVER ?? 'direct',
    })
      .then((storage) => createIngestGatewayApp({ storage }).app)
      .catch((err) => {
        // Never cache rejected cold-start initialization promises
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
export const OPTIONS = fetchHandler;

export default {
  fetch: fetchHandler,
};

import { createStorageFromEnv } from '@behavior-infra/storage';
import { createIngestGatewayApp } from './app.js';
import type { Hono } from 'hono';

let appPromise: Promise<Hono> | null = null;

function getApp(): Promise<Hono> {
  if (!appPromise) {
    appPromise = createStorageFromEnv({
      ...process.env,
      DEPLOY_MODE: 'serverless',
      QUEUE_DRIVER: process.env.QUEUE_DRIVER ?? 'direct',
    }).then((storage) => createIngestGatewayApp({ storage }).app);
  }
  return appPromise;
}

const fetchHandler = async (req: Request): Promise<Response> => {
  const app = await getApp();
  return app.fetch(req);
};

export const GET = fetchHandler;
export const POST = fetchHandler;
export const OPTIONS = fetchHandler;

export default {
  fetch: fetchHandler,
};

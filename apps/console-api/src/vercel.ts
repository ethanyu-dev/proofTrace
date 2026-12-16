import { Hono } from 'hono';
import { createStorageFromEnv } from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from './app.js';

let appPromise: Promise<Hono> | null = null;

function getApp(): Promise<Hono> {
  if (!appPromise) {
    appPromise = createStorageFromEnv({
      ...process.env,
      DEPLOY_MODE: 'serverless',
      QUEUE_DRIVER: process.env.QUEUE_DRIVER ?? 'direct',
    }).then((storage) => {
      const rootApp = new Hono();
      const { app: ingestApp } = createIngestGatewayApp({ storage });
      const consoleApp = createConsoleApiApp({ storage });
      rootApp.route('/', ingestApp);
      rootApp.route('/', consoleApp);
      return rootApp;
    });
  }
  return appPromise;
}

const fetchHandler = async (req: Request): Promise<Response> => {
  const app = await getApp();
  return app.fetch(req);
};

export const GET = fetchHandler;
export const POST = fetchHandler;
export const PUT = fetchHandler;
export const DELETE = fetchHandler;
export const OPTIONS = fetchHandler;

export default {
  fetch: fetchHandler,
};

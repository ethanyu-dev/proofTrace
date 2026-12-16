import path from 'node:path';
import type {
  AnalyticsStore,
  ControlPlaneStore,
  IngestQueueAdapter,
  ReplayBlobStore,
} from './interfaces.js';
import { ClickHouseAnalyticsStore } from './adapters/clickhouse.js';
import { PostgresControlPlaneStore } from './adapters/postgres.js';
import { S3ReplayBlobStore } from './adapters/s3-blob.js';
import { RedisStreamQueueAdapter } from './adapters/redis-queue.js';
import { DirectAsyncQueueAdapter } from './adapters/direct-queue.js';
import { SqliteUnifiedStore } from './adapters/sqlite-store.js';
import { LocalFsReplayBlobStore } from './adapters/local-blob.js';

export interface StorageRuntime {
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  blobs: ReplayBlobStore;
  queue: IngestQueueAdapter;
  redisQueue?: RedisStreamQueueAdapter;
  close(): Promise<void>;
}

/**
 * Environment-driven storage factory supporting:
 * - Vercel Serverless: STORAGE_DRIVER=clickhouse + QUEUE_DRIVER=direct (async_insert=1) + BLOB_DRIVER=s3
 * - Railway / K8s:     STORAGE_DRIVER=clickhouse + QUEUE_DRIVER=redis  + BLOB_DRIVER=s3
 * - Local Zero-Dep:    STORAGE_DRIVER=sqlite     + QUEUE_DRIVER=direct + BLOB_DRIVER=local (default)
 */
export async function createStorageFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<StorageRuntime> {
  const storageDriver = env.STORAGE_DRIVER ?? (env.CLICKHOUSE_URL ? 'clickhouse' : 'sqlite');
  const blobDriver = env.BLOB_DRIVER ?? (env.S3_ENDPOINT ? 's3' : 'local');
  const queueDriver = env.QUEUE_DRIVER ?? (env.REDIS_URL ? 'redis' : 'direct');
  const deployMode = env.DEPLOY_MODE ?? (env.VERCEL ? 'serverless' : 'container');
  const dataDir = env.LOCAL_DATA_DIR ?? path.resolve(process.cwd(), '.data');

  let analytics: AnalyticsStore;
  let controlPlane: ControlPlaneStore;
  let sharedSqlite: SqliteUnifiedStore | null = null;

  if (storageDriver === 'clickhouse') {
    const chUrl = env.CLICKHOUSE_URL;
    if (!chUrl) throw new Error('CLICKHOUSE_URL is required when STORAGE_DRIVER=clickhouse');

    analytics = new ClickHouseAnalyticsStore({
      url: chUrl,
      username: env.CLICKHOUSE_USER ?? 'default',
      password: env.CLICKHOUSE_PASSWORD ?? '',
      database: env.CLICKHOUSE_DATABASE ?? 'default',
      defaultAsyncInsert: deployMode === 'serverless' || env.CLICKHOUSE_ASYNC_INSERT === '1',
      asyncInsertBusyTimeoutMs: Number(env.CLICKHOUSE_ASYNC_TIMEOUT_MS ?? 2000),
    });

    if (env.DATABASE_URL) {
      controlPlane = new PostgresControlPlaneStore(env.DATABASE_URL, {
        seedDemoProject: env.SEED_DEMO_PROJECT !== '0',
      });
    } else {
      sharedSqlite = new SqliteUnifiedStore({
        dbPath: path.join(dataDir, 'control-plane.sqlite'),
      });
      controlPlane = sharedSqlite;
    }
  } else {
    sharedSqlite = new SqliteUnifiedStore({
      dbPath: env.SQLITE_PATH ?? path.join(dataDir, 'prooftrace.sqlite'),
      seedDemoProject: env.SEED_DEMO_PROJECT !== '0',
    });
    analytics = sharedSqlite;
    controlPlane = sharedSqlite;
  }

  let blobs: ReplayBlobStore;
  if (blobDriver === 's3') {
    if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      throw new Error(
        'S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required when BLOB_DRIVER=s3'
      );
    }
    blobs = new S3ReplayBlobStore({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION ?? 'auto',
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== '0',
    });
  } else {
    blobs = new LocalFsReplayBlobStore(path.join(dataDir, 'replays'));
  }

  let queue: IngestQueueAdapter;
  let redisQueue: RedisStreamQueueAdapter | undefined;

  if (queueDriver === 'redis') {
    if (!env.REDIS_URL) throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis');
    redisQueue = new RedisStreamQueueAdapter({
      redisUrl: env.REDIS_URL,
      streamKey: env.REDIS_STREAM_KEY ?? 'prooftrace:ingest:events',
      consumerGroup: env.REDIS_CONSUMER_GROUP ?? 'prooftrace-workers',
    });
    queue = redisQueue;
  } else {
    queue = new DirectAsyncQueueAdapter(
      analytics,
      controlPlane,
      deployMode === 'serverless' || env.CLICKHOUSE_ASYNC_INSERT === '1'
    );
  }

  async function initWithRetry(label: string, fn: () => Promise<void>): Promise<void> {
    const maxAttempts = Number(env.STORAGE_INIT_RETRIES ?? 12);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fn();
        return;
      } catch (err) {
        if (attempt === maxAttempts) throw err;
        const delayMs = Math.min(5000, attempt * 1000);
        console.warn(
          `[storage] ${label} init attempt ${attempt}/${maxAttempts} failed, retrying in ${delayMs}ms:`,
          err instanceof Error ? err.message : String(err)
        );
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  const isSeparateControlPlane = (controlPlane as unknown) !== (analytics as unknown);
  await initWithRetry('analytics', () => analytics.init());
  if (isSeparateControlPlane) {
    await initWithRetry('controlPlane', () => controlPlane.init());
  }
  await initWithRetry('blobs', () => blobs.init());

  return {
    analytics,
    controlPlane,
    blobs,
    queue,
    redisQueue,
    async close() {
      await queue.close();
      await analytics.close();
      if (isSeparateControlPlane) {
        await controlPlane.close();
      }
    },
  };
}

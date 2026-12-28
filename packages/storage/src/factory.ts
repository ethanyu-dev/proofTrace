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
import {
  AlertDispatcher,
  MetricsRegistry,
  StructuredLogger,
  parseLogLevel,
  type DependencyHealth,
} from './observability/index.js';

export interface StorageRuntime {
  storageDriver: 'clickhouse' | 'sqlite';
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  blobs: ReplayBlobStore;
  queue: IngestQueueAdapter;
  redisQueue?: RedisStreamQueueAdapter;
  metrics: MetricsRegistry;
  logger: StructuredLogger;
  alerts: AlertDispatcher;
  checkHealth(): Promise<{ ok: boolean; dependencies: Record<string, DependencyHealth> }>;
  close(): Promise<void>;
}

export class DisabledReplayBlobStore implements ReplayBlobStore {
  async init(): Promise<void> {
    // No-op: blob storage is explicitly disabled for services that do not handle replay/sourcemap blobs.
  }

  async putChunk(): Promise<void> {
    throw new Error('Replay blob storage is disabled (BLOB_DRIVER=none) for this service');
  }

  async getChunk(): Promise<Uint8Array | null> {
    throw new Error('Replay blob storage is disabled (BLOB_DRIVER=none) for this service');
  }

  async deleteChunks(): Promise<void> {
    throw new Error('Replay blob storage is disabled (BLOB_DRIVER=none) for this service');
  }
}

const NON_RETRYABLE_INIT_ERRNO_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR']);

export function isNonRetryableInitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && NON_RETRYABLE_INIT_ERRNO_CODES.has(code);
}

/**
 * Environment-driven storage factory supporting:
 * - Vercel Serverless: STORAGE_DRIVER=clickhouse + QUEUE_DRIVER=direct (async_insert=1) + BLOB_DRIVER=s3
 * - Railway / K8s:     STORAGE_DRIVER=clickhouse + QUEUE_DRIVER=redis  + BLOB_DRIVER=s3 (or none for ingest-worker)
 * - Local Zero-Dep:    STORAGE_DRIVER=sqlite     + QUEUE_DRIVER=direct + BLOB_DRIVER=local (default)
 */
export async function createStorageFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<StorageRuntime> {
  const storageDriver = env.STORAGE_DRIVER ?? (env.CLICKHOUSE_URL ? 'clickhouse' : 'sqlite');
  const blobDriver = (env.BLOB_DRIVER ?? (env.S3_ENDPOINT ? 's3' : 'local')).trim().toLowerCase();
  const queueDriver = env.QUEUE_DRIVER ?? (env.REDIS_URL ? 'redis' : 'direct');
  const deployMode = env.DEPLOY_MODE ?? (env.VERCEL ? 'serverless' : 'container');
  const dataDir = env.LOCAL_DATA_DIR ?? path.resolve(process.cwd(), '.data');

  const logger = new StructuredLogger({
    service: env.SERVICE_NAME?.trim() || 'prooftrace',
    level: parseLogLevel(env.LOG_LEVEL, env),
    stderrOnly: env.PROOFTRACE_LOG_TO_STDERR === '1',
  });
  const metrics = new MetricsRegistry();
  metrics.enableNodeRuntimeMetrics();
  const parseOptionalInt = (raw: string | undefined, fallback: number, min = 0): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(min, Math.floor(parsed)) : fallback;
  };
  const alerts = new AlertDispatcher({
    logger: logger.child('alerts'),
    feishuWebhookUrl: env.PROOFTRACE_ALERT_FEISHU_WEBHOOK,
    feishuWebhookSecret: env.PROOFTRACE_ALERT_FEISHU_SECRET,
    cooldownMs: parseOptionalInt(env.ALERT_COOLDOWN_MS, 5 * 60_000, 0),
    minConsecutiveByCode: {
      EVENT_LOOP_LAG_HIGH: parseOptionalInt(env.ALERT_EVENTLOOP_CONSECUTIVE, 2, 1),
      DEPENDENCY_UNHEALTHY: parseOptionalInt(env.ALERT_DEPENDENCY_CONSECUTIVE, 2, 1),
    },
  });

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
      replayMetaAsyncInsert: env.CLICKHOUSE_REPLAY_META_SYNC !== '1',
      replayMetaAsyncTimeoutMs:
        env.CLICKHOUSE_REPLAY_ASYNC_TIMEOUT_MS && env.CLICKHOUSE_REPLAY_ASYNC_TIMEOUT_MS.trim() !== ''
          ? Number(env.CLICKHOUSE_REPLAY_ASYNC_TIMEOUT_MS)
          : 10_000,
      queryTimeoutSec: Number(env.CH_QUERY_TIMEOUT_SEC ?? 15),
      maxRowsToRead: env.CH_MAX_ROWS_TO_READ ?? '20000000',
      maxMemoryUsage: env.CH_MAX_MEMORY_USAGE ?? '2000000000',
      maxThreads: parseOptionalInt(env.CH_MAX_THREADS ?? env.CLICKHOUSE_MAX_THREADS, 4, 0),
      analyticsMaxRows: Number(env.CH_ANALYTICS_MAX_ROWS ?? 200_000),
      analyticsCacheTtlMs:
        env.CH_ANALYTICS_CACHE_TTL_MS !== undefined && env.CH_ANALYTICS_CACHE_TTL_MS.trim() !== ''
          ? Number(env.CH_ANALYTICS_CACHE_TTL_MS)
          : 30_000,
      slowQueryMs: Number(env.SLOW_QUERY_MS ?? 1000),
      metrics,
      logger: logger.child('clickhouse'),
    });

    if (env.DATABASE_URL) {
      const parsedPgSlowQuery = Number(env.SLOW_QUERY_MS);
      controlPlane = new PostgresControlPlaneStore(env.DATABASE_URL, {
        seedDemoProject: env.SEED_DEMO_PROJECT !== '0',
        maxConnections: Number(env.PG_POOL_MAX ?? (deployMode === 'serverless' ? 3 : 20)),
        statementTimeoutMs: Number(env.PG_STATEMENT_TIMEOUT_MS ?? 10_000),
        slowQueryMs:
          env.SLOW_QUERY_MS && env.SLOW_QUERY_MS.trim() !== '' && Number.isFinite(parsedPgSlowQuery)
            ? parsedPgSlowQuery
            : 500,
        metrics,
        logger: logger.child('postgres'),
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
      timeoutMs: parseOptionalInt(env.S3_TIMEOUT_MS, 15_000, 100),
      pingTimeoutMs: parseOptionalInt(env.S3_PING_TIMEOUT_MS, 4_000, 100),
      pingMaxRetries: parseOptionalInt(env.S3_PING_MAX_RETRIES, 1, 0),
      maxRetries: parseOptionalInt(env.S3_MAX_RETRIES, 2, 0),
      deleteConcurrency: parseOptionalInt(env.S3_DELETE_CONCURRENCY, 8, 1),
      metrics,
      logger: logger.child('s3'),
    });
  } else if (blobDriver === 'none' || blobDriver === 'disabled') {
    blobs = new DisabledReplayBlobStore();
  } else if (blobDriver === 'local') {
    blobs = new LocalFsReplayBlobStore(path.join(dataDir, 'replays'));
  } else {
    throw new Error(
      `Unsupported BLOB_DRIVER "${env.BLOB_DRIVER}". Expected one of: s3, local, none`
    );
  }

  let queue: IngestQueueAdapter;
  let redisQueue: RedisStreamQueueAdapter | undefined;

  if (env.REDIS_URL) {
    const parsedMaxDlqBytes = Number(env.REDIS_MAX_DLQ_PAYLOAD_BYTES);
    redisQueue = new RedisStreamQueueAdapter({
      redisUrl: env.REDIS_URL,
      streamKey: env.REDIS_STREAM_KEY ?? 'prooftrace:ingest:events',
      dlqStreamKey: env.REDIS_DLQ_STREAM_KEY,
      consumerGroup: env.REDIS_CONSUMER_GROUP ?? 'prooftrace-workers',
      maxStreamLen: Number(env.REDIS_MAX_STREAM_LEN ?? 1_000_000),
      maxDlqPayloadBytes:
        env.REDIS_MAX_DLQ_PAYLOAD_BYTES &&
        env.REDIS_MAX_DLQ_PAYLOAD_BYTES.trim() !== '' &&
        Number.isFinite(parsedMaxDlqBytes)
          ? parsedMaxDlqBytes
          : undefined,
      metrics,
      logger: logger.child('redis'),
    });
    alerts.setDistributedLock(redisQueue);
  }

  if (queueDriver === 'redis') {
    if (!redisQueue) throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis');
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
        if (attempt === maxAttempts || isNonRetryableInitError(err)) throw err;
        const delayMs = Math.min(5000, attempt * 1000);
        logger.warn(`storage init retry`, {
          component: label,
          attempt,
          max_attempts: maxAttempts,
          retry_in_ms: delayMs,
          err,
        });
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

  async function checkHealth(): Promise<{
    ok: boolean;
    dependencies: Record<string, DependencyHealth>;
  }> {
    const probes: Array<Promise<[string, DependencyHealth]>> = [];
    if (analytics.ping) {
      probes.push(analytics.ping().then((h) => [storageDriver, h]));
    }
    if (isSeparateControlPlane && controlPlane.ping) {
      probes.push(controlPlane.ping().then((h) => ['control_plane', h]));
    }
    if (redisQueue) {
      probes.push(redisQueue.ping().then((h) => ['redis', h]));
    } else if (queue.mode === 'redis_stream' && queue.ping) {
      probes.push(queue.ping().then((h) => ['redis', h]));
    }
    if (blobs.ping) {
      probes.push(blobs.ping().then((h) => [`blobs_${blobDriver}`, h]));
    }
    const results = await Promise.all(probes);
    const dependencies: Record<string, DependencyHealth> = {};
    let ok = true;
    for (const [name, status] of results) {
      dependencies[name] = status;
      if (!status.ok) ok = false;
    }
    return { ok, dependencies };
  }

  return {
    storageDriver: storageDriver === 'clickhouse' ? 'clickhouse' : 'sqlite',
    analytics,
    controlPlane,
    blobs,
    queue,
    redisQueue,
    metrics,
    logger,
    alerts,
    checkHealth,
    async close() {
      metrics.close();
      await queue.close();
      if (redisQueue && redisQueue !== queue) {
        await redisQueue.close();
      }
      await analytics.close();
      if (isSeparateControlPlane) {
        await controlPlane.close();
      }
    },
  };
}

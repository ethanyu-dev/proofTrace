import { createStorageFromEnv } from '@behavior-infra/storage';
import { RedisIngestWorker } from './worker.js';

async function main() {
  const storage = await createStorageFromEnv({
    ...process.env,
    QUEUE_DRIVER: 'redis',
  });

  if (!storage.redisQueue) {
    throw new Error('REDIS_URL must be configured to run ingest-worker');
  }

  const worker = new RedisIngestWorker({
    redisQueue: storage.redisQueue,
    analytics: storage.analytics,
    controlPlane: storage.controlPlane,
    batchFlushSize: Number(process.env.BATCH_FLUSH_SIZE ?? 2000),
    batchFlushMs: Number(process.env.BATCH_FLUSH_MS ?? 1500),
  });

  const shutdown = async () => {
    console.log('[ingest-worker] received shutdown signal, flushing pending batch...');
    worker.stop();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log('[ingest-worker] started Redis Streams consumer loop');
  await worker.start();
  await storage.close();
  console.log('[ingest-worker] stopped cleanly');
}

main().catch((err) => {
  console.error('[ingest-worker] fatal error:', err);
  process.exit(1);
});

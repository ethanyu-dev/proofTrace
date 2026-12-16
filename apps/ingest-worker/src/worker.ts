import os from 'node:os';
import type {
  EventSchemaEntry,
  IdentityMapping,
  NormalizedEvent,
} from '@behavior-infra/protocol';
import type {
  AnalyticsStore,
  ControlPlaneStore,
  RedisStreamQueueAdapter,
} from '@behavior-infra/storage';

export interface IngestWorkerOptions {
  redisQueue: RedisStreamQueueAdapter;
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  consumerName?: string;
  batchFlushSize?: number; // default 2000 events
  batchFlushMs?: number; // default 1500 ms
  readCount?: number; // default 100 stream messages per XREADGROUP
  blockMs?: number; // default 1000 ms
}

/**
 * Container / Kubernetes Redis Streams batch consumer.
 * Accumulates incoming event envelopes into ClickHouse-optimal batches (2000 rows or 1.5s),
 * deduplicates identity mappings & schema updates, and XACKs only after durable persistence.
 */
export class RedisIngestWorker {
  private readonly consumerName: string;
  private readonly batchFlushSize: number;
  private readonly batchFlushMs: number;
  private readonly readCount: number;
  private readonly blockMs: number;

  private running = false;
  private pendingIds: string[] = [];
  private pendingEvents: NormalizedEvent[] = [];
  private pendingIdentities = new Map<string, IdentityMapping>();
  private pendingSchemas = new Map<string, EventSchemaEntry>();
  private lastFlushTs = Date.now();

  public processedEventsTotal = 0;
  public flushedBatchesTotal = 0;

  constructor(private readonly opts: IngestWorkerOptions) {
    this.consumerName = opts.consumerName ?? `worker-${os.hostname()}-${process.pid}`;
    this.batchFlushSize = opts.batchFlushSize ?? 2000;
    this.batchFlushMs = opts.batchFlushMs ?? 1500;
    this.readCount = opts.readCount ?? 100;
    this.blockMs = opts.blockMs ?? 1000;
  }

  async init(): Promise<void> {
    await this.opts.redisQueue.ensureConsumerGroup();
  }

  /**
   * Executes one poll + conditional flush cycle (useful for deterministic testing and main loop).
   */
  async tick(forceFlush = false): Promise<number> {
    const messages = await this.opts.redisQueue.readBatch(
      this.consumerName,
      this.readCount,
      this.blockMs
    );

    for (const msg of messages) {
      this.pendingIds.push(msg.id);
      for (const ev of msg.batch.events) {
        this.pendingEvents.push(ev);
      }
      for (const idm of msg.batch.identities) {
        this.pendingIdentities.set(`${idm.project_id}:${idm.anonymous_id}`, idm);
      }
      for (const sc of msg.batch.schemas) {
        this.pendingSchemas.set(`${sc.project_id}:${sc.event_name}:${sc.prop_key}`, sc);
      }
    }

    const shouldFlush =
      this.pendingIds.length > 0 &&
      (forceFlush ||
        this.pendingEvents.length >= this.batchFlushSize ||
        Date.now() - this.lastFlushTs >= this.batchFlushMs);

    if (shouldFlush) {
      return this.flushPending();
    }
    return 0;
  }

  async flushPending(): Promise<number> {
    if (this.pendingIds.length === 0) return 0;

    const ids = this.pendingIds.splice(0);
    const events = this.pendingEvents.splice(0);
    const identities = Array.from(this.pendingIdentities.values());
    const schemas = Array.from(this.pendingSchemas.values());
    this.pendingIdentities.clear();
    this.pendingSchemas.clear();
    this.lastFlushTs = Date.now();

    if (events.length > 0) {
      await this.opts.analytics.insertEvents(events, { asyncInsert: false });
    }
    if (identities.length > 0) {
      await this.opts.analytics.upsertIdentityMappings(identities);
    }
    if (schemas.length > 0) {
      await this.opts.controlPlane.upsertEventSchemas(schemas);
    }

    await this.opts.redisQueue.ack(ids);
    this.processedEventsTotal += events.length;
    this.flushedBatchesTotal += 1;
    return events.length;
  }

  async start(): Promise<void> {
    await this.init();
    this.running = true;
    while (this.running) {
      try {
        await this.tick(false);
      } catch (err) {
        console.error('[ingest-worker] batch cycle error:', err);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    // Drain any in-flight accumulated records before exiting
    await this.flushPending();
  }

  stop(): void {
    this.running = false;
  }
}

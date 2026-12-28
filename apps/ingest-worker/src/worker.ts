import crypto from 'node:crypto';
import os from 'node:os';
import type {
  EventSchemaEntry,
  IdentityMapping,
  NormalizedEvent,
} from '@prooftrace/protocol';
import {
  DEFAULT_BATCH_SIZE_BUCKETS,
  DEFAULT_LAG_BUCKETS_SEC,
  DEFAULT_QUERY_BUCKETS_SEC,
  MetricsRegistry,
  StructuredLogger,
  evaluateOperationalAlerts,
  extractErrorIssueUpsertsFromEvents,
  extractSecurityIncidentUpsertsFromEvents,
  type AlertDispatcher,
  type AnalyticsStore,
  type ControlPlaneStore,
  type CounterMetric,
  type DependencyHealth,
  type GaugeMetric,
  type HistogramMetric,
  type QueueHealthStats,
  type RedisStreamQueueAdapter,
} from '@prooftrace/storage';

export interface IngestWorkerOptions {
  redisQueue: RedisStreamQueueAdapter;
  analytics: AnalyticsStore;
  controlPlane: ControlPlaneStore;
  checkHealth?: () => Promise<{ ok: boolean; dependencies: Record<string, DependencyHealth> }>;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
  alerts?: AlertDispatcher;
  consumerName?: string;
  batchFlushSize?: number; // default 2000 events
  batchFlushMs?: number; // default 15000 ms
  readCount?: number; // default 100 stream messages per XREADGROUP
  blockMs?: number; // default 1000 ms
  reclaimIdleMs?: number; // default 30_000 ms
  reclaimIntervalMs?: number; // default 15_000 ms
  healthPollIntervalMs?: number; // default 10_000 ms
  alertCheckIntervalMs?: number; // default 60_000 ms (matches gateway / console-api)
  consumerPruneIntervalMs?: number; // default 3_600_000 ms
  maxDeliveries?: number; // default 5 retries before DLQ
  schemaDedupeTtlMs?: number; // default 10 min
  identityDedupeTtlMs?: number; // default 30 min
}

export interface WorkerStatusSnapshot {
  consumer_name: string;
  running: boolean;
  draining: boolean;
  last_tick_age_ms: number;
  consecutive_errors: number;
  processed_events_total: number;
  flushed_batches_total: number;
  reclaimed_messages_total: number;
  dlq_messages_total: number;
  buffered_events: number;
  queue: QueueHealthStats | null;
}

const MAX_SCHEMA_DEDUPE_ENTRIES = 50_000;
const MAX_IDENTITY_DEDUPE_ENTRIES = 50_000;

/**
 * Container / Kubernetes Redis Streams batch consumer.
 * Accumulates incoming event envelopes into ClickHouse-optimal batches (2000 rows or 1.5s),
 * deduplicates identity mappings & schema updates, recovers stuck PEL entries via XAUTOCLAIM,
 * routes poison-pill messages to a Dead-Letter Stream, and exposes full Prometheus & lag telemetry.
 */
export class RedisIngestWorker {
  private readonly consumerName: string;
  private readonly batchFlushSize: number;
  private readonly batchFlushMs: number;
  private readonly readCount: number;
  private readonly blockMs: number;
  private readonly reclaimIdleMs: number;
  private readonly reclaimIntervalMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly alertCheckIntervalMs: number;
  private readonly consumerPruneIntervalMs: number;
  private readonly maxDeliveries: number;
  private readonly schemaDedupeTtlMs: number;
  private readonly identityDedupeTtlMs: number;

  public readonly metrics: MetricsRegistry;
  private readonly logger: StructuredLogger;
  private readonly alerts?: AlertDispatcher;

  private running = false;
  private draining = false;
  private pendingMessages: Array<{
    id: string;
    batch: { events: NormalizedEvent[]; identities: IdentityMapping[]; schemas: EventSchemaEntry[] };
  }> = [];
  private pendingIds: string[] = [];
  private pendingEvents: NormalizedEvent[] = [];
  private pendingIdentities = new Map<string, IdentityMapping>();
  private pendingSchemas = new Map<string, EventSchemaEntry>();
  private seenSchemaAt = new Map<string, number>();
  private seenIdentityByAnon = new Map<string, { canonicalUserId: string; ts: number }>();
  private seenIssueAt = new Map<string, number>();
  private seenSecurityIncidentAt = new Map<string, number>();
  private readonly issueDedupeTtlMs = 60_000;

  private lastFlushTs = Date.now();
  private lastTickTs = Date.now();
  private lastReclaimTs = 0;
  private lastHealthPollTs = 0;
  private lastAlertCheckTs = 0;
  private lastConsumerPruneTs = 0;
  private lastQueueHealth: QueueHealthStats | null = null;

  public processedEventsTotal = 0;
  public flushedBatchesTotal = 0;
  public reclaimedMessagesTotal = 0;
  public dlqMessagesTotal = 0;
  public consecutiveErrors = 0;
  private consecutiveFlushErrors = 0;
  private consecutiveReadErrors = 0;
  private unsubTickAgeMetric?: () => void;

  // Prometheus metric handles
  private readonly cEventsProcessed: CounterMetric;
  private readonly cProjectEventsProcessed: CounterMetric;
  private readonly cBatchesFlushed: CounterMetric;
  private readonly cFlushErrors: CounterMetric;
  private readonly cReclaimed: CounterMetric;
  private readonly cDlq: CounterMetric;
  private readonly hFlushDuration: HistogramMetric;
  private readonly hBatchRows: HistogramMetric;
  private readonly hE2eLag: HistogramMetric;
  private readonly gConsecutiveErrors: GaugeMetric;
  private readonly gLastFlushTs: GaugeMetric;
  private readonly gLastTickAgeSec: GaugeMetric;
  private readonly gBufferedEvents: GaugeMetric;
  private readonly gStreamLength: GaugeMetric;
  private readonly gConsumerLag: GaugeMetric;
  private readonly gPendingCount: GaugeMetric;
  private readonly gDlqLength: GaugeMetric;
  private readonly gConsumers: GaugeMetric;

  constructor(private readonly opts: IngestWorkerOptions) {
    const replicaToken =
      process.env.RAILWAY_REPLICA_ID?.trim().slice(0, 8) || os.hostname() || 'host';
    const uniqueSuffix = crypto.randomBytes(3).toString('hex');
    this.consumerName =
      opts.consumerName ?? `worker-${replicaToken}-${process.pid}-${uniqueSuffix}`;
    this.batchFlushSize = opts.batchFlushSize ?? 2000;
    this.batchFlushMs = opts.batchFlushMs ?? 15_000;
    this.readCount = opts.readCount ?? 100;
    this.blockMs = opts.blockMs ?? 1000;
    this.reclaimIdleMs = opts.reclaimIdleMs ?? 30_000;
    this.reclaimIntervalMs = opts.reclaimIntervalMs ?? 15_000;
    this.healthPollIntervalMs = opts.healthPollIntervalMs ?? 10_000;
    this.alertCheckIntervalMs = opts.alertCheckIntervalMs ?? 60_000;
    this.consumerPruneIntervalMs = opts.consumerPruneIntervalMs ?? 3_600_000;
    this.maxDeliveries = opts.maxDeliveries ?? 5;
    this.schemaDedupeTtlMs = opts.schemaDedupeTtlMs ?? 10 * 60_000;
    this.identityDedupeTtlMs = opts.identityDedupeTtlMs ?? 30 * 60_000;

    this.metrics = opts.metrics ?? new MetricsRegistry();
    this.logger = opts.logger ?? new StructuredLogger({ service: 'ingest-worker' });
    this.alerts = opts.alerts;

    this.cEventsProcessed = this.metrics.counter(
      'prooftrace_worker_events_processed_total',
      'Total telemetry events durably persisted by ingest worker'
    );
    this.cProjectEventsProcessed = this.metrics.counter(
      'prooftrace_worker_project_events_processed_total',
      'Telemetry events persisted by ingest worker labeled by project_id'
    );
    this.cBatchesFlushed = this.metrics.counter(
      'prooftrace_worker_batches_flushed_total',
      'Total batches flushed by ingest worker labeled by trigger reason'
    );
    this.cFlushErrors = this.metrics.counter(
      'prooftrace_worker_flush_errors_total',
      'Total flush failures labeled by persistence stage'
    );
    this.cReclaimed = this.metrics.counter(
      'prooftrace_worker_reclaimed_messages_total',
      'Total idle PEL messages reclaimed via XAUTOCLAIM'
    );
    this.cDlq = this.metrics.counter(
      'prooftrace_worker_dlq_messages_total',
      'Total messages moved to the Dead-Letter Stream'
    );
    this.hFlushDuration = this.metrics.histogram(
      'prooftrace_worker_flush_duration_seconds',
      'Worker persistence stage duration in seconds',
      DEFAULT_QUERY_BUCKETS_SEC
    );
    this.hBatchRows = this.metrics.histogram(
      'prooftrace_worker_batch_rows',
      'Distribution of event row counts per ClickHouse flush batch',
      DEFAULT_BATCH_SIZE_BUCKETS
    );
    this.hE2eLag = this.metrics.histogram(
      'prooftrace_worker_e2e_ingest_lag_seconds',
      'End-to-end latency from gateway ingestion to ClickHouse persistence in seconds',
      DEFAULT_LAG_BUCKETS_SEC
    );
    this.gConsecutiveErrors = this.metrics.gauge(
      'prooftrace_worker_consecutive_errors',
      'Current streak of consecutive worker batch failures'
    );
    this.gLastFlushTs = this.metrics.gauge(
      'prooftrace_worker_last_flush_timestamp_seconds',
      'Unix timestamp (seconds) of the last successful worker flush'
    );
    this.gLastTickAgeSec = this.metrics.gauge(
      'prooftrace_worker_last_tick_age_seconds',
      'Seconds elapsed since the last worker consumer poll tick'
    );
    this.gBufferedEvents = this.metrics.gauge(
      'prooftrace_worker_buffered_events',
      'Current number of events accumulated in worker memory awaiting flush'
    );
    this.gStreamLength = this.metrics.gauge(
      'prooftrace_queue_stream_length',
      'Current Redis ingest stream length (XLEN)'
    );
    this.gConsumerLag = this.metrics.gauge(
      'prooftrace_queue_consumer_lag',
      'Current Redis consumer group lag (unconsumed messages)'
    );
    this.gPendingCount = this.metrics.gauge(
      'prooftrace_queue_pending_count',
      'Current Redis PEL (unacknowledged) message count'
    );
    this.gDlqLength = this.metrics.gauge(
      'prooftrace_queue_dlq_length',
      'Current Dead-Letter Stream length'
    );
    this.gConsumers = this.metrics.gauge(
      'prooftrace_queue_consumers',
      'Active Redis consumer count in the consumer group'
    );

    // Initialize zero-value gauges/counters so scrapes always see baseline series
    this.cEventsProcessed.inc(undefined, 0);
    this.cReclaimed.inc(undefined, 0);
    this.cDlq.inc(undefined, 0);
    this.gConsecutiveErrors.set(0);
    this.gBufferedEvents.set(0);
    this.gLastTickAgeSec.set(0);
    this.unsubTickAgeMetric = this.metrics.onBeforeScrape(() => {
      this.gLastTickAgeSec.set(Number(((Date.now() - this.lastTickTs) / 1000).toFixed(3)));
    });
  }

  private syncConsecutiveErrors(): void {
    this.consecutiveErrors = this.consecutiveFlushErrors + this.consecutiveReadErrors;
    this.gConsecutiveErrors.set(this.consecutiveErrors);
  }

  async init(): Promise<void> {
    await this.opts.redisQueue.ensureConsumerGroup();
    await this.pruneStaleConsumers(true);
    await this.refreshQueueHealth(true, { evaluateAlerts: false });
    // Defer the first proactive alert evaluation by one full interval after startup
    // (matching setInterval cadence in ingest-gateway and console-api).
    this.lastAlertCheckTs = Date.now();
  }

  private async pruneStaleConsumers(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastConsumerPruneTs < this.consumerPruneIntervalMs) return;
    this.lastConsumerPruneTs = now;
    if (typeof this.opts.redisQueue.pruneIdleConsumers !== 'function') return;
    const pruned = await this.opts.redisQueue
      .pruneIdleConsumers(this.consumerName, this.consumerPruneIntervalMs)
      .catch(() => 0);
    if (pruned > 0) {
      this.logger.info('Pruned idle Redis stream consumers from past restarts', {
        consumer: this.consumerName,
        pruned_count: pruned,
      });
    }
  }

  private isIdentityFresh(anonKey: string, canonicalUserId: string, now: number): boolean {
    if (this.identityDedupeTtlMs <= 0) return false;
    const prev = this.seenIdentityByAnon.get(anonKey);
    return (
      prev !== undefined &&
      prev.canonicalUserId === canonicalUserId &&
      now - prev.ts < this.identityDedupeTtlMs
    );
  }

  private markIdentitiesPersisted(identities: IdentityMapping[], now: number): void {
    if (this.identityDedupeTtlMs <= 0 || identities.length === 0) return;
    if (this.seenIdentityByAnon.size + identities.length >= MAX_IDENTITY_DEDUPE_ENTRIES) {
      for (const [k, entry] of this.seenIdentityByAnon.entries()) {
        if (
          now - entry.ts >= this.identityDedupeTtlMs ||
          this.seenIdentityByAnon.size > MAX_IDENTITY_DEDUPE_ENTRIES * 0.8
        ) {
          this.seenIdentityByAnon.delete(k);
        }
        if (this.seenIdentityByAnon.size < MAX_IDENTITY_DEDUPE_ENTRIES * 0.7) break;
      }
    }
    for (const idm of identities) {
      this.seenIdentityByAnon.set(`${idm.project_id}:${idm.anonymous_id}`, {
        canonicalUserId: idm.canonical_user_id,
        ts: now,
      });
    }
  }

  private isSchemaFresh(key: string, now: number): boolean {
    const prev = this.seenSchemaAt.get(key);
    return prev !== undefined && now - prev < this.schemaDedupeTtlMs;
  }

  private markSchemasPersisted(schemas: EventSchemaEntry[], now: number): void {
    if (this.seenSchemaAt.size + schemas.length >= MAX_SCHEMA_DEDUPE_ENTRIES) {
      for (const [k, ts] of this.seenSchemaAt.entries()) {
        if (now - ts >= this.schemaDedupeTtlMs || this.seenSchemaAt.size > MAX_SCHEMA_DEDUPE_ENTRIES * 0.8) {
          this.seenSchemaAt.delete(k);
        }
        if (this.seenSchemaAt.size < MAX_SCHEMA_DEDUPE_ENTRIES * 0.7) break;
      }
    }
    for (const sc of schemas) {
      this.seenSchemaAt.set(`${sc.project_id}:${sc.event_name}:${sc.prop_key}`, now);
    }
  }

  private enqueueMessageToBuffer(msg: { id: string; batch: { events: NormalizedEvent[]; identities: IdentityMapping[]; schemas: EventSchemaEntry[] } }): void {
    const now = Date.now();
    this.pendingMessages.push(msg);
    this.pendingIds.push(msg.id);
    for (const ev of msg.batch.events) {
      this.pendingEvents.push(ev);
    }
    for (const idm of msg.batch.identities) {
      const ik = `${idm.project_id}:${idm.anonymous_id}`;
      if (this.pendingIdentities.has(ik) || !this.isIdentityFresh(ik, idm.canonical_user_id, now)) {
        this.pendingIdentities.set(ik, idm);
      }
    }
    for (const sc of msg.batch.schemas) {
      const sk = `${sc.project_id}:${sc.event_name}:${sc.prop_key}`;
      if (!this.isSchemaFresh(sk, now)) {
        this.pendingSchemas.set(sk, sc);
      }
    }
    this.gBufferedEvents.set(this.pendingEvents.length);
  }

  async reclaimPending(force = false): Promise<{ reclaimed: number; movedToDlq: number }> {
    const now = Date.now();
    if (!force && now - this.lastReclaimTs < this.reclaimIntervalMs) {
      return { reclaimed: 0, movedToDlq: 0 };
    }
    this.lastReclaimTs = now;

    const result = await this.opts.redisQueue.claimIdlePending(
      this.consumerName,
      this.reclaimIdleMs,
      Math.min(50, this.readCount),
      this.maxDeliveries
    );

    if (result.reclaimed.length > 0) {
      this.reclaimedMessagesTotal += result.reclaimed.length;
      this.cReclaimed.inc(undefined, result.reclaimed.length);
      this.logger.warn('Reclaimed idle PEL messages for retry', {
        consumer: this.consumerName,
        reclaimed_count: result.reclaimed.length,
      });
      for (const msg of result.reclaimed) {
        this.enqueueMessageToBuffer(msg);
      }
    }

    if (result.movedToDlq > 0) {
      this.dlqMessagesTotal += result.movedToDlq;
      this.cDlq.inc(undefined, result.movedToDlq);
      void this.alerts?.emitImmediate({
        code: 'REDIS_DLQ_NON_EMPTY',
        fingerprint: 'REDIS_DLQ_NON_EMPTY:global',
        severity: 'warning',
        service: 'ingest-worker',
        title: 'Ingest Worker 已将多次失败批次转入死信队列 (DLQ)',
        message: `本次转移 ${result.movedToDlq} 条消息至 ${this.opts.redisQueue.dlqStreamKey}（累计 ${this.dlqMessagesTotal} 条）`,
        metric_value: this.dlqMessagesTotal,
        threshold: 0,
        hint: '排查死信流中消息的 reason 字段与对应项目数据格式',
      });
    }

    return { reclaimed: result.reclaimed.length, movedToDlq: result.movedToDlq };
  }

  async refreshQueueHealth(
    force = false,
    options?: { evaluateAlerts?: boolean }
  ): Promise<QueueHealthStats | null> {
    const now = Date.now();
    const allowAlerts = options?.evaluateAlerts ?? true;
    const queueDue = force || now - this.lastHealthPollTs >= this.healthPollIntervalMs;
    const alertsDue =
      allowAlerts &&
      Boolean(this.alerts) &&
      (force || now - this.lastAlertCheckTs >= this.alertCheckIntervalMs);

    if (!queueDue && !alertsDue) {
      return this.lastQueueHealth;
    }

    try {
      let q = this.lastQueueHealth;
      if (queueDue || !q) {
        this.lastHealthPollTs = now;
        await this.pruneStaleConsumers(false);
        q = await this.opts.redisQueue.getQueueHealth();
        this.lastQueueHealth = q;
        const labels = {
          stream: this.opts.redisQueue.streamKey,
          group: this.opts.redisQueue.consumerGroup,
        };
        this.gStreamLength.set(q.stream_length ?? 0, labels);
        if (q.consumer_group_lag !== null && q.consumer_group_lag !== undefined) {
          this.gConsumerLag.set(q.consumer_group_lag, labels);
        }
        this.gPendingCount.set(q.pending_count ?? 0, labels);
        this.gDlqLength.set(q.dlq_length ?? 0, labels);
        this.gConsumers.set(q.consumers ?? 0, labels);
      }

      if (alertsDue && this.alerts) {
        this.lastAlertCheckTs = now;
        const depHealth = this.opts.checkHealth
          ? await this.opts.checkHealth().catch((err) => ({
              ok: false,
              dependencies: {
                health_probe: {
                  ok: false,
                  latency_ms: 0,
                  error: err instanceof Error ? err.message : String(err),
                },
              },
            }))
          : { ok: true, dependencies: {} };
        const evalAlerts = evaluateOperationalAlerts({
          service: 'ingest-worker',
          runtime: this.metrics.getNodeRuntimeSnapshot(),
          dependencies: depHealth.dependencies,
          queue: q,
          workerConsecutiveErrors: this.consecutiveErrors,
          workerLastTickAgeMs: Date.now() - this.lastTickTs,
        });
        await this.alerts.notify(evalAlerts);
      }
      return q;
    } catch (err) {
      this.logger.warn('Failed to refresh Redis queue health metrics', { err });
      return this.lastQueueHealth;
    }
  }

  /**
   * Executes one poll + PEL reclaim + conditional flush cycle (useful for deterministic testing and main loop).
   */
  async tick(forceFlush = false): Promise<number> {
    this.lastTickTs = Date.now();

    // Periodically recover stuck PEL messages before polling new entries
    await this.reclaimPending(false).catch((err) => {
      this.logger.warn('PEL reclaim cycle failed', { err });
    });

    let messages;
    try {
      messages = await this.opts.redisQueue.readBatch(
        this.consumerName,
        this.readCount,
        this.blockMs
      );
      if (this.consecutiveReadErrors > 0) {
        this.consecutiveReadErrors = 0;
        this.syncConsecutiveErrors();
      }
    } catch (err) {
      this.consecutiveReadErrors += 1;
      this.syncConsecutiveErrors();
      this.cFlushErrors.inc({ stage: 'redis_read' });
      throw err;
    }

    for (const msg of messages) {
      this.enqueueMessageToBuffer(msg);
    }

    await this.refreshQueueHealth(false);

    let reason: 'force' | 'size' | 'timeout' | null = null;
    if (this.pendingIds.length > 0) {
      if (forceFlush) reason = 'force';
      else if (this.pendingEvents.length >= this.batchFlushSize) reason = 'size';
      else if (Date.now() - this.lastFlushTs >= this.batchFlushMs) reason = 'timeout';
    }

    if (reason) {
      return this.flushPending(reason);
    }
    return 0;
  }

  async flushPending(reason: 'force' | 'size' | 'timeout' | 'shutdown' = 'force'): Promise<number> {
    if (this.pendingIds.length === 0) return 0;

    // Drain local buffers to keep memory bounded; Redis PEL durably holds unacked IDs
    // so if any stage fails, XAUTOCLAIM will recover & retry (up to maxDeliveries -> DLQ).
    const messages = this.pendingMessages.splice(0);
    const ids = this.pendingIds.splice(0);
    const events = this.pendingEvents.splice(0);
    const identities = Array.from(this.pendingIdentities.values());
    const schemas = Array.from(this.pendingSchemas.values());
    this.pendingIdentities.clear();
    this.pendingSchemas.clear();
    this.gBufferedEvents.set(0);
    this.lastFlushTs = Date.now();

    const totalStart = performance.now();
    let activeStage = 'clickhouse_events';

    const recordSuccessMetrics = (persistedEvents: NormalizedEvent[]) => {
      const totalSec = (performance.now() - totalStart) / 1000;
      this.hFlushDuration.observe(totalSec, { stage: 'total' });
      this.hBatchRows.observe(persistedEvents.length);

      this.processedEventsTotal += persistedEvents.length;
      this.flushedBatchesTotal += 1;
      this.consecutiveFlushErrors = 0;
      this.syncConsecutiveErrors();

      this.cEventsProcessed.inc(undefined, persistedEvents.length);
      this.cBatchesFlushed.inc({ reason });
      this.gLastFlushTs.set(Math.floor(Date.now() / 1000));

      const nowMs = Date.now();
      const countsByProject = new Map<string, number>();
      const maxLagByProject = new Map<string, number>();
      for (const ev of persistedEvents) {
        countsByProject.set(ev.project_id, (countsByProject.get(ev.project_id) ?? 0) + 1);
        const ingestedMs = Date.parse(ev.ingested_at);
        if (Number.isFinite(ingestedMs)) {
          const lagSec = Math.max(0, (nowMs - ingestedMs) / 1000);
          const prevMax = maxLagByProject.get(ev.project_id) ?? 0;
          if (lagSec > prevMax) maxLagByProject.set(ev.project_id, lagSec);
        }
      }
      for (const [pid, cnt] of countsByProject.entries()) {
        this.cProjectEventsProcessed.inc({ project_id: pid }, cnt);
        const maxLag = maxLagByProject.get(pid);
        if (maxLag !== undefined) {
          this.hE2eLag.observe(maxLag, { project_id: pid });
        }
      }
    };

    try {
      if (events.length > 0) {
        const s = performance.now();
        await this.opts.analytics.insertEvents(events, { asyncInsert: false });
        this.hFlushDuration.observe((performance.now() - s) / 1000, { stage: 'clickhouse_events' });
      }

      if (identities.length > 0) {
        activeStage = 'clickhouse_identities';
        const s = performance.now();
        await this.opts.analytics.upsertIdentityMappings(identities);
        this.hFlushDuration.observe((performance.now() - s) / 1000, {
          stage: 'clickhouse_identities',
        });
        this.markIdentitiesPersisted(identities, Date.now());
      }

      if (schemas.length > 0) {
        activeStage = 'pg_schemas';
        const s = performance.now();
        try {
          await this.opts.controlPlane.upsertEventSchemas(schemas);
          this.hFlushDuration.observe((performance.now() - s) / 1000, { stage: 'pg_schemas' });
          this.markSchemasPersisted(schemas, Date.now());
        } catch (schemaErr) {
          // Events are already persisted in analytics store; do not replay & duplicate them for schema registry glitches
          this.cFlushErrors.inc({ stage: 'pg_schemas' });
          this.logger.warn('Schema registry upsert failed after analytics persistence (continuing to ACK)', {
            consumer: this.consumerName,
            schemas_count: schemas.length,
            err: schemaErr,
          });
        }
      }

      // Sync deduplicated error_issues control-plane state (60s throttle per project+fingerprint+release)
      const allIssueUpserts = extractErrorIssueUpsertsFromEvents(events);
      if (allIssueUpserts.length > 0) {
        const now = Date.now();
        const dueIssues = allIssueUpserts.filter((it) => {
          const k = `${it.project_id}:${it.fingerprint}:${it.release_version}`;
          const prev = this.seenIssueAt.get(k);
          return prev === undefined || now - prev >= this.issueDedupeTtlMs;
        });
        if (dueIssues.length > 0) {
          const s = performance.now();
          try {
            const res = await this.opts.controlPlane.upsertErrorIssues(dueIssues);
            this.hFlushDuration.observe((performance.now() - s) / 1000, { stage: 'pg_error_issues' });
            if (this.seenIssueAt.size > 10_000) {
              for (const [k, ts] of this.seenIssueAt.entries()) {
                if (now - ts >= this.issueDedupeTtlMs) this.seenIssueAt.delete(k);
              }
            }
            for (const it of dueIssues) {
              this.seenIssueAt.set(`${it.project_id}:${it.fingerprint}:${it.release_version}`, now);
            }
            for (const reg of res.regressed) {
              this.logger.warn('Resolved error issue regressed', {
                project_id: reg.project_id,
                fingerprint: reg.fingerprint,
                release_version: reg.release_version,
                title: reg.title,
              });
            }
          } catch (issueErr) {
            this.cFlushErrors.inc({ stage: 'pg_error_issues' });
            this.logger.warn('Error issues upsert failed after analytics persistence (continuing to ACK)', {
              consumer: this.consumerName,
              issues_count: dueIssues.length,
              err: issueErr,
            });
          }
        }
      }

      // Sync deduplicated security_incidents control-plane state (60s throttle per project+fingerprint)
      const allSecUpserts = extractSecurityIncidentUpsertsFromEvents(events);
      if (allSecUpserts.length > 0) {
        const now = Date.now();
        const dueSec = allSecUpserts.filter((it) => {
          const k = `${it.project_id}:${it.fingerprint}`;
          const prev = this.seenSecurityIncidentAt.get(k);
          return prev === undefined || now - prev >= this.issueDedupeTtlMs;
        });
        if (dueSec.length > 0) {
          const s = performance.now();
          try {
            await this.opts.controlPlane.upsertSecurityIncidents(dueSec);
            this.hFlushDuration.observe((performance.now() - s) / 1000, {
              stage: 'pg_security_incidents',
            });
            if (this.seenSecurityIncidentAt.size > 10_000) {
              for (const [k, ts] of this.seenSecurityIncidentAt.entries()) {
                if (now - ts >= this.issueDedupeTtlMs) this.seenSecurityIncidentAt.delete(k);
              }
            }
            for (const it of dueSec) {
              this.seenSecurityIncidentAt.set(`${it.project_id}:${it.fingerprint}`, now);
            }
          } catch (secErr) {
            this.cFlushErrors.inc({ stage: 'pg_security_incidents' });
            this.logger.warn(
              'Security incidents upsert failed after analytics persistence (continuing to ACK)',
              {
                consumer: this.consumerName,
                incidents_count: dueSec.length,
                err: secErr,
              }
            );
          }
        }
      }

      activeStage = 'redis_ack';
      const ackStart = performance.now();
      await this.opts.redisQueue.ack(ids);
      this.hFlushDuration.observe((performance.now() - ackStart) / 1000, { stage: 'redis_ack' });

      recordSuccessMetrics(events);
      return events.length;
    } catch (err) {
      // Poison-pill isolation: if a combined multi-message analytics batch failed, retry per message
      // so one malformed message never drags unrelated projects' healthy messages into PEL/DLQ.
      if (
        messages.length > 1 &&
        (activeStage === 'clickhouse_events' || activeStage === 'clickhouse_identities')
      ) {
        const persistedEvents: NormalizedEvent[] = [];
        let isolatedFailures = 0;
        let lastIsolatedErr: unknown = err;

        for (const msg of messages) {
          try {
            if (msg.batch.events.length > 0) {
              await this.opts.analytics.insertEvents(msg.batch.events, { asyncInsert: false });
            }
            if (msg.batch.identities.length > 0) {
              const now = Date.now();
              const latestByAnon = new Map<string, IdentityMapping>();
              for (const idm of msg.batch.identities) {
                latestByAnon.set(`${idm.project_id}:${idm.anonymous_id}`, idm);
              }
              const dueIdentities = Array.from(latestByAnon.entries())
                .filter(([ik, idm]) => !this.isIdentityFresh(ik, idm.canonical_user_id, now))
                .map(([, idm]) => idm);
              if (dueIdentities.length > 0) {
                await this.opts.analytics.upsertIdentityMappings(dueIdentities);
                this.markIdentitiesPersisted(dueIdentities, now);
              }
            }
            if (msg.batch.schemas.length > 0) {
              await this.opts.controlPlane.upsertEventSchemas(msg.batch.schemas).catch((se) => {
                this.cFlushErrors.inc({ stage: 'pg_schemas' });
                this.logger.warn('Isolated schema upsert failed after analytics write', { err: se });
              });
              this.markSchemasPersisted(msg.batch.schemas, Date.now());
            }
            await this.opts.redisQueue.ack([msg.id]);
            for (const ev of msg.batch.events) persistedEvents.push(ev);
          } catch (singleErr) {
            isolatedFailures++;
            lastIsolatedErr = singleErr;
            this.logger.error('Isolated poison-pill message failed (left in Redis PEL)', {
              consumer: this.consumerName,
              stream_id: msg.id,
              events_count: msg.batch.events.length,
              err: singleErr,
            });
          }
        }

        if (persistedEvents.length > 0) {
          recordSuccessMetrics(persistedEvents);
        }
        if (isolatedFailures === 0) {
          return persistedEvents.length;
        }
        this.consecutiveFlushErrors += 1;
        this.syncConsecutiveErrors();
        this.cFlushErrors.inc({ stage: activeStage });
        throw lastIsolatedErr;
      }

      this.consecutiveFlushErrors += 1;
      this.syncConsecutiveErrors();
      this.cFlushErrors.inc({ stage: activeStage });
      this.logger.error('Worker batch flush failed (messages remain in Redis PEL for XAUTOCLAIM retry)', {
        consumer: this.consumerName,
        stage: activeStage,
        stream_ids_count: ids.length,
        events_count: events.length,
        schemas_count: schemas.length,
        consecutive_errors: this.consecutiveErrors,
        err,
      });
      throw err;
    }
  }

  getStatus(): WorkerStatusSnapshot {
    return {
      consumer_name: this.consumerName,
      running: this.running,
      draining: this.draining,
      last_tick_age_ms: Date.now() - this.lastTickTs,
      consecutive_errors: this.consecutiveErrors,
      processed_events_total: this.processedEventsTotal,
      flushed_batches_total: this.flushedBatchesTotal,
      reclaimed_messages_total: this.reclaimedMessagesTotal,
      dlq_messages_total: this.dlqMessagesTotal,
      buffered_events: this.pendingEvents.length,
      queue: this.lastQueueHealth,
    };
  }

  async start(): Promise<void> {
    await this.init();
    this.running = true;
    this.draining = false;
    while (this.running) {
      try {
        await this.tick(false);
      } catch (err) {
        const backoffMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(4, this.consecutiveErrors)));
        this.logger.error('Worker cycle error; backing off before next poll', {
          consumer: this.consumerName,
          backoff_ms: backoffMs,
          consecutive_errors: this.consecutiveErrors,
          err,
        });
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
    // Drain any in-flight accumulated records before exiting
    try {
      await this.flushPending('shutdown');
    } catch (err) {
      this.logger.error('Final shutdown flush failed; messages remain safely in Redis PEL', { err });
    }
  }

  stop(): void {
    this.draining = true;
    this.running = false;
    this.unsubTickAgeMetric?.();
    this.unsubTickAgeMetric = undefined;
  }
}

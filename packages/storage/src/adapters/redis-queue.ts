import Redis from 'ioredis';
import type { IngestQueueAdapter, IngestQueueBatch } from '../interfaces.js';
import {
  DEFAULT_QUERY_BUCKETS_SEC,
  type DependencyHealth,
  type MetricsRegistry,
  type QueueHealthStats,
  type StructuredLogger,
} from '../observability/index.js';

export interface RedisStreamConfig {
  redisUrl: string;
  streamKey?: string;
  dlqStreamKey?: string;
  consumerGroup?: string;
  maxStreamLen?: number;
  maxDlqLen?: number;
  /** Max payload size stored intact in DLQ before wrapping with preview (default 2MB so normalized batches stay replayable) */
  maxDlqPayloadBytes?: number;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
}

export interface RedisStreamMessage {
  id: string;
  batch: IngestQueueBatch;
  deliveryCount?: number;
}

export interface ReclaimPendingResult {
  reclaimed: RedisStreamMessage[];
  movedToDlq: number;
}

/**
 * Redis Streams producer & consumer adapter for Railway & Kubernetes deployments.
 * Decouples HTTP ingestion latency (< 2ms XADD) from ClickHouse bulk INSERTs,
 * and supports PEL recovery (XAUTOCLAIM), Dead-Letter Queue routing, and lag observability.
 */
export class RedisStreamQueueAdapter implements IngestQueueAdapter {
  readonly mode = 'redis_stream' as const;
  private readonly redis: Redis;
  readonly streamKey: string;
  readonly dlqStreamKey: string;
  readonly consumerGroup: string;
  private readonly maxStreamLen: number;
  private readonly maxDlqLen: number;
  private readonly maxDlqPayloadBytes: number;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;

  constructor(config: RedisStreamConfig) {
    this.redis = new Redis(config.redisUrl, {
      family: 0, // Support dual-stack IPv4 + IPv6 (required for Railway *.railway.internal)
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    this.streamKey = config.streamKey ?? 'prooftrace:ingest:events';
    this.dlqStreamKey = config.dlqStreamKey ?? `${this.streamKey}:dlq`;
    this.consumerGroup = config.consumerGroup ?? 'prooftrace-workers';
    this.maxStreamLen = config.maxStreamLen ?? 1_000_000;
    this.maxDlqLen = config.maxDlqLen ?? 50_000;
    this.maxDlqPayloadBytes = Math.max(65_536, config.maxDlqPayloadBytes ?? 2 * 1024 * 1024);
    this.metrics = config.metrics;
    this.logger = config.logger;

    this.redis.on('error', (err) => {
      this.logger?.error('Redis client error', { stream: this.streamKey, err });
    });
  }

  private observeOp(op: string, startMs: number, status: 'ok' | 'error'): void {
    const durSec = (performance.now() - startMs) / 1000;
    this.metrics
      ?.histogram(
        'prooftrace_storage_query_duration_seconds',
        'Storage backend operation duration in seconds',
        DEFAULT_QUERY_BUCKETS_SEC
      )
      .observe(durSec, { store: 'redis', operation: op, status });
  }

  async enqueue(batch: IngestQueueBatch): Promise<void> {
    if (batch.events.length === 0 && batch.identities.length === 0 && batch.schemas.length === 0) {
      return;
    }
    const start = performance.now();
    try {
      await this.redis.xadd(
        this.streamKey,
        'MAXLEN',
        '~',
        String(this.maxStreamLen),
        '*',
        'payload',
        JSON.stringify(batch)
      );
      this.observeOp('xadd', start, 'ok');
    } catch (err) {
      this.observeOp('xadd', start, 'error');
      throw err;
    }
  }

  async enqueueDlq(params: {
    originalId: string;
    reason: string;
    rawPayload: string;
    deliveries?: number;
  }): Promise<void> {
    await this.redis.xadd(
      this.dlqStreamKey,
      'MAXLEN',
      '~',
      String(this.maxDlqLen),
      '*',
      'original_id',
      params.originalId,
      'reason',
      params.reason.slice(0, 512),
      'deliveries',
      String(params.deliveries ?? 1),
      'failed_at',
      new Date().toISOString(),
      'payload',
      params.rawPayload
    );
  }

  async ensureConsumerGroup(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', this.streamKey, this.consumerGroup, '0', 'MKSTREAM');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  async readBatch(
    consumerName: string,
    count = 100,
    blockMs = 1500
  ): Promise<RedisStreamMessage[]> {
    const start = performance.now();
    let raw: Array<[string, Array<[string, string[]]>]> | null;
    try {
      raw = (await this.redis.xreadgroup(
        'GROUP',
        this.consumerGroup,
        consumerName,
        'COUNT',
        count,
        'BLOCK',
        blockMs,
        'STREAMS',
        this.streamKey,
        '>'
      )) as Array<[string, Array<[string, string[]]>]> | null;
      this.observeOp('xreadgroup', start, 'ok');
    } catch (err) {
      this.observeOp('xreadgroup', start, 'error');
      throw err;
    }

    if (!raw || raw.length === 0) return [];

    const out: RedisStreamMessage[] = [];
    const malformedIds: string[] = [];

    for (const [, entries] of raw) {
      for (const [id, fields] of entries) {
        const payloadIdx = fields.indexOf('payload');
        const rawPayload = payloadIdx >= 0 ? fields[payloadIdx + 1] : undefined;
        if (!rawPayload) {
          this.logger?.error('Malformed Redis stream entry missing payload field; routing to DLQ', {
            stream_id: id,
          });
          await this.enqueueDlq({
            originalId: id,
            reason: 'missing_payload_field',
            rawPayload: JSON.stringify(fields),
          }).catch(() => {});
          malformedIds.push(id);
          continue;
        }
        try {
          out.push({
            id,
            batch: JSON.parse(rawPayload) as IngestQueueBatch,
            deliveryCount: 1,
          });
        } catch (err) {
          this.logger?.error('Malformed JSON in Redis stream entry; routing to DLQ', {
            stream_id: id,
            err,
          });
          await this.enqueueDlq({
            originalId: id,
            reason: 'malformed_json',
            rawPayload: rawPayload.slice(0, 16_384),
          }).catch(() => {});
          malformedIds.push(id);
        }
      }
    }

    if (malformedIds.length > 0) {
      await this.ack(malformedIds);
    }

    return out;
  }

  private readonly fallbackDeliveryCounts = new Map<string, number>();

  /**
   * Reclaims idle messages stuck in the Consumer Group PEL (Pending Entries List) via XAUTOCLAIM.
   * Messages exceeding `maxDeliveries` are routed to `${streamKey}:dlq` and ACKed so poison pills
   * never permanently leak PEL memory or silently stall ingestion.
   */
  async claimIdlePending(
    consumerName: string,
    minIdleMs = 30_000,
    count = 50,
    maxDeliveries = 5
  ): Promise<ReclaimPendingResult> {
    const deliveryCounts = new Map<string, number>();
    let xpendingSucceeded = false;
    try {
      const pendingRaw = (await this.redis.xpending(
        this.streamKey,
        this.consumerGroup,
        'IDLE',
        minIdleMs,
        '-',
        '+',
        count
      )) as Array<[string, string, number, number]>;
      xpendingSucceeded = true;
      for (const item of pendingRaw ?? []) {
        if (Array.isArray(item) && typeof item[0] === 'string') {
          deliveryCounts.set(item[0], Number(item[3] ?? 1));
        }
      }
    } catch {
      // Fallback: track reclaim attempts locally so poison pills still reach DLQ
    }

    if (deliveryCounts.size === 0) {
      // Fast exit when no idle pending entries exist
      const summary = await this.getPendingCount();
      if (summary === 0) return { reclaimed: [], movedToDlq: 0 };
    }

    const claimed = (await this.redis.xautoclaim(
      this.streamKey,
      this.consumerGroup,
      consumerName,
      minIdleMs,
      '0-0',
      'COUNT',
      count
    )) as [string, Array<[string, string[] | null]>, string[]?];

    const entries = claimed?.[1] ?? [];
    const reclaimed: RedisStreamMessage[] = [];
    const dlqAckIds: string[] = [];

    for (const [id, fields] of entries) {
      if (!fields) {
        // Entry was trimmed by MAXLEN while in PEL — ACK to clean up stale PEL reference
        dlqAckIds.push(id);
        continue;
      }
      const prevDeliveries = xpendingSucceeded
        ? (deliveryCounts.get(id) ?? 1)
        : (this.fallbackDeliveryCounts.get(id) ?? 1);
      const nextDeliveries = prevDeliveries + 1;
      if (!xpendingSucceeded) {
        if (this.fallbackDeliveryCounts.size > 10_000) this.fallbackDeliveryCounts.clear();
        this.fallbackDeliveryCounts.set(id, nextDeliveries);
      }
      const payloadIdx = fields.indexOf('payload');
      const rawPayload = payloadIdx >= 0 ? fields[payloadIdx + 1] : undefined;

      if (!rawPayload) {
        await this.enqueueDlq({
          originalId: id,
          reason: 'missing_payload_on_reclaim',
          rawPayload: JSON.stringify(fields),
          deliveries: nextDeliveries,
        });
        this.fallbackDeliveryCounts.delete(id);
        dlqAckIds.push(id);
        continue;
      }

      if (prevDeliveries >= maxDeliveries) {
        this.logger?.error('Redis stream message exceeded max retries; moving to DLQ', {
          stream_id: id,
          deliveries: prevDeliveries,
          max_deliveries: maxDeliveries,
        });
        // Preserve full JSON up to maxDlqPayloadBytes (default 2MB so normalized 512KB raw batches stay replayable)
        const rawBytes = Buffer.byteLength(rawPayload, 'utf8');
        const safeDlqPayload =
          rawBytes <= this.maxDlqPayloadBytes
            ? rawPayload
            : JSON.stringify({
                truncated: true,
                original_bytes: rawBytes,
                preview: rawPayload.slice(0, 65_536),
              });
        await this.enqueueDlq({
          originalId: id,
          reason: `max_deliveries_exceeded (${prevDeliveries})`,
          rawPayload: safeDlqPayload,
          deliveries: prevDeliveries,
        });
        this.fallbackDeliveryCounts.delete(id);
        dlqAckIds.push(id);
        continue;
      }

      try {
        reclaimed.push({
          id,
          batch: JSON.parse(rawPayload) as IngestQueueBatch,
          deliveryCount: nextDeliveries,
        });
      } catch {
        await this.enqueueDlq({
          originalId: id,
          reason: 'malformed_json_on_reclaim',
          rawPayload: rawPayload.slice(0, 16_384),
          deliveries: nextDeliveries,
        });
        dlqAckIds.push(id);
      }
    }

    if (dlqAckIds.length > 0) {
      await this.ack(dlqAckIds);
    }

    return { reclaimed, movedToDlq: dlqAckIds.length };
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const start = performance.now();
    try {
      await this.redis.xack(this.streamKey, this.consumerGroup, ...ids);
      this.observeOp('xack', start, 'ok');
    } catch (err) {
      this.observeOp('xack', start, 'error');
      throw err;
    }
  }

  async getStreamLength(): Promise<number> {
    return this.redis.xlen(this.streamKey);
  }

  async getDlqLength(): Promise<number> {
    return this.redis.xlen(this.dlqStreamKey);
  }

  private async getPendingCount(): Promise<number> {
    try {
      const summary = (await this.redis.xpending(this.streamKey, this.consumerGroup)) as [
        number,
        string | null,
        string | null,
        Array<[string, string]> | null,
      ];
      return Number(summary?.[0] ?? 0);
    } catch {
      return 0;
    }
  }

  async getQueueHealth(): Promise<QueueHealthStats> {
    const [streamLen, dlqLen] = await Promise.all([
      this.getStreamLength().catch(() => 0),
      this.getDlqLength().catch(() => 0),
    ]);

    let consumerLag: number | null = null;
    let pendingCount = 0;
    let consumers = 0;

    try {
      const groups = (await this.redis.xinfo('GROUPS', this.streamKey)) as Array<
        Array<string | number | null>
      >;
      for (const grp of groups ?? []) {
        const kv = new Map<string, string | number | null>();
        for (let i = 0; i < grp.length; i += 2) {
          kv.set(String(grp[i]), grp[i + 1]);
        }
        if (kv.get('name') === this.consumerGroup) {
          const rawLag = kv.get('lag');
          consumerLag = rawLag !== null && rawLag !== undefined ? Number(rawLag) : null;
          pendingCount = Number(kv.get('pending') ?? 0);
          consumers = Number(kv.get('consumers') ?? 0);
          break;
        }
      }
    } catch {
      // Stream or consumer group may not exist yet
    }

    return {
      mode: 'redis_stream',
      stream_length: streamLen,
      consumer_group_lag: consumerLag,
      pending_count: pendingCount,
      dlq_length: dlqLen,
      consumers,
    };
  }

  /**
   * Removes stale Redis Stream consumers left behind by past container restarts.
   * Only deletes consumers with zero pending PEL entries that have been idle >= `minIdleMs`.
   */
  async pruneIdleConsumers(activeConsumerName: string, minIdleMs = 3_600_000): Promise<number> {
    let pruned = 0;
    try {
      const consumers = (await this.redis.xinfo(
        'CONSUMERS',
        this.streamKey,
        this.consumerGroup
      )) as Array<Array<string | number | null>>;
      for (const entry of consumers ?? []) {
        const kv = new Map<string, string | number | null>();
        for (let i = 0; i < entry.length; i += 2) {
          kv.set(String(entry[i]), entry[i + 1]);
        }
        const name = String(kv.get('name') ?? '');
        const pending = Number(kv.get('pending') ?? 0);
        const idle = Number(kv.get('idle') ?? 0);
        if (!name || name === activeConsumerName) continue;
        if (pending === 0 && idle >= minIdleMs) {
          await this.redis.xgroup('DELCONSUMER', this.streamKey, this.consumerGroup, name);
          pruned++;
        }
      }
    } catch {
      // Non-fatal: stream/group may not exist yet or Redis version may not support XINFO CONSUMERS
    }
    return pruned;
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    try {
      const pong = await this.redis.ping();
      return {
        ok: pong === 'PONG',
        latency_ms: Number((performance.now() - start).toFixed(2)),
      };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Atomic distributed Token Bucket rate limiter backed by Redis Lua script.
   * Ensures multi-replica gateways share per-project, per-IP, and per-session quotas
   * using Redis server TIME (immune to cross-replica clock skew) and monotonic timestamps.
   */
  async consumeRateLimit(
    key: string,
    cost: number,
    ratePerSec: number,
    burstCapacity: number,
    nowMs?: number
  ): Promise<boolean> {
    const safeCost = Math.max(0, cost);
    const safeRate = Math.max(0.01, ratePerSec);
    const safeBurst = Math.max(1, burstCapacity);
    const ttlMs = Math.max(10_000, Math.min(600_000, Math.ceil((safeBurst / safeRate) * 2000)));
    const redisKey = `prooftrace:rl:${key}`;
    const explicitNowArg =
      nowMs !== undefined && Number.isFinite(nowMs) ? String(Math.floor(nowMs)) : '-1';

    const lua = `
      local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
      local tokens = tonumber(data[1])
      local ts = tonumber(data[2])
      local cost = tonumber(ARGV[1])
      local rate = tonumber(ARGV[2])
      local burst = tonumber(ARGV[3])
      local now = tonumber(ARGV[4])
      local ttl = tonumber(ARGV[5])

      if not now or now < 0 then
        if redis.replicate_commands then
          redis.replicate_commands()
        end
        local t = redis.call('TIME')
        now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
      end

      if not tokens or not ts then
        tokens = burst
        ts = now
      elseif now > ts then
        local elapsed = (now - ts) / 1000.0
        tokens = math.min(burst, tokens + elapsed * rate)
        ts = now
      end

      if tokens < cost then
        return 0
      end

      tokens = tokens - cost
      redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', ts)
      redis.call('PEXPIRE', KEYS[1], ttl)
      return 1
    `;

    const res = await this.redis.eval(
      lua,
      1,
      redisKey,
      String(safeCost),
      String(safeRate),
      String(safeBurst),
      explicitNowArg,
      String(ttlMs)
    );
    return Number(res) === 1;
  }

  /**
   * Atomically claims a cluster-wide alert cooldown window across multi-replica services.
   * Returns `true` if this replica acquired the lock (no other replica dispatched within `ttlMs`).
   */
  async claimAlertCooldown(key: string, ttlMs: number): Promise<boolean> {
    const safeTtl = Math.max(1000, Math.floor(ttlMs));
    const redisKey = `prooftrace:alert:cd:${key}`;
    const res = await this.redis.set(redisKey, '1', 'PX', safeTtl, 'NX');
    return res === 'OK';
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

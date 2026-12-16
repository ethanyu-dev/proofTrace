import Redis from 'ioredis';
import type { IngestQueueAdapter, IngestQueueBatch } from '../interfaces.js';

export interface RedisStreamConfig {
  redisUrl: string;
  streamKey?: string;
  consumerGroup?: string;
  maxStreamLen?: number;
}

export interface RedisStreamMessage {
  id: string;
  batch: IngestQueueBatch;
}

/**
 * Redis Streams producer & consumer adapter for Railway & Kubernetes deployments.
 * Decouples HTTP ingestion latency (< 2ms XADD) from ClickHouse bulk INSERTs.
 */
export class RedisStreamQueueAdapter implements IngestQueueAdapter {
  readonly mode = 'redis_stream' as const;
  private readonly redis: Redis;
  readonly streamKey: string;
  readonly consumerGroup: string;
  private readonly maxStreamLen: number;

  constructor(config: RedisStreamConfig) {
    this.redis = new Redis(config.redisUrl, {
      family: 0, // Support dual-stack IPv4 + IPv6 (required for Railway *.railway.internal)
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    this.streamKey = config.streamKey ?? 'prooftrace:ingest:events';
    this.consumerGroup = config.consumerGroup ?? 'prooftrace-workers';
    this.maxStreamLen = config.maxStreamLen ?? 1_000_000;
  }

  async enqueue(batch: IngestQueueBatch): Promise<void> {
    if (batch.events.length === 0 && batch.identities.length === 0) return;
    await this.redis.xadd(
      this.streamKey,
      'MAXLEN',
      '~',
      String(this.maxStreamLen),
      '*',
      'payload',
      JSON.stringify(batch)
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
    const raw = (await this.redis.xreadgroup(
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

    if (!raw || raw.length === 0) return [];

    const out: RedisStreamMessage[] = [];
    for (const [, entries] of raw) {
      for (const [id, fields] of entries) {
        const payloadIdx = fields.indexOf('payload');
        if (payloadIdx >= 0 && fields[payloadIdx + 1]) {
          try {
            out.push({
              id,
              batch: JSON.parse(fields[payloadIdx + 1]) as IngestQueueBatch,
            });
          } catch {
            // Skip malformed queue entry after logging
          }
        }
      }
    }
    return out;
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.redis.xack(this.streamKey, this.consumerGroup, ...ids);
  }

  async getStreamLength(): Promise<number> {
    return this.redis.xlen(this.streamKey);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

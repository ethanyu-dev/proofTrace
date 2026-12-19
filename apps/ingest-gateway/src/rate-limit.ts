interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export interface DistributedRateLimitBackend {
  consumeRateLimit(
    key: string,
    cost: number,
    ratePerSec: number,
    burstCapacity: number,
    nowMs?: number
  ): Promise<boolean>;
}

/**
 * Lightweight in-memory Token Bucket rate limiter for per-project, per-IP, and per-session protection.
 * Automatically prunes stale keys to bound memory in long-running containers.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private ops = 0;

  consume(key: string, cost: number, ratePerSec: number, burstCapacity: number): boolean {
    const now = Date.now();
    this.ops++;
    if (this.ops % 5000 === 0 && this.buckets.size > 10_000) {
      this.pruneStale(now);
    }

    const existing = this.buckets.get(key);
    if (!existing) {
      if (cost > burstCapacity) return false;
      this.buckets.set(key, { tokens: burstCapacity - cost, lastRefillMs: now });
      return true;
    }

    const elapsedSec = Math.max(0, (now - existing.lastRefillMs) / 1000);
    existing.tokens = Math.min(burstCapacity, existing.tokens + elapsedSec * ratePerSec);
    existing.lastRefillMs = now;

    if (existing.tokens < cost) {
      return false;
    }
    existing.tokens -= cost;
    return true;
  }

  private pruneStale(now: number): void {
    for (const [k, v] of this.buckets.entries()) {
      if (now - v.lastRefillMs > 120_000) {
        this.buckets.delete(k);
      }
    }
  }
}

/**
 * Distributed-first Token Bucket limiter that uses Redis when configured so multi-replica
 * Kubernetes gateways share quotas, falling back seamlessly to local memory during transient
 * Redis errors without adding ingest downtime.
 */
export class HybridRateLimiter {
  private readonly local = new TokenBucketLimiter();
  private fallbackUntilMs = 0;

  constructor(
    private readonly distributed?: DistributedRateLimitBackend,
    private readonly onFallback?: (err: unknown) => void
  ) {}

  async consume(
    key: string,
    cost: number,
    ratePerSec: number,
    burstCapacity: number
  ): Promise<boolean> {
    if (!this.distributed || Date.now() < this.fallbackUntilMs) {
      return this.local.consume(key, cost, ratePerSec, burstCapacity);
    }
    try {
      return await this.distributed.consumeRateLimit(key, cost, ratePerSec, burstCapacity);
    } catch (err) {
      this.fallbackUntilMs = Date.now() + 5_000;
      this.onFallback?.(err);
      return this.local.consume(key, cost, ratePerSec, burstCapacity);
    }
  }
}

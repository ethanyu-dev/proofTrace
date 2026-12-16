interface BucketState {
  tokens: number;
  lastRefillMs: number;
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

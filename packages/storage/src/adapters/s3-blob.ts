import crypto from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import type { ReplayBlobStore } from '../interfaces.js';
import {
  DEFAULT_QUERY_BUCKETS_SEC,
  type DependencyHealth,
  type MetricsRegistry,
  type StructuredLogger,
} from '../observability/index.js';

export interface S3BlobConfig {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com or http://minio:9000
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  timeoutMs?: number;
  /** Per-attempt timeout in ms for health probe HEAD requests (default 4000ms) */
  pingTimeoutMs?: number;
  /** Number of retries on transient S3 408/429/5xx or network/timeout errors during ping() (default 1 -> 2 total attempts) */
  pingMaxRetries?: number;
  /** Number of retries on transient S3 408/429/5xx or network failures (default 2 -> 3 total attempts) */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff between retries (default 150ms) */
  retryBaseDelayMs?: number;
  deleteConcurrency?: number;
  fetcher?: typeof fetch;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
}

const RETRYABLE_S3_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Pure Web Standard Fetch + AWS SigV4 S3-compatible blob store (Cloudflare R2, AWS S3, MinIO).
 * Zero Node-only dependencies — runs identically on Vercel Edge/Serverless, Railway, and K8s.
 */
export class S3ReplayBlobStore implements ReplayBlobStore {
  private readonly aws: AwsClient;
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly forcePathStyle: boolean;
  private readonly timeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly pingMaxRetries: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly deleteConcurrency: number;
  private readonly fetcher: typeof fetch;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;

  constructor(config: S3BlobConfig) {
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.bucket = config.bucket;
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    const pingTimeout =
      config.pingTimeoutMs !== undefined && Number.isFinite(config.pingTimeoutMs)
        ? config.pingTimeoutMs
        : 4_000;
    this.pingTimeoutMs = Math.max(10, Math.min(30_000, Math.floor(pingTimeout)));
    const pingRetries =
      config.pingMaxRetries !== undefined && Number.isFinite(config.pingMaxRetries)
        ? config.pingMaxRetries
        : 1;
    this.pingMaxRetries = Math.max(0, Math.min(3, Math.floor(pingRetries)));
    this.maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? 2));
    this.retryBaseDelayMs = Math.max(0, Math.min(5_000, config.retryBaseDelayMs ?? 150));
    this.deleteConcurrency = Math.max(1, Math.min(32, config.deleteConcurrency ?? 8));
    this.fetcher = config.fetcher ?? fetch;
    this.metrics = config.metrics;
    this.logger = config.logger;
    this.aws = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region ?? 'auto',
      service: 's3',
    });
  }

  async init(): Promise<void> {
    // S3 bucket existence is provisioned by infrastructure; no-op at cold start.
  }

  private buildObjectUrl(objectKey: string): string {
    const cleanKey = objectKey.replace(/^\/+/, '');
    if (this.forcePathStyle) {
      return `${this.endpoint}/${this.bucket}/${cleanKey}`;
    }
    const url = new URL(this.endpoint);
    url.hostname = `${this.bucket}.${url.hostname}`;
    url.pathname = `/${cleanKey}`;
    return url.toString();
  }

  private buildBucketUrl(): string {
    if (this.forcePathStyle) {
      return `${this.endpoint}/${this.bucket}`;
    }
    const url = new URL(this.endpoint);
    url.hostname = `${this.bucket}.${url.hostname}`;
    url.pathname = '/';
    return url.toString();
  }

  private observeOp(op: string, startMs: number, status: 'ok' | 'error'): void {
    const durSec = (performance.now() - startMs) / 1000;
    this.metrics
      ?.histogram(
        'prooftrace_storage_query_duration_seconds',
        'Storage backend operation duration in seconds',
        DEFAULT_QUERY_BUCKETS_SEC
      )
      .observe(durSec, { store: 's3', operation: op, status });
  }

  private async fetchWithTimeout(req: Request, timeoutMs = this.timeoutMs): Promise<Response> {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return this.fetcher(new Request(req, { signal: AbortSignal.timeout(timeoutMs) }));
    }
    return this.fetcher(req);
  }

  private async sleepBackoff(attempt: number): Promise<void> {
    if (this.retryBaseDelayMs <= 0) return;
    const base = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
    const jitter = Math.floor(Math.random() * Math.max(10, Math.round(base * 0.25)));
    await new Promise((r) => setTimeout(r, base + jitter));
  }

  async putChunk(objectKey: string, gzipData: Uint8Array): Promise<void> {
    const start = performance.now();
    const targetUrl = this.buildObjectUrl(objectKey);
    const totalAttempts = this.maxRetries + 1;

    try {
      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        try {
          const signed = await this.aws.sign(targetUrl, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/gzip',
              'Content-Length': String(gzipData.byteLength),
            },
            body: gzipData as unknown as BodyInit,
          });

          const res = await this.fetchWithTimeout(signed);
          if (res.ok) {
            this.observeOp('put_chunk', start, 'ok');
            return;
          }
          const body = await res.text().catch(() => '');
          const retryable = RETRYABLE_S3_STATUSES.has(res.status);
          if (retryable && attempt < totalAttempts) {
            this.logger?.warn('S3 putChunk transient error; retrying', {
              object_key: objectKey,
              status: res.status,
              attempt,
              max_attempts: totalAttempts,
              bytes: gzipData.byteLength,
            });
            await this.sleepBackoff(attempt);
            continue;
          }
          throw new Error(`S3 putChunk failed (${res.status}): ${body.slice(0, 200)}`);
        } catch (err) {
          const isHttpError = err instanceof Error && err.message.startsWith('S3 putChunk failed (');
          if (!isHttpError && attempt < totalAttempts) {
            this.logger?.warn('S3 putChunk network error; retrying', {
              object_key: objectKey,
              attempt,
              max_attempts: totalAttempts,
              bytes: gzipData.byteLength,
              err,
            });
            await this.sleepBackoff(attempt);
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      this.observeOp('put_chunk', start, 'error');
      this.logger?.error('S3 putChunk failed', { object_key: objectKey, bytes: gzipData.byteLength, err });
      throw err;
    }
  }

  async getChunk(objectKey: string): Promise<Uint8Array | null> {
    const start = performance.now();
    const targetUrl = this.buildObjectUrl(objectKey);
    const totalAttempts = this.maxRetries + 1;

    try {
      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        try {
          const signed = await this.aws.sign(targetUrl, { method: 'GET' });
          const res = await this.fetchWithTimeout(signed);
          if (res.status === 404) {
            this.observeOp('get_chunk', start, 'ok');
            return null;
          }
          if (res.ok) {
            const bytes = new Uint8Array(await res.arrayBuffer());
            this.observeOp('get_chunk', start, 'ok');
            return bytes;
          }
          const retryable = RETRYABLE_S3_STATUSES.has(res.status);
          if (retryable && attempt < totalAttempts) {
            this.logger?.warn('S3 getChunk transient error; retrying', {
              object_key: objectKey,
              status: res.status,
              attempt,
              max_attempts: totalAttempts,
            });
            await this.sleepBackoff(attempt);
            continue;
          }
          throw new Error(`S3 getChunk failed (${res.status})`);
        } catch (err) {
          const isHttpError = err instanceof Error && err.message.startsWith('S3 getChunk failed (');
          if (!isHttpError && attempt < totalAttempts) {
            this.logger?.warn('S3 getChunk network error; retrying', {
              object_key: objectKey,
              attempt,
              max_attempts: totalAttempts,
              err,
            });
            await this.sleepBackoff(attempt);
            continue;
          }
          throw err;
        }
      }
      throw new Error('S3 getChunk exhausted retries');
    } catch (err) {
      this.observeOp('get_chunk', start, 'error');
      this.logger?.warn('S3 getChunk failed', { object_key: objectKey, err });
      throw err;
    }
  }

  private buildDeleteObjectsUrl(): string {
    const base = this.buildBucketUrl();
    return base.includes('?') ? `${base}&delete` : `${base}?delete`;
  }

  private escapeXml(val: string): string {
    return val
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private async deleteChunksIndividually(objectKeys: string[]): Promise<void> {
    let cursor = 0;
    const worker = async () => {
      while (cursor < objectKeys.length) {
        const key = objectKeys[cursor++];
        const targetUrl = this.buildObjectUrl(key);
        const signed = await this.aws.sign(targetUrl, { method: 'DELETE' });
        const res = await this.fetchWithTimeout(signed, 10_000);
        if (!res.ok && res.status !== 404) {
          throw new Error(`S3 deleteChunk failed (${res.status}) for ${key}`);
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(this.deleteConcurrency, objectKeys.length) },
      () => worker()
    );
    await Promise.all(workers);
  }

  async deleteChunks(objectKeys: string[]): Promise<void> {
    if (objectKeys.length === 0) return;
    const start = performance.now();

    try {
      if (objectKeys.length === 1) {
        await this.deleteChunksIndividually(objectKeys);
        this.observeOp('delete_chunks', start, 'ok');
        return;
      }

      const BATCH_LIMIT = 1000;
      const deleteUrl = this.buildDeleteObjectsUrl();
      for (let i = 0; i < objectKeys.length; i += BATCH_LIMIT) {
        const slice = objectKeys.slice(i, i + BATCH_LIMIT);
        const xmlBody =
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>' +
          slice
            .map((k) => `<Object><Key>${this.escapeXml(k.replace(/^\/+/, ''))}</Key></Object>`)
            .join('') +
          '</Delete>';
        const bodyBytes = new TextEncoder().encode(xmlBody);
        const contentMd5 = crypto.createHash('md5').update(bodyBytes).digest('base64');

        const signed = await this.aws.sign(deleteUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/xml',
            'Content-MD5': contentMd5,
            'Content-Length': String(bodyBytes.byteLength),
          },
          body: bodyBytes as unknown as BodyInit,
        });
        const res = await this.fetchWithTimeout(signed, 15_000);
        if (res.status === 400 || res.status === 405 || res.status === 501) {
          // Fallback for S3 gateways that do not support multi-object POST ?delete
          await this.deleteChunksIndividually(slice);
          continue;
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`S3 batch DeleteObjects failed (${res.status}): ${text.slice(0, 200)}`);
        }
      }

      this.observeOp('delete_chunks', start, 'ok');
    } catch (err) {
      this.observeOp('delete_chunks', start, 'error');
      this.logger?.error('S3 deleteChunks failed', { count: objectKeys.length, err });
      throw err;
    }
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    const totalAttempts = this.pingMaxRetries + 1;
    let lastError = 'unreachable';

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      try {
        const signed = await this.aws.sign(this.buildBucketUrl(), { method: 'HEAD' });
        const res = await this.fetchWithTimeout(signed, this.pingTimeoutMs);
        await res.body?.cancel().catch(() => {});
        const latency_ms = Number((performance.now() - start).toFixed(2));
        if (res.ok || res.status === 403) {
          // 403 on bucket HEAD is expected for object-scoped R2/S3 credentials while endpoint is healthy
          return { ok: true, latency_ms };
        }
        lastError = `HTTP ${res.status}`;
        if (RETRYABLE_S3_STATUSES.has(res.status) && attempt < totalAttempts) {
          this.logger?.warn('S3 ping transient error; retrying', {
            status: res.status,
            attempt,
            max_attempts: totalAttempts,
          });
          await this.sleepBackoff(attempt);
          continue;
        }
        return { ok: false, latency_ms, error: lastError };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt < totalAttempts) {
          this.logger?.warn('S3 ping network error; retrying', {
            attempt,
            max_attempts: totalAttempts,
            err,
          });
          await this.sleepBackoff(attempt);
          continue;
        }
      }
    }

    return {
      ok: false,
      latency_ms: Number((performance.now() - start).toFixed(2)),
      error: lastError,
    };
  }
}

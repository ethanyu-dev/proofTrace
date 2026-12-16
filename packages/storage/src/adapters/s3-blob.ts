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
  deleteConcurrency?: number;
  fetcher?: typeof fetch;
  metrics?: MetricsRegistry;
  logger?: StructuredLogger;
}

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
  private readonly deleteConcurrency: number;
  private readonly fetcher: typeof fetch;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;

  constructor(config: S3BlobConfig) {
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.bucket = config.bucket;
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.timeoutMs = config.timeoutMs ?? 15_000;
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

  async putChunk(objectKey: string, gzipData: Uint8Array): Promise<void> {
    const start = performance.now();
    const targetUrl = this.buildObjectUrl(objectKey);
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
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`S3 putChunk failed (${res.status}): ${body.slice(0, 200)}`);
      }
      this.observeOp('put_chunk', start, 'ok');
    } catch (err) {
      this.observeOp('put_chunk', start, 'error');
      this.logger?.error('S3 putChunk failed', { object_key: objectKey, bytes: gzipData.byteLength, err });
      throw err;
    }
  }

  async getChunk(objectKey: string): Promise<Uint8Array | null> {
    const start = performance.now();
    const targetUrl = this.buildObjectUrl(objectKey);
    try {
      const signed = await this.aws.sign(targetUrl, { method: 'GET' });
      const res = await this.fetchWithTimeout(signed);
      if (res.status === 404) {
        this.observeOp('get_chunk', start, 'ok');
        return null;
      }
      if (!res.ok) {
        throw new Error(`S3 getChunk failed (${res.status})`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      this.observeOp('get_chunk', start, 'ok');
      return bytes;
    } catch (err) {
      this.observeOp('get_chunk', start, 'error');
      this.logger?.warn('S3 getChunk failed', { object_key: objectKey, err });
      throw err;
    }
  }

  async deleteChunks(objectKeys: string[]): Promise<void> {
    if (objectKeys.length === 0) return;
    const start = performance.now();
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

    try {
      const workers = Array.from(
        { length: Math.min(this.deleteConcurrency, objectKeys.length) },
        () => worker()
      );
      await Promise.all(workers);
      this.observeOp('delete_chunks', start, 'ok');
    } catch (err) {
      this.observeOp('delete_chunks', start, 'error');
      this.logger?.error('S3 deleteChunks failed', { count: objectKeys.length, err });
      throw err;
    }
  }

  async ping(): Promise<DependencyHealth> {
    const start = performance.now();
    try {
      const signed = await this.aws.sign(this.buildBucketUrl(), { method: 'HEAD' });
      const res = await this.fetchWithTimeout(signed, 5_000);
      const latency_ms = Number((performance.now() - start).toFixed(2));
      if (res.ok || res.status === 403 || res.status === 404) {
        // 403 on bucket HEAD can happen with object-scoped keys while endpoint is reachable
        return { ok: res.ok, latency_ms, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
      }
      return { ok: false, latency_ms, error: `HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

import { AwsClient } from 'aws4fetch';
import type { ReplayBlobStore } from '../interfaces.js';

export interface S3BlobConfig {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com or http://minio:9000
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  fetcher?: typeof fetch;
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
  private readonly fetcher: typeof fetch;

  constructor(config: S3BlobConfig) {
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.bucket = config.bucket;
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.fetcher = config.fetcher ?? fetch;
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

  async putChunk(objectKey: string, gzipData: Uint8Array): Promise<void> {
    const targetUrl = this.buildObjectUrl(objectKey);
    const signed = await this.aws.sign(targetUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Length': String(gzipData.byteLength),
      },
      body: gzipData as unknown as BodyInit,
    });

    const res = await this.fetcher(signed);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`S3 putChunk failed (${res.status}): ${body.slice(0, 200)}`);
    }
  }

  async getChunk(objectKey: string): Promise<Uint8Array | null> {
    const targetUrl = this.buildObjectUrl(objectKey);
    const signed = await this.aws.sign(targetUrl, { method: 'GET' });
    const res = await this.fetcher(signed);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 getChunk failed (${res.status})`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async deleteChunks(objectKeys: string[]): Promise<void> {
    await Promise.all(
      objectKeys.map(async (key) => {
        const targetUrl = this.buildObjectUrl(key);
        const signed = await this.aws.sign(targetUrl, { method: 'DELETE' });
        const res = await this.fetcher(signed);
        if (!res.ok && res.status !== 404) {
          throw new Error(`S3 deleteChunk failed (${res.status}) for ${key}`);
        }
      })
    );
  }
}

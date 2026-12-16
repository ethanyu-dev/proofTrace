import fs from 'node:fs/promises';
import path from 'node:path';
import type { ReplayBlobStore } from '../interfaces.js';

/**
 * Local filesystem ReplayBlobStore for zero-dep local development and CI tests.
 * Uses the exact same S3 object key layout: replays/{project_id}/{date}/{session_id}/{chunk}.json.gz
 */
export class LocalFsReplayBlobStore implements ReplayBlobStore {
  constructor(private readonly baseDir: string) {}

  async init(): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true });
  }

  private resolveSafePath(objectKey: string): string {
    const clean = objectKey.replace(/^\/+/, '').replace(/\.\./g, '_');
    const resolved = path.resolve(this.baseDir, clean);
    const root = path.resolve(this.baseDir);
    if (!resolved.startsWith(root)) {
      throw new Error('Invalid object key path traversal');
    }
    return resolved;
  }

  async putChunk(objectKey: string, gzipData: Uint8Array): Promise<void> {
    const filePath = this.resolveSafePath(objectKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, gzipData);
  }

  async getChunk(objectKey: string): Promise<Uint8Array | null> {
    const filePath = this.resolveSafePath(objectKey);
    try {
      const buf = await fs.readFile(filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async deleteChunks(objectKeys: string[]): Promise<void> {
    await Promise.all(
      objectKeys.map(async (key) => {
        const filePath = this.resolveSafePath(key);
        await fs.rm(filePath, { force: true });
      })
    );
  }

  async ping(): Promise<{ ok: boolean; latency_ms: number; error?: string }> {
    const start = performance.now();
    try {
      await fs.access(this.baseDir);
      return { ok: true, latency_ms: Number((performance.now() - start).toFixed(2)) };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

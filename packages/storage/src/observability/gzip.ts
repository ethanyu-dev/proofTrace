import { createGunzip } from 'node:zlib';

export class GzipValidationError extends Error {
  constructor(
    public readonly code: 'INVALID_GZIP' | 'DECOMPRESSED_LIMIT_EXCEEDED',
    message: string
  ) {
    super(message);
    this.name = 'GzipValidationError';
  }
}

/**
 * Off-main-thread streaming gunzip with strict incremental byte-limit enforcement.
 * Immediately aborts decompression the moment output exceeds `maxOutputBytes`
 * (preventing zip-bomb OOM and avoiding main-thread Event Loop stalls).
 */
export async function safeGunzipStreamWithLimit(
  compressed: Uint8Array,
  maxOutputBytes: number
): Promise<Uint8Array> {
  if (compressed.byteLength < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new GzipValidationError('INVALID_GZIP', 'Invalid gzip header');
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const gunzip = createGunzip({ chunkSize: 16 * 1024 });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxOutputBytes) {
        fail(
          new GzipValidationError(
            'DECOMPRESSED_LIMIT_EXCEEDED',
            `Decompressed payload exceeds ${maxOutputBytes} byte safety limit`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('error', (err) => {
      if (err instanceof GzipValidationError) {
        fail(err);
      } else {
        fail(new GzipValidationError('INVALID_GZIP', `Invalid gzip stream: ${err.message}`));
      }
    });

    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      const merged = Buffer.concat(chunks, totalBytes);
      resolve(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
    });

    gunzip.end(Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  });
}

/**
 * Zero-buffering streaming gzip validator with strict incremental byte-limit enforcement.
 * Validates gzip integrity and decompressed size without retaining decompressed chunks
 * or allocating a contiguous output buffer — ideal for `/v1/r` replay chunk ingestion.
 */
export async function validateGzipStreamWithLimit(
  compressed: Uint8Array,
  maxOutputBytes: number
): Promise<number> {
  if (compressed.byteLength < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new GzipValidationError('INVALID_GZIP', 'Invalid gzip header');
  }

  return new Promise<number>((resolve, reject) => {
    const gunzip = createGunzip({ chunkSize: 64 * 1024 });
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxOutputBytes) {
        fail(
          new GzipValidationError(
            'DECOMPRESSED_LIMIT_EXCEEDED',
            `Decompressed payload exceeds ${maxOutputBytes} byte safety limit`
          )
        );
      }
    });

    gunzip.on('error', (err) => {
      if (err instanceof GzipValidationError) {
        fail(err);
      } else {
        fail(new GzipValidationError('INVALID_GZIP', `Invalid gzip stream: ${err.message}`));
      }
    });

    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(totalBytes);
    });

    gunzip.end(Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  });
}

import { gzipSync, strToU8 } from 'fflate';
import type {
  BatchEnvelope,
  RawTelemetryEvent,
  RemoteSdkConfig,
  ReplayMode,
} from '@prooftrace/protocol';

const VALID_REPLAY_MODES = new Set<ReplayMode>(['off', 'sample', 'on_error', 'always']);

function parseRemoteSdkConfig(payload: unknown): RemoteSdkConfig | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as { config?: unknown }).config;
  if (!raw || typeof raw !== 'object') return null;
  const mode = (raw as { replay_mode?: unknown }).replay_mode;
  const rawRate = (raw as { replay_sample_rate?: unknown }).replay_sample_rate;
  if (typeof mode !== 'string' || !VALID_REPLAY_MODES.has(mode as ReplayMode)) return null;
  if (
    rawRate === undefined ||
    rawRate === null ||
    (typeof rawRate === 'string' && rawRate.trim() === '')
  ) {
    return null;
  }
  const rate = Number(rawRate);
  if (!Number.isFinite(rate)) return null;
  return {
    replay_mode: mode as ReplayMode,
    replay_sample_rate: Math.max(0, Math.min(1, rate)),
  };
}

const IDB_NAME = 'prooftrace_offline_v1';
const IDB_STORE = 'pending_batches';
const MAX_OFFLINE_BATCHES = 50;
const BEACON_MAX_BYTES = 60 * 1024; // Safe ceiling under 64KB browser limit

export interface TransportConfig {
  endpoint: string;
  apiKey: string;
  batchSize: number;
  flushIntervalMs: number;
  debug?: boolean;
  getEnvelopeBase: () => Omit<BatchEnvelope, 'events' | 'sent_at'>;
  onRemoteConfig?: (config: RemoteSdkConfig) => void;
}

/**
 * Compresses string or bytes using native off-thread CompressionStream('gzip') when available,
 * seamlessly falling back to fflate.gzipSync in older browsers or jsdom test environments.
 */
export async function compressGzipAsync(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? strToU8(data) : data;
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      void writer.write(bytes as unknown as BufferSource);
      void writer.close();
      const chunks: Uint8Array[] = [];
      const reader = cs.readable.getReader();
      let totalLen = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
      const out = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      return out;
    } catch {
      // Fallback below
    }
  }
  return gzipSync(bytes, { level: 6 });
}

class OfflineIdbQueue {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private open(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve) => {
        try {
          const req = indexedDB.open(IDB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
              db.createObjectStore(IDB_STORE, { keyPath: 'id', autoIncrement: true });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  async push(envelope: BatchEnvelope): Promise<void> {
    const db = await this.open();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const countReq = store.count();
        countReq.onsuccess = () => {
          if (countReq.result >= MAX_OFFLINE_BATCHES) {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
              if (cursorReq.result) cursorReq.result.delete();
            };
          }
          store.add({ payload: envelope, createdAt: Date.now() });
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async drainAll(): Promise<BatchEnvelope[]> {
    const db = await this.open();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const getAllReq = store.getAll();
        getAllReq.onsuccess = () => {
          const rows = (getAllReq.result ?? []) as Array<{ payload: BatchEnvelope }>;
          store.clear();
          resolve(rows.map((r) => r.payload));
        };
        getAllReq.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }
}

export class EventTransport {
  private queue: RawTelemetryEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly offlineQueue = new OfflineIdbQueue();
  private readonly nativeFetch: typeof fetch;
  private onlineListener: (() => void) | null = null;
  private retryAttempts = 0;
  private inFlightFlushes = new Set<Promise<void>>();

  constructor(private readonly config: TransportConfig) {
    // Capture unpatched native fetch BEFORE NetworkPlugin monkey-patches window.fetch!
    this.nativeFetch =
      typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : fetch;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.queue.length > 0) {
        void this.flush(false);
      }
    }, this.config.flushIntervalMs);

    if (typeof window !== 'undefined') {
      this.onlineListener = () => {
        void this.drainOffline();
      };
      window.addEventListener('online', this.onlineListener);
      // Opportunistically drain leftover batches from previous sessions
      void this.drainOffline();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.onlineListener && typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineListener);
      this.onlineListener = null;
    }
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  enqueue(event: RawTelemetryEvent): void {
    this.queue.push(event);
    if (this.queue.length >= this.config.batchSize) {
      void this.flush(false);
    }
  }

  async flush(useBeacon = false): Promise<void> {
    if (this.queue.length === 0) {
      if (this.inFlightFlushes.size > 0) {
        await Promise.all(Array.from(this.inFlightFlushes));
      }
      return;
    }

    const batch = this.queue.splice(0, this.queue.length);
    const base = this.config.getEnvelopeBase();
    const envelope: BatchEnvelope = {
      ...base,
      sent_at: Date.now(),
      events: batch,
    };

    const delivery = (async () => {
      const ok = await this.deliverEnvelope(envelope, useBeacon);
      if (!ok && !useBeacon) {
        await this.offlineQueue.push(envelope);
      }
    })();

    this.inFlightFlushes.add(delivery);
    try {
      await delivery;
      if (this.inFlightFlushes.size > 1) {
        await Promise.all(Array.from(this.inFlightFlushes));
      }
    } finally {
      this.inFlightFlushes.delete(delivery);
    }
  }

  private async drainOffline(): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const pending = await this.offlineQueue.drainAll();
    for (const env of pending) {
      const ok = await this.deliverEnvelope({ ...env, sent_at: Date.now() }, false);
      if (!ok) {
        await this.offlineQueue.push(env);
        break;
      }
    }
  }

  private async deliverEnvelope(envelope: BatchEnvelope, useBeacon: boolean): Promise<boolean> {
    const url = `${this.config.endpoint.replace(/\/+$/, '')}/v1/e`;
    const jsonStr = JSON.stringify(envelope);

    // On pagehide/visibilitychange: sendBeacon with text/plain avoids CORS preflight!
    if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([jsonStr], { type: 'text/plain;charset=UTF-8' });
      if (blob.size <= BEACON_MAX_BYTES) {
        const sent = navigator.sendBeacon(url, blob);
        if (sent) return true;
      }
    }

    try {
      const shouldGzip = !useBeacon && jsonStr.length > 1024;
      let body: BodyInit = jsonStr;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      if (shouldGzip) {
        const gz = await compressGzipAsync(jsonStr);
        body = gz as unknown as BodyInit;
        headers['Content-Encoding'] = 'gzip';
      }

      const res = await this.nativeFetch(url, {
        method: 'POST',
        headers,
        body,
        keepalive: useBeacon || jsonStr.length <= BEACON_MAX_BYTES,
      });

      if (res.ok || res.status === 202) {
        this.retryAttempts = 0;
        if (this.config.onRemoteConfig && typeof res.json === 'function') {
          const data = await res.json().catch(() => null);
          const remoteCfg = parseRemoteSdkConfig(data);
          if (remoteCfg) this.config.onRemoteConfig(remoteCfg);
        }
        return true;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // Non-retriable validation error
        return true;
      }
    } catch {
      this.retryAttempts++;
    }
    return false;
  }

  async sendReplayChunk(
    meta: {
      sessionId: string;
      tabId: string;
      chunkIndex: number;
      startClientTs: number;
      endClientTs: number;
      hasFullSnapshot: boolean;
      eventsCount: number;
    },
    gzipPayload: Uint8Array
  ): Promise<boolean> {
    const url = `${this.config.endpoint.replace(/\/+$/, '')}/v1/r`;
    try {
      const res = await this.nativeFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/gzip',
          'X-Api-Key': this.config.apiKey,
          'X-Session-Id': meta.sessionId,
          'X-Tab-Id': meta.tabId,
          'X-Chunk-Index': String(meta.chunkIndex),
          'X-Start-Client-Ts': String(meta.startClientTs),
          'X-End-Client-Ts': String(meta.endClientTs),
          'X-Has-Full-Snapshot': meta.hasFullSnapshot ? '1' : '0',
          'X-Events-Count': String(meta.eventsCount),
        },
        body: gzipPayload as unknown as BodyInit,
        keepalive: gzipPayload.byteLength <= BEACON_MAX_BYTES,
      });
      if (res.ok || res.status === 202) {
        if (this.config.onRemoteConfig && typeof res.json === 'function') {
          const data = await res.json().catch(() => null);
          const remoteCfg = parseRemoteSdkConfig(data);
          if (remoteCfg) this.config.onRemoteConfig(remoteCfg);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async fetchRemoteConfig(): Promise<RemoteSdkConfig | null> {
    const url = `${this.config.endpoint.replace(/\/+$/, '')}/v1/config`;
    try {
      const res = await this.nativeFetch(url, {
        method: 'GET',
        headers: {
          'X-Api-Key': this.config.apiKey,
        },
      });
      if (!res.ok || typeof res.json !== 'function') return null;
      const data = await res.json().catch(() => null);
      const remoteCfg = parseRemoteSdkConfig(data);
      if (remoteCfg) {
        this.config.onRemoteConfig?.(remoteCfg);
      }
      return remoteCfg;
    } catch {
      return null;
    }
  }
}

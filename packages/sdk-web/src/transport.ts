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
  const result: RemoteSdkConfig = {
    replay_mode: mode as ReplayMode,
    replay_sample_rate: Math.max(0, Math.min(1, rate)),
  };
  const rawNetSample = (raw as { network_health_sample_rate?: unknown }).network_health_sample_rate;
  if (typeof rawNetSample === 'number' && Number.isFinite(rawNetSample)) {
    result.network_health_sample_rate = Math.max(0, Math.min(1, rawNetSample));
  }
  const rawTriggerFrust = (raw as { replay_trigger_on_frustration?: unknown }).replay_trigger_on_frustration;
  if (typeof rawTriggerFrust === 'boolean') {
    result.replay_trigger_on_frustration = rawTriggerFrust;
  }
  const rawVitalsSample = (raw as { vitals_sample_rate?: unknown }).vitals_sample_rate;
  if (typeof rawVitalsSample === 'number' && Number.isFinite(rawVitalsSample)) {
    result.vitals_sample_rate = Math.max(0, Math.min(1, rawVitalsSample));
  }
  const rawIgnore = (raw as { error_ignore_patterns?: unknown }).error_ignore_patterns;
  if (Array.isArray(rawIgnore)) {
    result.error_ignore_patterns = rawIgnore
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .slice(0, 50);
  }
  return result;
}

const IDB_NAME = 'prooftrace_offline_v1';
const IDB_STORE = 'pending_batches';
const MAX_OFFLINE_BATCHES = 50;
const MAX_EVENTS_PER_ENVELOPE = 200;
const BEACON_MAX_BYTES = 60 * 1024; // Safe ceiling under 64KB UTF-8 browser limit
const MAX_RETRY_BACKOFF_MS = 60_000;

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
      const writePromise = writer
        .write(bytes as unknown as BufferSource)
        .then(() => writer.close())
        .catch(() => {
          // Handled by stream reader failure fallback
        });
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
      await writePromise;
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

interface StoredOfflineBatch {
  id: IDBValidKey;
  payload: BatchEnvelope;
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

  /**
   * Non-destructively reads all queued batches with their IDB keys so entries are only
   * deleted AFTER confirmed server delivery (prevents dropping batches #2..N on failure).
   */
  async peekAll(): Promise<StoredOfflineBatch[]> {
    const db = await this.open();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const rows: StoredOfflineBatch[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            const val = cursor.value as { payload?: BatchEnvelope };
            if (val?.payload) {
              rows.push({ id: cursor.key, payload: val.payload });
            }
            cursor.continue();
          } else {
            resolve(rows);
          }
        };
        cursorReq.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  async deleteKey(id: IDBValidKey): Promise<void> {
    const db = await this.open();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export class EventTransport {
  private queue: RawTelemetryEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly offlineQueue = new OfflineIdbQueue();
  private readonly nativeFetch: typeof fetch;
  private onlineListener: (() => void) | null = null;
  private retryAttempts = 0;
  private drainingOffline = false;
  private inFlightFlushes = new Set<Promise<void>>();

  constructor(private readonly config: TransportConfig) {
    // Capture unpatched native fetch BEFORE NetworkPlugin monkey-patches window.fetch!
    this.nativeFetch =
      typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : fetch;
  }

  start(): void {
    if (this.timer || typeof window === 'undefined') return;
    this.timer = setInterval(() => {
      if (this.queue.length > 0) {
        void this.flush(false);
      }
    }, this.config.flushIntervalMs);

    this.onlineListener = () => {
      this.retryAttempts = 0;
      void this.drainOffline();
    };
    window.addEventListener('online', this.onlineListener);
    // Opportunistically drain leftover batches from previous sessions
    void this.drainOffline();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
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

  private scheduleRetry(retryAfterMs?: number): void {
    if (typeof window === 'undefined' || this.retryTimer) return;
    const expDelay = Math.min(MAX_RETRY_BACKOFF_MS, 2_000 * 2 ** Math.min(this.retryAttempts, 5));
    const jitter = Math.floor(Math.random() * 500);
    const delay = Math.max(expDelay + jitter, retryAfterMs ?? 0);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drainOffline();
    }, delay);
  }

  async flush(useBeacon = false): Promise<void> {
    if (this.queue.length === 0) {
      if (this.inFlightFlushes.size > 0) {
        await Promise.all(Array.from(this.inFlightFlushes));
      }
      return;
    }

    const allEvents = this.queue.splice(0, this.queue.length);
    const base = this.config.getEnvelopeBase();

    // Respect protocol MAX_EVENTS_PER_BATCH (200) per envelope
    const slices: RawTelemetryEvent[][] = [];
    for (let i = 0; i < allEvents.length; i += MAX_EVENTS_PER_ENVELOPE) {
      slices.push(allEvents.slice(i, i + MAX_EVENTS_PER_ENVELOPE));
    }

    const delivery = (async () => {
      for (const batch of slices) {
        const envelope: BatchEnvelope = {
          ...base,
          sent_at: Date.now(),
          events: batch,
        };
        const res = await this.deliverEnvelope(envelope, useBeacon);
        if (!res.ok) {
          await this.offlineQueue.push(envelope);
          if (!useBeacon) {
            this.scheduleRetry(res.retryAfterMs);
          }
        }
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
    if (this.drainingOffline) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.drainingOffline = true;
    try {
      const pending = await this.offlineQueue.peekAll();
      for (const item of pending) {
        const res = await this.deliverEnvelope({ ...item.payload, sent_at: Date.now() }, false);
        if (res.ok) {
          await this.offlineQueue.deleteKey(item.id);
        } else {
          // Leave this and all remaining items intact in IDB and retry with backoff
          this.scheduleRetry(res.retryAfterMs);
          break;
        }
      }
    } finally {
      this.drainingOffline = false;
    }
  }

  private async deliverEnvelope(
    envelope: BatchEnvelope,
    useBeacon: boolean
  ): Promise<{ ok: boolean; retryAfterMs?: number }> {
    const url = `${this.config.endpoint.replace(/\/+$/, '')}/v1/e`;
    const jsonStr = JSON.stringify(envelope);
    const utf8Bytes = strToU8(jsonStr);
    const fitsKeepalive = utf8Bytes.byteLength <= BEACON_MAX_BYTES;

    // On pagehide/visibilitychange: sendBeacon with text/plain avoids CORS preflight!
    if (
      useBeacon &&
      fitsKeepalive &&
      typeof navigator !== 'undefined' &&
      typeof navigator.sendBeacon === 'function'
    ) {
      const blob = new Blob([jsonStr], { type: 'text/plain;charset=UTF-8' });
      if (blob.size <= BEACON_MAX_BYTES) {
        const sent = navigator.sendBeacon(url, blob);
        if (sent) return { ok: true };
      }
    }

    try {
      const shouldGzip = !useBeacon && utf8Bytes.byteLength > 1024;
      let body: BodyInit = jsonStr;
      let bodyByteLength = utf8Bytes.byteLength;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Api-Key': this.config.apiKey,
      };

      if (shouldGzip) {
        const gz = await compressGzipAsync(utf8Bytes);
        body = gz as unknown as BodyInit;
        bodyByteLength = gz.byteLength;
        headers['Content-Encoding'] = 'gzip';
      }

      // Never pass keepalive: true when body exceeds 60KB UTF-8 (browsers throw TypeError >64KB)
      const canKeepalive = bodyByteLength <= BEACON_MAX_BYTES;
      const res = await this.nativeFetch(url, {
        method: 'POST',
        headers,
        body,
        keepalive: canKeepalive,
      });

      if (res.ok || res.status === 202) {
        this.retryAttempts = 0;
        if (this.config.onRemoteConfig && typeof res.json === 'function') {
          const data = await res.json().catch(() => null);
          const remoteCfg = parseRemoteSdkConfig(data);
          if (remoteCfg) this.config.onRemoteConfig(remoteCfg);
        }
        return { ok: true };
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // Non-retriable validation error
        return { ok: true };
      }
      this.retryAttempts++;
      const retryAfterSec = Number(res.headers?.get?.('retry-after') || 0);
      return {
        ok: false,
        retryAfterMs: Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined,
      };
    } catch {
      this.retryAttempts++;
      return { ok: false };
    }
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

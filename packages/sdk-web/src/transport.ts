import { gzipSync, strToU8 } from 'fflate';
import type {
  BatchEnvelope,
  RawTelemetryEvent,
  RemoteSdkConfig,
  RemoteSecuritySdkConfig,
  ReplayMode,
  SecurityDirective,
  SecurityRiskAction,
  SecuritySeverity,
} from '@prooftrace/protocol';
import type { CircuitBreakerConfig } from './types.js';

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
  const rawNetIgnore = (raw as { network_ignore_urls?: unknown }).network_ignore_urls;
  if (Array.isArray(rawNetIgnore)) {
    result.network_ignore_urls = rawNetIgnore
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map((p) => p.trim())
      .slice(0, 100);
  }
  const rawTriggerFrust = (raw as { replay_trigger_on_frustration?: unknown }).replay_trigger_on_frustration;
  if (typeof rawTriggerFrust === 'boolean') {
    result.replay_trigger_on_frustration = rawTriggerFrust;
  }
  const rawTriggerSec = (raw as { replay_trigger_on_security?: unknown }).replay_trigger_on_security;
  if (typeof rawTriggerSec === 'boolean') {
    result.replay_trigger_on_security = rawTriggerSec;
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
  const rawSec = (raw as { security?: unknown }).security;
  if (rawSec && typeof rawSec === 'object') {
    const secObj = rawSec as Record<string, unknown>;
    const toStrArr = (v: unknown): string[] | undefined =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 256)
        : undefined;
    const secCfg: RemoteSecuritySdkConfig = {
      enabled: secObj.enabled !== false,
      ...(typeof secObj.collect_csp === 'boolean' ? { collect_csp: secObj.collect_csp } : {}),
      ...(typeof secObj.collect_dom_tamper === 'boolean'
        ? { collect_dom_tamper: secObj.collect_dom_tamper }
        : {}),
      ...(typeof secObj.collect_sri === 'boolean' ? { collect_sri: secObj.collect_sri } : {}),
      ...(typeof secObj.collect_phishing === 'boolean'
        ? { collect_phishing: secObj.collect_phishing }
        : {}),
      ...(typeof secObj.collect_exfil === 'boolean' ? { collect_exfil: secObj.collect_exfil } : {}),
      ...(typeof secObj.collect_bot_signals === 'boolean'
        ? { collect_bot_signals: secObj.collect_bot_signals }
        : {}),
      ...(typeof secObj.replay_on_security === 'boolean'
        ? { replay_on_security: secObj.replay_on_security }
        : {}),
      ...(secObj.replay_min_severity === 'low' ||
      secObj.replay_min_severity === 'medium' ||
      secObj.replay_min_severity === 'high' ||
      secObj.replay_min_severity === 'critical'
        ? { replay_min_severity: secObj.replay_min_severity }
        : {}),
      ...(toStrArr(secObj.allowed_hosts) ? { allowed_hosts: toStrArr(secObj.allowed_hosts) } : {}),
      ...(toStrArr(secObj.allowed_script_domains)
        ? { allowed_script_domains: toStrArr(secObj.allowed_script_domains) }
        : {}),
      ...(toStrArr(secObj.allowed_connect_domains)
        ? { allowed_connect_domains: toStrArr(secObj.allowed_connect_domains) }
        : {}),
      ...(toStrArr(secObj.allowed_frame_ancestors)
        ? { allowed_frame_ancestors: toStrArr(secObj.allowed_frame_ancestors) }
        : {}),
      ...(toStrArr(secObj.sensitive_routes)
        ? { sensitive_routes: toStrArr(secObj.sensitive_routes) }
        : {}),
    };
    result.security = secCfg;
  }
  return result;
}

function parseSecurityDirective(payload: unknown): SecurityDirective | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as { security_directive?: unknown }).security_directive;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const score = Number(obj.risk_score);
  const action = obj.action;
  const level = obj.risk_level;
  if (!Number.isFinite(score) || typeof action !== 'string' || typeof level !== 'string') return null;
  return {
    risk_score: Math.max(0, Math.min(100, Math.round(score))),
    risk_level: level as SecuritySeverity,
    action: action as SecurityRiskAction,
    ...(typeof obj.force_replay === 'boolean' ? { force_replay: obj.force_replay } : {}),
    ...(typeof obj.challenge_required === 'boolean'
      ? { challenge_required: obj.challenge_required }
      : {}),
    ...(typeof obj.step_up_required === 'boolean'
      ? { step_up_required: obj.step_up_required }
      : {}),
    ...(Array.isArray(obj.reasons)
      ? { reasons: obj.reasons.filter((r): r is string => typeof r === 'string').slice(0, 5) }
      : {}),
    ...(typeof obj.ttl_sec === 'number' && Number.isFinite(obj.ttl_sec)
      ? { ttl_sec: obj.ttl_sec }
      : {}),
  };
}

function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function readResponseHeader(res: Response, name: string): string | null {
  try {
    return typeof res.headers?.get === 'function' ? res.headers.get(name) : null;
  } catch {
    return null;
  }
}

function isBrowserOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

const IDB_NAME = 'prooftrace_offline_v1';
const IDB_STORE = 'pending_batches';
const MAX_OFFLINE_BATCHES = 50;
const MAX_EVENTS_PER_ENVELOPE = 200;
const BEACON_MAX_BYTES = 60 * 1024; // Safe ceiling under 64KB UTF-8 browser limit
const MAX_RETRY_BACKOFF_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_IN_FLIGHT = 3;
const DEFAULT_MAX_QUEUE_SIZE = 500;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_BASE_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_COOLDOWN_MS = 120_000;
const DEFAULT_OFFLINE_DRAIN_INTERVAL_MS = 800;
const MAX_OFFLINE_DRAIN_DELAY_MS = 10_000;
const OFFLINE_DRAIN_TARGET_EVENTS_PER_SEC = 20;
const OFFLINE_LOCK_LEASE_MS = 30_000;
const OFFLINE_LOCK_KEY_PREFIX = 'prooftrace_offline_drain_v1_';

function hashLockScope(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted storage environment (e.g. sandboxed iframe or private browsing)
  }
  return null;
}

interface OfflineDrainLease {
  owner: string;
  expiresAt: number;
}

function readOfflineDrainLease(storage: Storage, key: string): OfflineDrainLease | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { owner?: unknown; expiresAt?: unknown };
    if (typeof parsed.owner === 'string' && typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
      return { owner: parsed.owner, expiresAt: parsed.expiresAt };
    }
  } catch {
    // Corrupted or inaccessible storage entry
  }
  return null;
}

export interface TransportConfig {
  endpoint: string;
  fallbackEndpoints?: string[];
  apiKey: string;
  batchSize: number;
  flushIntervalMs: number;
  requestTimeoutMs?: number;
  maxInFlightRequests?: number;
  maxQueueSize?: number;
  offlineDrainIntervalMs?: number;
  circuitBreaker?: CircuitBreakerConfig;
  debug?: boolean;
  getEnvelopeBase: () => Omit<BatchEnvelope, 'events' | 'sent_at'>;
  onRemoteConfig?: (config: RemoteSdkConfig) => void;
  onSecurityDirective?: (directive: SecurityDirective) => void;
}

interface RequestSlot {
  isHalfOpenProbe: boolean;
}

type RequestOutcome = 'success' | 'transient_failure' | 'non_retriable' | 'replay_rate_limited';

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
          req.onblocked = () => resolve(null);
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
        tx.onabort = () => resolve();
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
        tx.onabort = () => resolve([]);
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
        tx.onabort = () => resolve();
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
  private readonly nativeFetch: typeof fetch | null;
  private onlineListener: (() => void) | null = null;
  private retryAttempts = 0;
  private drainingOffline = false;
  private stopped = false;
  private inFlightFlushes = new Set<Promise<void>>();
  private drainSleepTimer: ReturnType<typeof setTimeout> | null = null;
  private drainSleepResolve: (() => void) | null = null;
  private readonly offlineDrainLockKey: string;
  private readonly lockOwnerId: string;
  private readonly offlineDrainIntervalMs: number;

  // Resilience controls: per-request timeout, bounded concurrency/queue, endpoint failover, circuit breaker
  private readonly endpoints: string[];
  private activeEndpointIndex = 0;
  private endpointFailures = 0;
  private failedEndpointsInRound = 0;
  private readonly requestTimeoutMs: number;
  private readonly maxInFlightRequests: number;
  private readonly maxQueueSize: number;
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private activeRequests = 0;
  private consecutiveFailures = 0;
  private openTrips = 0;
  private circuitOpenUntilTs = 0;
  private halfOpenProbeInFlight = false;
  private replayRateLimitedUntilTs = 0;

  constructor(private readonly config: TransportConfig) {
    const primary = config.endpoint.trim().replace(/\/+$/, '');
    const seen = new Set<string>([primary]);
    const list = [primary];
    for (const candidate of config.fallbackEndpoints ?? []) {
      const normalized = typeof candidate === 'string' ? candidate.trim().replace(/\/+$/, '') : '';
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      list.push(normalized);
    }
    this.endpoints = list;

    // Capture unpatched native fetch BEFORE NetworkPlugin monkey-patches window.fetch!
    this.nativeFetch =
      typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;

    this.requestTimeoutMs =
      config.requestTimeoutMs !== undefined
        ? Math.max(0, config.requestTimeoutMs)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxInFlightRequests = Math.max(1, config.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT);
    this.maxQueueSize = Math.max(1, config.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.offlineDrainIntervalMs =
      config.offlineDrainIntervalMs !== undefined && Number.isFinite(config.offlineDrainIntervalMs)
        ? Math.max(0, config.offlineDrainIntervalMs)
        : DEFAULT_OFFLINE_DRAIN_INTERVAL_MS;
    this.offlineDrainLockKey = `${OFFLINE_LOCK_KEY_PREFIX}${hashLockScope(config.apiKey)}`;
    this.lockOwnerId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    this.failureThreshold = Math.max(
      1,
      config.circuitBreaker?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
    );
    this.baseCooldownMs = Math.max(
      0,
      config.circuitBreaker?.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS
    );
    this.maxCooldownMs = Math.max(
      this.baseCooldownMs,
      config.circuitBreaker?.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS
    );
  }

  start(): void {
    this.stopped = false;
    if (this.timer || typeof window === 'undefined') return;
    this.timer = setInterval(() => {
      if (this.queue.length > 0 && this.activeRequests < this.maxInFlightRequests) {
        void this.flush(false);
      }
    }, this.config.flushIntervalMs);

    this.onlineListener = () => {
      this.retryAttempts = 0;
      if (this.circuitOpenUntilTs > 0) {
        this.circuitOpenUntilTs = Date.now();
      }
      void this.drainOffline();
    };
    window.addEventListener('online', this.onlineListener);
    // Opportunistically drain leftover batches from previous sessions
    void this.drainOffline();
  }

  stop(): void {
    this.stopped = true;
    this.cancelDrainSleep();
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

  getActiveRequestCount(): number {
    return this.activeRequests;
  }

  getActiveEndpoint(): string {
    return this.endpoints[this.activeEndpointIndex] ?? this.endpoints[0];
  }

  /**
   * Returns true while the circuit breaker is shedding load (within cooldown or while a single
   * half-open recovery probe is already in flight).
   */
  isCircuitOpen(now = Date.now()): boolean {
    if (this.circuitOpenUntilTs === 0) return false;
    if (now < this.circuitOpenUntilTs) return true;
    return this.halfOpenProbeInFlight;
  }

  /**
   * Cheap pre-check used by plugins (e.g. ReplayPlugin) to skip serialization & gzip work
   * whenever the ingest API is offline, circuit-broken, or at max in-flight concurrency.
   */
  canAttemptRequest(now = Date.now()): boolean {
    if (!this.nativeFetch) return false;
    if (isBrowserOffline()) return false;
    if (this.isCircuitOpen(now)) return false;
    if (this.activeRequests >= this.maxInFlightRequests) return false;
    return true;
  }

  /**
   * Pre-check specifically for /v1/r replay chunks that also respects active 429 cooldown windows.
   */
  canSendReplay(now = Date.now()): boolean {
    if (this.replayRateLimitedUntilTs > now) return false;
    return this.canAttemptRequest(now);
  }

  private acquireRequestSlot(): RequestSlot | null {
    const now = Date.now();
    if (!this.canAttemptRequest(now)) return null;
    const isHalfOpenProbe = this.circuitOpenUntilTs > 0;
    if (isHalfOpenProbe) {
      this.halfOpenProbeInFlight = true;
    }
    this.activeRequests += 1;
    return { isHalfOpenProbe };
  }

  private releaseRequestSlot(
    slot: RequestSlot,
    outcome: RequestOutcome,
    retryAfterMs: number | null = null
  ): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    if (slot.isHalfOpenProbe) {
      this.halfOpenProbeInFlight = false;
    }

    if (outcome === 'success') {
      const wasDegraded =
        this.openTrips > 0 || this.consecutiveFailures > 0 || this.circuitOpenUntilTs > 0;
      this.retryAttempts = 0;
      this.consecutiveFailures = 0;
      this.endpointFailures = 0;
      this.failedEndpointsInRound = 0;
      this.openTrips = 0;
      this.circuitOpenUntilTs = 0;
      if (wasDegraded && !this.stopped) {
        void this.drainOffline();
      }
      return;
    }

    if (outcome === 'replay_rate_limited') {
      // Dedicated /v1/r rate-limit backoff: never trip the global /v1/e circuit breaker or trigger failover
      return;
    }

    if (outcome === 'non_retriable') {
      // Server responded quickly (4xx validation/auth error); endpoint is reachable — never fail over
      this.retryAttempts = 0;
      this.consecutiveFailures = 0;
      this.endpointFailures = 0;
      this.failedEndpointsInRound = 0;
      this.openTrips = 0;
      this.circuitOpenUntilTs = 0;
      return;
    }

    // Transient failure (network error, timeout/abort, 5xx, 429)
    this.retryAttempts += 1;

    // Passive multi-endpoint failover before opening the circuit when backup endpoints are configured
    if (this.endpoints.length > 1) {
      if (slot.isHalfOpenProbe) {
        this.activeEndpointIndex = (this.activeEndpointIndex + 1) % this.endpoints.length;
        this.endpointFailures = 0;
      } else {
        this.endpointFailures += 1;
        const failoverThreshold = Math.min(2, this.failureThreshold);
        if (
          this.endpointFailures >= failoverThreshold &&
          this.failedEndpointsInRound < this.endpoints.length - 1
        ) {
          this.activeEndpointIndex = (this.activeEndpointIndex + 1) % this.endpoints.length;
          this.endpointFailures = 0;
          this.failedEndpointsInRound += 1;
          this.consecutiveFailures = 0;
          return;
        }
      }
    }

    this.consecutiveFailures += 1;
    if (slot.isHalfOpenProbe || this.consecutiveFailures >= this.failureThreshold) {
      this.openTrips += 1;
      const expBackoff = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * 2 ** Math.min(this.openTrips - 1, 10)
      );
      const cooldownMs =
        retryAfterMs !== null
          ? Math.min(this.maxCooldownMs, Math.max(expBackoff, retryAfterMs))
          : expBackoff;
      this.circuitOpenUntilTs = Date.now() + cooldownMs;
    }
  }

  private async fetchJsonWithTimeout(
    url: string,
    init: RequestInit,
    parseJson: boolean
  ): Promise<{ res: Response; json: unknown }> {
    const fetchFn = this.nativeFetch;
    if (!fetchFn) {
      throw new Error('fetch is unavailable');
    }

    const timeoutMs = this.requestTimeoutMs;
    const controller =
      timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const workPromise = (async () => {
      const res = await fetchFn(url, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      });
      let json: unknown = null;
      if (parseJson && (res.ok || res.status === 202) && typeof res.json === 'function') {
        json = await res.json().catch(() => null);
      }
      return { res, json };
    })();

    if (!(timeoutMs > 0)) {
      return workPromise;
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        try {
          controller?.abort();
        } catch {
          // Ignore abort errors
        }
        reject(new Error(`ProofTrace request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([workPromise, timeoutPromise]);
      settled = true;
      return result;
    } catch (err) {
      settled = true;
      // Suppress late rejection from workPromise if timeoutPromise won the race
      void workPromise.catch(() => {});
      throw err;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  enqueue(event: RawTelemetryEvent): void {
    if (this.queue.length >= this.maxQueueSize) {
      const overflow = this.queue.length - this.maxQueueSize + 1;
      this.queue.splice(0, overflow);
    }
    this.queue.push(event);
    if (this.queue.length >= this.config.batchSize && this.activeRequests < this.maxInFlightRequests) {
      void this.flush(false);
    }
  }

  private scheduleRetry(retryAfterMs?: number): void {
    if (this.stopped || typeof window === 'undefined' || this.retryTimer) return;
    const expDelay = Math.min(MAX_RETRY_BACKOFF_MS, 2_000 * 2 ** Math.min(this.retryAttempts, 5));
    const jitter = Math.floor(Math.random() * 500);
    const circuitRemaining = Math.max(0, this.circuitOpenUntilTs - Date.now());
    const delay = Math.max(expDelay + jitter, retryAfterMs ?? 0, circuitRemaining);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drainOffline();
    }, delay);
  }

  private splitForBeacon(
    base: Omit<BatchEnvelope, 'sent_at' | 'events'>,
    events: RawTelemetryEvent[]
  ): RawTelemetryEvent[][] {
    if (events.length <= 1) return [events];
    const probe: BatchEnvelope = { ...base, sent_at: Date.now(), events };
    try {
      if (strToU8(JSON.stringify(probe)).byteLength <= BEACON_MAX_BYTES) {
        return [events];
      }
    } catch {
      return [events];
    }

    const result: RawTelemetryEvent[][] = [];
    let current: RawTelemetryEvent[] = [];
    for (const ev of events) {
      const candidate = [...current, ev];
      let candidateBytes = 0;
      try {
        candidateBytes = strToU8(
          JSON.stringify({ ...base, sent_at: Date.now(), events: candidate })
        ).byteLength;
      } catch {
        candidateBytes = BEACON_MAX_BYTES + 1;
      }
      if (current.length > 0 && candidateBytes > BEACON_MAX_BYTES) {
        result.push(current);
        current = [ev];
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) {
      result.push(current);
    }
    return result;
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

    // Respect protocol MAX_EVENTS_PER_BATCH (200) per envelope, and for unload beacons also split
    // oversized payloads into <=60KB sub-envelopes so navigator.sendBeacon / keepalive succeeds.
    const slices: RawTelemetryEvent[][] = [];
    for (let i = 0; i < allEvents.length; i += MAX_EVENTS_PER_ENVELOPE) {
      const chunk = allEvents.slice(i, i + MAX_EVENTS_PER_ENVELOPE);
      if (useBeacon) {
        slices.push(...this.splitForBeacon(base, chunk));
      } else {
        slices.push(chunk);
      }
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

  private computeOfflineDrainDelayMs(lastBatchEventCount: number): number {
    if (this.offlineDrainIntervalMs <= 0) return 0;
    const proportionalMs = Math.ceil(
      (Math.max(1, lastBatchEventCount) / OFFLINE_DRAIN_TARGET_EVENTS_PER_SEC) * 1000
    );
    return Math.min(MAX_OFFLINE_DRAIN_DELAY_MS, Math.max(this.offlineDrainIntervalMs, proportionalMs));
  }

  private sleepForOfflineDrain(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      this.drainSleepResolve = resolve;
      this.drainSleepTimer = setTimeout(() => {
        this.drainSleepTimer = null;
        this.drainSleepResolve = null;
        resolve();
      }, ms);
    });
  }

  private cancelDrainSleep(): void {
    if (this.drainSleepTimer) {
      clearTimeout(this.drainSleepTimer);
      this.drainSleepTimer = null;
    }
    if (this.drainSleepResolve) {
      const resolve = this.drainSleepResolve;
      this.drainSleepResolve = null;
      resolve();
    }
  }

  /**
   * Acquires an origin-wide exclusive lock scoped to this API key so multiple open tabs never
   * concurrently drain and duplicate the same IndexedDB offline backlog.
   * Prefers the browser Web Locks API (auto-releases on tab crash) and falls back to a renewable
   * `localStorage` lease when Web Locks is unavailable.
   */
  private async withCrossTabOfflineLock(
    work: (renewLease: () => void) => Promise<void>
  ): Promise<boolean> {
    const lockName = this.offlineDrainLockKey;
    const webLocks =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & {
            locks?: {
              request?: (
                name: string,
                options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
                callback: (lock: unknown | null) => Promise<void> | void
              ) => Promise<void>;
            };
          }).locks
        : undefined;

    if (webLocks && typeof webLocks.request === 'function') {
      let acquired = false;
      try {
        await webLocks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
          if (!lock) return;
          acquired = true;
          await work(() => {});
        });
        return acquired;
      } catch (err) {
        // Only fall back to localStorage lease when acquiring Web Locks itself fails
        // (e.g. opaque/sandboxed iframe), never re-run work after a callback failure.
        if (acquired) throw err;
      }
    }

    const storage = getSafeLocalStorage();
    if (!storage) {
      await work(() => {});
      return true;
    }

    const existing = readOfflineDrainLease(storage, lockName);
    const now = Date.now();
    if (existing && existing.owner !== this.lockOwnerId && existing.expiresAt > now) {
      return false;
    }

    const writeLease = () => {
      try {
        storage.setItem(
          lockName,
          JSON.stringify({
            owner: this.lockOwnerId,
            expiresAt: Date.now() + OFFLINE_LOCK_LEASE_MS,
          })
        );
      } catch {
        // Ignore storage quota / security errors
      }
    };

    writeLease();
    const confirmed = readOfflineDrainLease(storage, lockName);
    if (confirmed && confirmed.owner !== this.lockOwnerId) {
      return false;
    }

    try {
      await work(() => {
        const current = readOfflineDrainLease(storage, lockName);
        if (!current || current.owner === this.lockOwnerId) {
          writeLease();
        }
      });
      return true;
    } finally {
      try {
        const current = readOfflineDrainLease(storage, lockName);
        if (current?.owner === this.lockOwnerId) {
          storage.removeItem(lockName);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private async drainOffline(): Promise<void> {
    if (this.stopped || this.drainingOffline || isBrowserOffline() || this.isCircuitOpen()) return;
    this.drainingOffline = true;
    try {
      // Fast-path skip lock acquisition when no offline batches exist for this project
      const initialPending = await this.offlineQueue.peekAll();
      const hasOwnPending = initialPending.some(
        (item) => !item.payload.api_key || item.payload.api_key === this.config.apiKey
      );
      if (!hasOwnPending) return;

      const acquired = await this.withCrossTabOfflineLock(async (renewLease) => {
        let deliveredInCycle = 0;
        let lastDeliveredEventCount = 0;
        const maxDeliveriesPerCycle = MAX_OFFLINE_BATCHES * 2;

        while (
          deliveredInCycle < maxDeliveriesPerCycle &&
          !this.stopped &&
          !isBrowserOffline() &&
          !this.isCircuitOpen()
        ) {
          const pending = (await this.offlineQueue.peekAll()).filter(
            (item) => !item.payload.api_key || item.payload.api_key === this.config.apiKey
          );
          if (pending.length === 0) break;

          let stoppedEarly = false;
          for (const item of pending) {
            if (
              deliveredInCycle >= maxDeliveriesPerCycle ||
              this.stopped ||
              isBrowserOffline() ||
              this.isCircuitOpen()
            ) {
              stoppedEarly = true;
              break;
            }
            if (deliveredInCycle > 0) {
              renewLease();
              const paceDelayMs = this.computeOfflineDrainDelayMs(lastDeliveredEventCount);
              if (paceDelayMs > 0) {
                await this.sleepForOfflineDrain(paceDelayMs);
              }
              if (this.stopped || isBrowserOffline() || this.isCircuitOpen()) {
                stoppedEarly = true;
                break;
              }
            }
            renewLease();
            const res = await this.deliverEnvelope({ ...item.payload, sent_at: Date.now() }, false);
            if (res.ok) {
              await this.offlineQueue.deleteKey(item.id);
              deliveredInCycle += 1;
              lastDeliveredEventCount = item.payload.events?.length ?? 1;
            } else {
              // Leave this and all remaining items intact in IDB and retry with backoff
              this.scheduleRetry(res.retryAfterMs);
              stoppedEarly = true;
              break;
            }
          }
          if (stoppedEarly) break;
        }
      });

      if (!acquired && !this.stopped && !isBrowserOffline() && !this.isCircuitOpen()) {
        // Another tab currently owns the offline drain lock; schedule a low-frequency
        // standby re-check so remaining batches still drain if the leader tab closes early.
        this.scheduleRetry(OFFLINE_LOCK_LEASE_MS);
      }
    } catch {
      // Never surface background offline drain errors
    } finally {
      this.drainingOffline = false;
    }
  }

  private async deliverEnvelope(
    envelope: BatchEnvelope,
    useBeacon: boolean
  ): Promise<{ ok: boolean; retryAfterMs?: number }> {
    if (isBrowserOffline() || this.isCircuitOpen()) {
      return { ok: false };
    }

    const url = `${this.getActiveEndpoint()}/v1/e`;
    let jsonStr: string;
    try {
      jsonStr = JSON.stringify(envelope);
    } catch {
      // Unserializable payload: drop cleanly rather than retrying forever
      return { ok: true };
    }

    const utf8Bytes = strToU8(jsonStr);
    const fitsKeepalive = utf8Bytes.byteLength <= BEACON_MAX_BYTES;

    // On pagehide/visibilitychange/unmount: sendBeacon with text/plain avoids CORS preflight!
    if (
      useBeacon &&
      fitsKeepalive &&
      typeof navigator !== 'undefined' &&
      typeof navigator.sendBeacon === 'function'
    ) {
      try {
        const blob = new Blob([jsonStr], { type: 'text/plain;charset=UTF-8' });
        if (blob.size <= BEACON_MAX_BYTES) {
          const sent = navigator.sendBeacon(url, blob);
          if (sent) return { ok: true };
        }
      } catch {
        // Fall through to bounded fetch fallback
      }
    }

    const slot = this.acquireRequestSlot();
    if (!slot) {
      return { ok: false };
    }

    let outcome: RequestOutcome = 'transient_failure';
    let retryAfterMs: number | null = null;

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

      // Only pass keepalive: true during unload/beacon flushes (and <= 60KB UTF-8) so normal
      // requests never exhaust the browser's shared 64KB global keepalive/sendBeacon budget.
      const canKeepalive = useBeacon && bodyByteLength <= BEACON_MAX_BYTES;
      const { res, json } = await this.fetchJsonWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body,
          keepalive: canKeepalive,
        },
        Boolean(this.config.onRemoteConfig || this.config.onSecurityDirective)
      );

      if (res.ok || res.status === 202) {
        outcome = 'success';
        if (this.config.onRemoteConfig) {
          const remoteCfg = parseRemoteSdkConfig(json);
          if (remoteCfg) this.config.onRemoteConfig(remoteCfg);
        }
        if (this.config.onSecurityDirective) {
          const directive = parseSecurityDirective(json);
          if (directive) this.config.onSecurityDirective(directive);
        }
        return { ok: true };
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // Non-retriable validation / auth error
        outcome = 'non_retriable';
        return { ok: true };
      }
      retryAfterMs = parseRetryAfterMs(readResponseHeader(res, 'retry-after'));
      return {
        ok: false,
        retryAfterMs: retryAfterMs ?? undefined,
      };
    } catch {
      outcome = 'transient_failure';
      return { ok: false };
    } finally {
      this.releaseRequestSlot(slot, outcome, retryAfterMs);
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
      useBeacon?: boolean;
    },
    gzipPayload: Uint8Array
  ): Promise<boolean> {
    const maxAttempts = meta.useBeacon ? 1 : meta.hasFullSnapshot ? 3 : 2;
    const maxRateLimitAttempts = meta.useBeacon ? 1 : meta.hasFullSnapshot ? 2 : 1;
    const headers: Record<string, string> = {
      'Content-Type': 'application/gzip',
      'X-Api-Key': this.config.apiKey,
      'X-Session-Id': meta.sessionId,
      'X-Tab-Id': meta.tabId,
      'X-Chunk-Index': String(meta.chunkIndex),
      'X-Start-Client-Ts': String(meta.startClientTs),
      'X-End-Client-Ts': String(meta.endClientTs),
      'X-Has-Full-Snapshot': meta.hasFullSnapshot ? '1' : '0',
      'X-Events-Count': String(meta.eventsCount),
    };
    const canKeepalive = Boolean(meta.useBeacon) && gzipPayload.byteLength <= BEACON_MAX_BYTES;

    let selfRateLimitUntilTs = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.stopped || isBrowserOffline() || this.isCircuitOpen()) {
        return false;
      }
      if (
        Date.now() < this.replayRateLimitedUntilTs &&
        (attempt === 1 || this.replayRateLimitedUntilTs > selfRateLimitUntilTs)
      ) {
        return false;
      }

      const slot = this.acquireRequestSlot();
      if (!slot) {
        return false;
      }

      const url = `${this.getActiveEndpoint()}/v1/r`;

      let outcome: RequestOutcome = 'transient_failure';
      let retryAfterMs: number | null = null;
      let rateLimitBackoffMs: number | null = null;
      let shouldRetry = false;

      try {
        const { res, json } = await this.fetchJsonWithTimeout(
          url,
          {
            method: 'POST',
            headers,
            body: gzipPayload as unknown as BodyInit,
            keepalive: canKeepalive,
          },
          Boolean(this.config.onRemoteConfig)
        );

        if (res.ok || res.status === 202) {
          outcome = 'success';
          this.replayRateLimitedUntilTs = 0;
          if (this.config.onRemoteConfig) {
            const remoteCfg = parseRemoteSdkConfig(json);
            if (remoteCfg) this.config.onRemoteConfig(remoteCfg);
          }
          return true;
        }
        if (res.status === 429) {
          outcome = 'replay_rate_limited';
          retryAfterMs = parseRetryAfterMs(readResponseHeader(res, 'retry-after'));
          const baseCooldown = Math.min(30_000, Math.max(retryAfterMs ?? 5_000, 1_000));
          const jitterMs = Math.floor(Math.random() * 1_000);
          rateLimitBackoffMs = baseCooldown + jitterMs;
          selfRateLimitUntilTs = Date.now() + rateLimitBackoffMs;
          this.replayRateLimitedUntilTs = Math.max(
            this.replayRateLimitedUntilTs,
            selfRateLimitUntilTs
          );
          shouldRetry = attempt < maxRateLimitAttempts;
        } else if (res.status >= 400 && res.status < 500) {
          outcome = 'non_retriable';
          return false;
        } else {
          retryAfterMs = parseRetryAfterMs(readResponseHeader(res, 'retry-after'));
          shouldRetry = attempt < maxAttempts;
        }
      } catch {
        outcome = 'transient_failure';
        shouldRetry = attempt < maxAttempts;
      } finally {
        this.releaseRequestSlot(slot, outcome, retryAfterMs);
      }

      if (!shouldRetry || this.stopped || isBrowserOffline() || this.isCircuitOpen()) {
        return false;
      }

      const backoffMs =
        rateLimitBackoffMs !== null
          ? rateLimitBackoffMs
          : retryAfterMs !== null
            ? Math.min(30_000, Math.max(attempt * 400, retryAfterMs))
            : Math.min(2_500, attempt * 400);
      await new Promise((r) => setTimeout(r, backoffMs));
    }

    return false;
  }

  async fetchRemoteConfig(): Promise<RemoteSdkConfig | null> {
    const slot = this.acquireRequestSlot();
    if (!slot) {
      return null;
    }

    // Pass api_key via query string with NO custom headers so browsers treat GET /v1/config
    // as a CORS simple request (0 OPTIONS preflight RTTs on every page load).
    const url = `${this.getActiveEndpoint()}/v1/config?api_key=${encodeURIComponent(this.config.apiKey)}`;
    let outcome: RequestOutcome = 'transient_failure';
    let retryAfterMs: number | null = null;

    try {
      const { res, json } = await this.fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
        },
        true
      );

      if (res.ok) {
        outcome = 'success';
        const remoteCfg = parseRemoteSdkConfig(json);
        if (remoteCfg) {
          this.config.onRemoteConfig?.(remoteCfg);
        }
        return remoteCfg;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        outcome = 'non_retriable';
        return null;
      }
      retryAfterMs = parseRetryAfterMs(readResponseHeader(res, 'retry-after'));
      return null;
    } catch {
      outcome = 'transient_failure';
      return null;
    } finally {
      this.releaseRequestSlot(slot, outcome, retryAfterMs);
    }
  }
}

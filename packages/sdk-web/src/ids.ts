import type { UtmParams } from '@prooftrace/protocol';

const ANON_KEY = '_pt_anon_id';
const USER_KEY = '_pt_user_id';
const SESSION_KEY = '_pt_session_id';
const SESSION_LAST_KEY = '_pt_session_last_ts';
const SESSION_UTM_KEY = '_pt_session_utm';
const TAB_KEY = '_pt_tab_id';
const SEQ_KEY = '_pt_seq_id';

/**
 * Generates an RFC 9562 UUIDv7 (time-ordered millisecond prefix + cryptographic randomness).
 */
export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  // 48-bit big-endian Unix timestamp in milliseconds
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant RFC 4122 (10xx)
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readCookie(name: string): string {
  if (typeof document === 'undefined') return '';
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function writeCookie(name: string, value: string, maxAgeSec: number, domain?: string): void {
  if (typeof document === 'undefined') return;
  try {
    const parts = [
      `${name}=${encodeURIComponent(value)}`,
      'Path=/',
      `Max-Age=${maxAgeSec}`,
      'SameSite=Lax',
    ];
    if (typeof location !== 'undefined' && location.protocol === 'https:') {
      parts.push('Secure');
    }
    if (domain) parts.push(`Domain=${domain}`);
    document.cookie = parts.join('; ');
  } catch {
    // Ignore cookie restrictions in sandboxed iframes
  }
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // Ignore
  }
  return null;
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
    if (typeof globalThis !== 'undefined' && globalThis.sessionStorage) return globalThis.sessionStorage;
  } catch {
    // Ignore
  }
  return null;
}

function safeLocalGet(key: string): string {
  try {
    return getLocalStorage()?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeLocalSet(key: string, val: string): void {
  try {
    getLocalStorage()?.setItem(key, val);
  } catch {
    // Ignore quota/privacy errors
  }
}

function safeLocalRemove(key: string): void {
  try {
    getLocalStorage()?.removeItem(key);
  } catch {
    // Ignore
  }
}

function safeSessionGet(key: string): string {
  try {
    return getSessionStorage()?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeSessionSet(key: string, val: string): void {
  try {
    getSessionStorage()?.setItem(key, val);
  } catch {
    // Ignore
  }
}

export function extractUtmParams(href?: string): UtmParams | undefined {
  if (!href) return undefined;
  try {
    const sp = new URL(href).searchParams;
    const utm: UtmParams = {};
    const s = sp.get('utm_source');
    const m = sp.get('utm_medium');
    const c = sp.get('utm_campaign');
    const t = sp.get('utm_term');
    const co = sp.get('utm_content');
    if (s) utm.source = s.slice(0, 128);
    if (m) utm.medium = m.slice(0, 128);
    if (c) utm.campaign = c.slice(0, 128);
    if (t) utm.term = t.slice(0, 128);
    if (co) utm.content = co.slice(0, 128);
    return Object.keys(utm).length > 0 ? utm : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Manages anonymous_id, user_id, sliding-window session_id (30m TTL / cross-day / UTM change),
 * per-tab tab_id (to keep rrweb DOM trees isolated per tab), and monotonic seq_id.
 */
export class IdentitySessionManager {
  private anonymousId = '';
  private userId = '';
  private sessionId = '';
  private tabId = '';
  private seqId = 0;
  private lastActivityTs = 0;
  private sessionUtmSource = '';

  constructor(
    private readonly sessionTimeoutMs = 30 * 60 * 1000,
    private readonly cookieDomain?: string
  ) {
    this.hydrate();
  }

  private hydrate(): void {
    const now = Date.now();

    // 1. Anonymous ID (Cookie + localStorage dual persistence)
    this.anonymousId = readCookie(ANON_KEY) || safeLocalGet(ANON_KEY) || generateUuidV7(now);
    this.persistAnonymousId(this.anonymousId);

    // 2. Authenticated User ID
    this.userId = safeLocalGet(USER_KEY) || '';

    // 3. Per-Tab ID (isolated in sessionStorage so concurrent tabs never mix rrweb DOM diffs)
    const existingTab = safeSessionGet(TAB_KEY);
    this.tabId = existingTab || `t_${generateUuidV7(now).slice(-12)}`;
    safeSessionSet(TAB_KEY, this.tabId);

    // 4. Session ID with 30-min sliding TTL & cross-day check
    const existingSid = readCookie(SESSION_KEY) || safeLocalGet(SESSION_KEY);
    const lastTs = Number(safeLocalGet(SESSION_LAST_KEY) || 0);
    this.sessionUtmSource = safeLocalGet(SESSION_UTM_KEY) || '';

    const currentUtm =
      typeof location !== 'undefined' ? extractUtmParams(location.href)?.source ?? '' : '';

    if (
      existingSid &&
      lastTs > 0 &&
      !this.isSessionExpired(lastTs, now) &&
      (!currentUtm || !this.sessionUtmSource || currentUtm === this.sessionUtmSource)
    ) {
      this.sessionId = existingSid;
      this.lastActivityTs = now;
      this.seqId = Number(safeSessionGet(SEQ_KEY) || 0);
      this.touchSession(now, currentUtm);
    } else {
      this.startNewSession(now, currentUtm);
    }
  }

  private isSessionExpired(lastTs: number, now: number): boolean {
    if (now - lastTs > this.sessionTimeoutMs) return true;
    const prev = new Date(lastTs);
    const cur = new Date(now);
    return (
      prev.getFullYear() !== cur.getFullYear() ||
      prev.getMonth() !== cur.getMonth() ||
      prev.getDate() !== cur.getDate()
    );
  }

  private persistAnonymousId(id: string): void {
    writeCookie(ANON_KEY, id, 365 * 24 * 3600, this.cookieDomain);
    safeLocalSet(ANON_KEY, id);
  }

  private touchSession(now: number, utmSource?: string): void {
    this.lastActivityTs = now;
    const ttlSec = Math.max(60, Math.floor(this.sessionTimeoutMs / 1000));
    writeCookie(SESSION_KEY, this.sessionId, ttlSec, this.cookieDomain);
    safeLocalSet(SESSION_KEY, this.sessionId);
    safeLocalSet(SESSION_LAST_KEY, String(now));
    if (utmSource) {
      this.sessionUtmSource = utmSource;
      safeLocalSet(SESSION_UTM_KEY, utmSource);
    }
  }

  private startNewSession(now: number, utmSource = ''): void {
    this.sessionId = generateUuidV7(now);
    this.seqId = 0;
    safeSessionSet(SEQ_KEY, '0');
    this.sessionUtmSource = utmSource;
    if (utmSource) {
      safeLocalSet(SESSION_UTM_KEY, utmSource);
    } else {
      safeLocalRemove(SESSION_UTM_KEY);
    }
    this.touchSession(now, utmSource);
  }

  /**
   * Checks whether the session has expired (30m idle / cross-day) or been rotated by another tab,
   * rotating session state cleanly without emitting an event or incrementing seq_id.
   */
  checkAndRotateIfExpired(now = Date.now()): boolean {
    const sharedSid = safeLocalGet(SESSION_KEY);
    const sharedLastTs = Number(safeLocalGet(SESSION_LAST_KEY) || 0);
    const effectiveLastTs = Math.max(
      this.lastActivityTs,
      Number.isFinite(sharedLastTs) ? sharedLastTs : 0
    );

    if (
      sharedSid &&
      sharedSid !== this.sessionId &&
      effectiveLastTs > 0 &&
      !this.isSessionExpired(effectiveLastTs, now)
    ) {
      const sharedAnon = safeLocalGet(ANON_KEY);
      if (sharedAnon) this.anonymousId = sharedAnon;
      this.userId = safeLocalGet(USER_KEY) || '';
      this.sessionId = sharedSid;
      this.seqId = 0;
      this.touchSession(now);
      return true;
    }

    if (effectiveLastTs > 0 && this.isSessionExpired(effectiveLastTs, now)) {
      this.startNewSession(now);
      return true;
    }

    return false;
  }

  /**
   * Ensures session is still active (rotates if 30m idle elapsed) and increments monotonic seq_id.
   */
  touchAndNextSeq(now = Date.now()): { sessionId: string; seqId: number; rotated: boolean } {
    const rotated = this.checkAndRotateIfExpired(now);
    if (!rotated) {
      this.touchSession(now);
    }
    this.seqId += 1;
    safeSessionSet(SEQ_KEY, String(this.seqId));
    return { sessionId: this.sessionId, seqId: this.seqId, rotated };
  }

  getAnonymousId(): string {
    return this.anonymousId;
  }

  getUserId(): string {
    return this.userId;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getTabId(): string {
    return this.tabId;
  }

  getCurrentSeqId(): number {
    return this.seqId;
  }

  identify(userId: string): void {
    this.userId = userId.trim();
    if (this.userId) {
      safeLocalSet(USER_KEY, this.userId);
    } else {
      safeLocalRemove(USER_KEY);
    }
  }

  /**
   * Called on logout: clears user_id and rotates anonymous_id + session_id
   * so the next user on the same browser never inherits prior identity.
   */
  reset(now = Date.now()): void {
    this.userId = '';
    safeLocalRemove(USER_KEY);
    this.anonymousId = generateUuidV7(now);
    this.persistAnonymousId(this.anonymousId);
    this.startNewSession(now);
  }
}

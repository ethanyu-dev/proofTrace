import crypto from 'node:crypto';
import type { Context } from 'hono';
import {
  isIpAllowedByWhitelist,
  normalizeIpAddress,
  type ApiTokenScope,
  type AuthConfig,
  type ConsoleUser,
  type CurrentUser,
  type DefaultUserRole,
  type EffectiveProjectRole,
  type ProjectConfig,
  type ProjectMemberRole,
  type UserApiTokenRecord,
} from '@prooftrace/protocol';
import { updateRequestContext, type StorageRuntime } from '@prooftrace/storage';

const FEISHU_AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const FEISHU_TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const FEISHU_USER_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';

export const SESSION_COOKIE = 'pt_session';
export const LOGIN_COOKIE = 'pt_login';
export const SESSION_TTL_SEC = 8 * 60 * 60; // 8 hours
export const LOGIN_STATE_TTL_SEC = 5 * 60; // 5 minutes
const FEISHU_TIMEOUT_MS = 10_000;
const SAFE_RETURN_TO = /^\/[A-Za-z0-9_./?=&%+@:-]{0,1024}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;
const LOCAL_LOGIN_WINDOW_MS = 60_000;
const LOCAL_LOGIN_MAX_ATTEMPTS = 10;

export interface FeishuSsoConfig {
  appId: string;
  appSecret: string;
  tenantKey: string;
  adminOpenIds: string[];
  defaultUserRole?: DefaultUserRole;
}

export interface AuthErrorAuditContext {
  projectId?: string;
  actorUserId?: string;
  actorName?: string;
  actorRole?: string;
  authMethod?: string;
  tokenId?: string;
  tokenName?: string;
  tokenPrefix?: string;
  detail?: Record<string, unknown>;
}

export interface AuthServiceOptions {
  feishuSso?: FeishuSsoConfig;
  localAdminToken?: string;
  publicUrl?: string;
  trustProxy?: boolean;
  /** Optional explicit proxy header name to trust exclusively for client IP (e.g. `cf-connecting-ip`) */
  trustedIpHeader?: string;
  fetcher?: typeof fetch;
}

export type AuthPrincipal =
  | {
      kind: 'open_local';
      userId: '';
      name: string;
      role: 'admin';
      authMethod: 'open';
      scopes: ApiTokenScope[];
    }
  | {
      kind: 'user';
      userId: string;
      user: ConsoleUser;
      csrf: string;
      authMethod: 'session_cookie';
      scopes: ApiTokenScope[];
    }
  | {
      kind: 'api_token';
      userId: string;
      user: ConsoleUser;
      token: UserApiTokenRecord;
      authMethod: 'api_token';
      scopes: ApiTokenScope[];
    };

export class AuthHttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503,
    public readonly code: string,
    message: string,
    public readonly auditContext?: AuthErrorAuditContext
  ) {
    super(message);
    this.name = 'AuthHttpError';
  }
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(sha256Hex(left));
  const b = Buffer.from(sha256Hex(right));
  return crypto.timingSafeEqual(a, b);
}

export function sanitizeReturnTo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || !SAFE_RETURN_TO.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function serializeCookie(
  name: string,
  value: string,
  opts: { maxAge?: number; secure: boolean }
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (opts.secure) parts.push('Secure');
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  return parts.join('; ');
}

export function parseAuthOptionsFromEnv(
  env: Record<string, string | undefined>
): AuthServiceOptions {
  const appId = env.PROOFTRACE_FEISHU_APP_ID?.trim() || '';
  const appSecret = env.PROOFTRACE_FEISHU_APP_SECRET?.trim() || '';
  const tenantKey = env.PROOFTRACE_FEISHU_TENANT_KEY?.trim() || '';
  const adminOpenIds = (env.PROOFTRACE_ADMIN_OPEN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawDefaultRole = (env.PROOFTRACE_DEFAULT_USER_ROLE || '').trim().toLowerCase();
  const defaultUserRole: DefaultUserRole = rawDefaultRole === 'member' ? 'member' : 'viewer';
  const localAdminToken = env.PROOFTRACE_LOCAL_ADMIN_TOKEN?.trim() || undefined;
  const publicUrl = env.PROOFTRACE_PUBLIC_URL?.trim() || undefined;
  const trustProxy =
    env.TRUST_PROXY === '1' ||
    env.VERCEL === '1' ||
    Boolean(env.RAILWAY_ENVIRONMENT?.trim());
  const trustedIpHeader = env.TRUST_PROXY_IP_HEADER?.trim().toLowerCase() || undefined;

  let feishuSso: FeishuSsoConfig | undefined;
  if (tenantKey || appId || appSecret) {
    if (!appId || !appSecret || !tenantKey) {
      throw new Error(
        'Feishu SSO requires PROOFTRACE_FEISHU_APP_ID, PROOFTRACE_FEISHU_APP_SECRET, and PROOFTRACE_FEISHU_TENANT_KEY together'
      );
    }
    feishuSso = { appId, appSecret, tenantKey, adminOpenIds, defaultUserRole };
  }

  // Fail closed in production environments unless explicitly opted into open local mode
  const isProdRuntime = env.NODE_ENV === 'production' || env.VERCEL === '1';
  if (isProdRuntime && !feishuSso && !localAdminToken && env.ALLOW_INSECURE_OPEN_AUTH !== '1') {
    throw new Error(
      'Refusing to start in production without authentication. Configure Feishu SSO (PROOFTRACE_FEISHU_*) or PROOFTRACE_LOCAL_ADMIN_TOKEN, or explicitly set ALLOW_INSECURE_OPEN_AUTH=1 for isolated local/demo stacks.'
    );
  }

  return { feishuSso, localAdminToken, publicUrl, trustProxy, trustedIpHeader };
}

export function maskApiKeyForViewer(key: string): string {
  if (key.length <= 12) return '****';
  return `${key.slice(0, 10)}••••••${key.slice(-4)}`;
}

export class AuthService {
  private readonly feishuSso?: FeishuSsoConfig;
  private readonly localAdminToken?: string;
  private readonly configuredPublicOrigin?: string;
  private readonly trustProxy: boolean;
  private readonly trustedIpHeader?: string;
  private readonly fetcher: typeof fetch;
  private lastCleanupAt = 0;
  private readonly localLoginAttempts = new Map<string, { count: number; resetAt: number }>();
  private readonly tokenTouchMeta = new Map<string, { at: number; ip: string }>();
  private readonly projectCache = new Map<string, { value: ProjectConfig | null; expiresAt: number }>();
  private readonly membershipCache = new Map<
    string,
    { value: Array<{ project_id: string; role: ProjectMemberRole }>; expiresAt: number }
  >();
  private readonly requestPrincipals = new WeakMap<Request, AuthPrincipal>();

  private static readonly TOKEN_TOUCH_INTERVAL_MS = 5 * 60_000;
  private static readonly ACCESS_CACHE_TTL_MS = 15_000;

  constructor(
    private readonly storage: StorageRuntime,
    options: AuthServiceOptions = {}
  ) {
    this.feishuSso = options.feishuSso;
    this.localAdminToken = options.localAdminToken;
    this.configuredPublicOrigin = options.publicUrl
      ? new URL(options.publicUrl).origin
      : undefined;
    this.trustProxy = Boolean(options.trustProxy);
    this.trustedIpHeader = options.trustedIpHeader?.trim().toLowerCase() || undefined;
    this.fetcher = options.fetcher ?? fetch;
  }

  invalidateAccessCache(opts?: { projectId?: string; userId?: string }): void {
    if (!opts) {
      this.projectCache.clear();
      this.membershipCache.clear();
      return;
    }
    if (opts.projectId) {
      this.projectCache.delete(opts.projectId);
    }
    if (opts.userId) {
      this.membershipCache.delete(opts.userId);
    }
  }

  private maybeTouchApiToken(tokenId: string, clientIp: string): void {
    const now = Date.now();
    const last = this.tokenTouchMeta.get(tokenId);
    const ipChanged = Boolean(clientIp && last && last.ip !== clientIp);
    if (last && !ipChanged && now - last.at < AuthService.TOKEN_TOUCH_INTERVAL_MS) return;
    if (this.tokenTouchMeta.size > 10_000) {
      this.tokenTouchMeta.clear();
    }
    this.tokenTouchMeta.set(tokenId, { at: now, ip: clientIp });
    void this.storage.controlPlane.touchUserApiToken(tokenId, clientIp || undefined).catch(() => {});
  }

  resolveClientIp(c: Context): string {
    if (this.trustProxy) {
      if (this.trustedIpHeader) {
        const raw = c.req.header(this.trustedIpHeader);
        const normalized = normalizeIpAddress(raw);
        if (normalized) return normalized;
      } else {
        // Cloudflare overwrites cf-connecting-ip on proxied domains (e.g. prooftrace.dev)
        const cfIp = normalizeIpAddress(c.req.header('cf-connecting-ip'));
        if (cfIp) return cfIp;

        // Read X-Forwarded-For from RIGHT to LEFT so attackers cannot bypass IP allowlists
        // by prepending a spoofed whitelisted IP on the left of the header chain.
        const xff = c.req.header('x-forwarded-for');
        if (xff) {
          const parts = xff.split(',');
          for (let i = parts.length - 1; i >= 0; i--) {
            const normalized = normalizeIpAddress(parts[i]);
            if (normalized) return normalized;
          }
        }

        const realIp = normalizeIpAddress(c.req.header('x-real-ip'));
        if (realIp) return realIp;
      }
    }
    const envIncoming = (
      c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
    )?.incoming;
    return normalizeIpAddress(envIncoming?.socket?.remoteAddress);
  }

  private async getCachedProject(projectId: string): Promise<ProjectConfig | null> {
    const now = Date.now();
    const cached = this.projectCache.get(projectId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const project = await this.storage.controlPlane.getProjectById(projectId);
    if (this.projectCache.size > 2000) this.projectCache.clear();
    this.projectCache.set(projectId, { value: project, expiresAt: now + AuthService.ACCESS_CACHE_TTL_MS });
    return project;
  }

  private async getCachedMemberships(
    userId: string
  ): Promise<Array<{ project_id: string; role: ProjectMemberRole }>> {
    const now = Date.now();
    const cached = this.membershipCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const memberships = await this.storage.controlPlane.listMembershipsForUser(userId);
    if (this.membershipCache.size > 2000) this.membershipCache.clear();
    this.membershipCache.set(userId, {
      value: memberships,
      expiresAt: now + AuthService.ACCESS_CACHE_TTL_MS,
    });
    return memberships;
  }

  isAuthRequired(): boolean {
    return Boolean(this.feishuSso || this.localAdminToken);
  }

  getAuthConfig(): AuthConfig {
    return {
      auth_required: this.isAuthRequired(),
      feishu: Boolean(this.feishuSso),
      local: Boolean(this.localAdminToken),
    };
  }

  resolvePublicOrigin(c: Context): string {
    if (this.configuredPublicOrigin) return this.configuredPublicOrigin;
    if (this.trustProxy) {
      const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      const forwardedHost = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
      if (
        (forwardedProto === 'http' || forwardedProto === 'https') &&
        forwardedHost &&
        SAFE_HOST_RE.test(forwardedHost)
      ) {
        return `${forwardedProto}://${forwardedHost}`;
      }
    }
    try {
      return new URL(c.req.url).origin;
    } catch {
      return 'http://localhost:4000';
    }
  }

  private isSecureOrigin(c: Context): boolean {
    return this.resolvePublicOrigin(c).startsWith('https://');
  }

  isAllowedCorsOrigin(c: Context, origin: string): boolean {
    if (!origin) return false;
    const expected = this.resolvePublicOrigin(c);
    const reqOrigin = (() => {
      try {
        return new URL(c.req.url).origin;
      } catch {
        return '';
      }
    })();
    if (origin === expected || (reqOrigin && origin === reqOrigin)) return true;
    if (
      !this.configuredPublicOrigin &&
      (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))
    ) {
      return true;
    }
    return false;
  }

  private assertOrigin(c: Context): void {
    const origin = c.req.header('origin');
    if (!origin) return; // Non-browser direct HTTP test clients or same-origin calls without Origin
    if (this.isAllowedCorsOrigin(c, origin)) return;
    throw new AuthHttpError(403, 'INVALID_ORIGIN', 'Request origin is not allowed');
  }

  private maybePurgeExpired(): void {
    const now = Date.now();
    if (now - this.lastCleanupAt < 10 * 60_000) return;
    this.lastCleanupAt = now;
    void this.storage.controlPlane.purgeExpiredAuthRecords().catch(() => {});
  }

  getRequestPrincipal(c: Context): AuthPrincipal | undefined {
    return this.requestPrincipals.get(c.req.raw);
  }

  private rememberPrincipal(c: Context, principal: AuthPrincipal): AuthPrincipal {
    this.requestPrincipals.set(c.req.raw, principal);
    return principal;
  }

  /**
   * Authenticates the incoming request via Bearer Personal API Token (`pt_pat_...`)
   * or HttpOnly Session Cookie (`pt_session`). When auth is disabled (local zero-config mode),
   * returns an `open_local` principal.
   */
  async authenticateRequest(
    c: Context,
    opts?: { requireSessionOnly?: boolean }
  ): Promise<AuthPrincipal> {
    this.maybePurgeExpired();

    if (!this.isAuthRequired()) {
      return this.rememberPrincipal(c, {
        kind: 'open_local',
        userId: '',
        name: 'Local Mode',
        role: 'admin',
        authMethod: 'open',
        scopes: ['read', 'write', 'admin'],
      });
    }

    const authHeader = c.req.header('authorization');
    if (authHeader !== undefined) {
      if (opts?.requireSessionOnly) {
        throw new AuthHttpError(403, 'SESSION_REQUIRED', 'This endpoint requires a browser session');
      }
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      const rawToken = match?.[1]?.trim() || '';
      if (!rawToken) {
        throw new AuthHttpError(401, 'UNAUTHORIZED', 'Invalid Authorization header');
      }
      const found = await this.storage.controlPlane.getUserApiTokenByDigest(sha256Hex(rawToken));
      if (!found) {
        throw new AuthHttpError(401, 'UNAUTHORIZED', 'Invalid or expired API token', {
          authMethod: 'api_token',
        });
      }
      this.assertUserProviderStillValid(found.user);

      const clientIp = this.resolveClientIp(c);
      const allowedIps = found.token.allowed_ips ?? [];
      if (allowedIps.length > 0 && !isIpAllowedByWhitelist(clientIp, allowedIps)) {
        throw new AuthHttpError(
          403,
          'TOKEN_IP_FORBIDDEN',
          'Request IP is not allowed for this API token',
          {
            actorUserId: found.user.id,
            actorName: found.user.name,
            actorRole: found.user.role,
            authMethod: 'api_token',
            tokenId: found.token.id,
            tokenName: found.token.name,
            tokenPrefix: found.token.prefix,
            detail: { allowed_ips: allowedIps, client_ip: clientIp || 'unknown' },
          }
        );
      }

      this.maybeTouchApiToken(found.token.id, clientIp);
      return this.rememberPrincipal(c, {
        kind: 'api_token',
        userId: found.user.id,
        user: found.user,
        token: found.token,
        authMethod: 'api_token',
        scopes: found.token.scopes,
      });
    }

    const cookies = parseCookieHeader(c.req.header('cookie'));
    const sessionToken = cookies[SESSION_COOKIE];
    if (!sessionToken) {
      throw new AuthHttpError(401, 'UNAUTHORIZED', 'Please sign in first');
    }

    const session = await this.storage.controlPlane.getSessionByDigest(sha256Hex(sessionToken));
    if (!session) {
      throw new AuthHttpError(401, 'SESSION_EXPIRED', 'Session expired, please sign in again');
    }
    this.assertUserProviderStillValid(session.user);

    const method = c.req.method.toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      this.assertOrigin(c);
      const csrfHeader = c.req.header('x-csrf-token') || '';
      if (!csrfHeader || !constantTimeEqual(csrfHeader, session.csrf_token)) {
        throw new AuthHttpError(403, 'CSRF_INVALID', 'Invalid or missing CSRF token');
      }
    }

    return this.rememberPrincipal(c, {
      kind: 'user',
      userId: session.user.id,
      user: session.user,
      csrf: session.csrf_token,
      authMethod: 'session_cookie',
      scopes: session.user.role === 'admin' ? ['read', 'write', 'admin'] : ['read', 'write'],
    });
  }

  isActiveTenantUser(user: ConsoleUser): boolean {
    if (!user.enabled) return false;
    if (!this.isAuthRequired()) return true;
    if (user.provider === 'local') {
      return Boolean(this.localAdminToken);
    }
    return Boolean(
      this.feishuSso &&
        user.provider === `feishu:${this.feishuSso.appId}` &&
        user.tenant_key === this.feishuSso.tenantKey
    );
  }

  private assertUserProviderStillValid(user: ConsoleUser): void {
    if (!user.enabled) {
      throw new AuthHttpError(403, 'USER_DISABLED', 'User account is disabled');
    }
    if (user.provider === 'local') {
      if (!this.localAdminToken) {
        throw new AuthHttpError(401, 'LOCAL_AUTH_DISABLED', 'Local login is disabled');
      }
      return;
    }
    if (
      !this.feishuSso ||
      user.provider !== `feishu:${this.feishuSso.appId}` ||
      user.tenant_key !== this.feishuSso.tenantKey
    ) {
      throw new AuthHttpError(403, 'SSO_REVOKED', 'Feishu SSO app or enterprise tenant changed');
    }
  }

  toCurrentUser(principal: AuthPrincipal): CurrentUser | null {
    if (principal.kind !== 'user') return null;
    return {
      id: principal.user.id,
      name: principal.user.name,
      avatar_url: principal.user.avatar_url,
      role: principal.user.role,
      provider: principal.user.provider,
      csrf: principal.csrf,
    };
  }

  /**
   * Builds an AuthPrincipal for a verified ConsoleUser (used by trusted internal adapters
   * such as the Feishu enterprise DM bot after signature & tenant_key verification).
   */
  createPrincipalForUser(user: ConsoleUser): AuthPrincipal {
    return {
      kind: 'user',
      userId: user.id,
      user,
      csrf: '',
      authMethod: 'session_cookie',
      scopes: user.role === 'admin' ? ['read', 'write', 'admin'] : ['read', 'write'],
    };
  }

  getFeishuSsoConfig(): FeishuSsoConfig | undefined {
    return this.feishuSso;
  }

  private async issueSession(c: Context, user: ConsoleUser): Promise<{ csrf: string }> {
    const rawSession = randomToken(32);
    const csrf = randomToken(24);
    const expiresAt = new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString();
    await this.storage.controlPlane.createSession({
      digest: sha256Hex(rawSession),
      user_id: user.id,
      csrf_token: csrf,
      expires_at: expiresAt,
    });
    c.header(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE, rawSession, {
        maxAge: SESSION_TTL_SEC,
        secure: this.isSecureOrigin(c),
      }),
      { append: true }
    );
    return { csrf };
  }

  async loginLocal(c: Context, rawToken: string): Promise<CurrentUser> {
    this.assertOrigin(c);
    if (!this.localAdminToken) {
      throw new AuthHttpError(403, 'LOCAL_AUTH_DISABLED', 'Local dev token login is not enabled');
    }

    // Per-client brute-force rate limit for local admin token login
    const clientKey = this.resolveClientIp(c) || 'direct';
    const now = Date.now();
    const rec = this.localLoginAttempts.get(clientKey);
    if (rec && rec.resetAt > now && rec.count >= LOCAL_LOGIN_MAX_ATTEMPTS) {
      throw new AuthHttpError(429, 'RATE_LIMITED', 'Too many local login attempts; retry in 1 minute');
    }

    const token = rawToken.trim();
    if (!token || token.length > 512 || !constantTimeEqual(token, this.localAdminToken)) {
      if (this.localLoginAttempts.size > 1000) this.localLoginAttempts.clear();
      const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
      this.localLoginAttempts.set(clientKey, {
        count: nextCount,
        resetAt: rec && rec.resetAt > now ? rec.resetAt : now + LOCAL_LOGIN_WINDOW_MS,
      });
      throw new AuthHttpError(401, 'INVALID_LOCAL_TOKEN', 'Invalid local admin token');
    }
    this.localLoginAttempts.delete(clientKey);
    const user = await this.storage.controlPlane.upsertUser({
      provider: 'local',
      subject: 'local-admin',
      tenant_key: 'local',
      name: '本地管理员',
      initial_role: 'admin',
      promote_to_admin: true,
    });
    const { csrf } = await this.issueSession(c, user);
    return {
      id: user.id,
      name: user.name,
      avatar_url: user.avatar_url,
      role: user.role,
      provider: user.provider,
      csrf,
    };
  }

  async startFeishuLogin(c: Context, returnToRaw: unknown): Promise<string> {
    if (!this.feishuSso) {
      throw new AuthHttpError(503, 'SSO_NOT_CONFIGURED', 'Feishu SSO is not configured');
    }
    const state = randomToken(32);
    const browserToken = randomToken(32);
    const returnTo = sanitizeReturnTo(returnToRaw);
    const expiresAt = new Date(Date.now() + LOGIN_STATE_TTL_SEC * 1000).toISOString();

    await this.storage.controlPlane.createLoginState({
      digest: sha256Hex(state),
      browser_digest: sha256Hex(browserToken),
      return_to: returnTo,
      expires_at: expiresAt,
    });

    c.header(
      'Set-Cookie',
      serializeCookie(LOGIN_COOKIE, browserToken, {
        maxAge: LOGIN_STATE_TTL_SEC,
        secure: this.isSecureOrigin(c),
      }),
      { append: true }
    );

    const origin = this.resolvePublicOrigin(c);
    const url = new URL(FEISHU_AUTHORIZE_URL);
    url.searchParams.set('client_id', this.feishuSso.appId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', `${origin}/api/auth/feishu/callback`);
    url.searchParams.set('state', state);
    return url.toString();
  }

  async completeFeishuLogin(c: Context): Promise<{ redirectTo: string; user: ConsoleUser }> {
    const secure = this.isSecureOrigin(c);
    c.header('Set-Cookie', serializeCookie(LOGIN_COOKIE, '', { maxAge: 0, secure }), {
      append: true,
    });

    if (!this.feishuSso) {
      throw new AuthHttpError(503, 'SSO_NOT_CONFIGURED', 'Feishu SSO is not configured');
    }

    const state = (c.req.query('state') || '').trim();
    const code = (c.req.query('code') || '').trim();
    const cookies = parseCookieHeader(c.req.header('cookie'));
    const browserToken = cookies[LOGIN_COOKIE] || '';

    if (!state || state.length > 256 || !code || code.length > 2048 || !browserToken) {
      throw new AuthHttpError(400, 'INVALID_OAUTH_STATE', 'Missing or invalid Feishu login state');
    }

    const consumed = await this.storage.controlPlane.consumeLoginState(
      sha256Hex(state),
      sha256Hex(browserToken)
    );
    if (!consumed) {
      throw new AuthHttpError(400, 'INVALID_OAUTH_STATE', 'Login state expired or replayed');
    }

    const origin = this.resolvePublicOrigin(c);
    const tokenResp = await this.feishuJson(FEISHU_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: this.feishuSso.appId,
        client_secret: this.feishuSso.appSecret,
        code,
        redirect_uri: `${origin}/api/auth/feishu/callback`,
      }),
    });

    if (tokenResp.code !== 0 || typeof tokenResp.access_token !== 'string') {
      throw new AuthHttpError(401, 'FEISHU_EXCHANGE_FAILED', 'Feishu OAuth code exchange failed');
    }

    const infoResp = await this.feishuJson(FEISHU_USER_URL, {
      headers: { authorization: `Bearer ${tokenResp.access_token}` },
    });
    const data = infoResp.data as Record<string, unknown> | undefined;
    if (
      infoResp.code !== 0 ||
      !data ||
      typeof data.open_id !== 'string' ||
      !data.open_id.trim() ||
      data.tenant_key !== this.feishuSso.tenantKey
    ) {
      throw new AuthHttpError(
        403,
        'FEISHU_TENANT_FORBIDDEN',
        'Feishu account does not belong to the allowed enterprise tenant'
      );
    }

    const openId = data.open_id.trim();
    const unionId = typeof data.union_id === 'string' ? data.union_id.trim() : '';
    const displayName =
      typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 80) : openId;
    const avatarUrl =
      typeof data.avatar_thumb === 'string'
        ? data.avatar_thumb
        : typeof data.avatar_url === 'string'
          ? data.avatar_url
          : '';

    const isConfiguredAdmin =
      this.feishuSso.adminOpenIds.includes(openId) ||
      (unionId !== '' && this.feishuSso.adminOpenIds.includes(unionId));

    const user = await this.storage.controlPlane.upsertUser({
      provider: `feishu:${this.feishuSso.appId}`,
      subject: openId,
      tenant_key: this.feishuSso.tenantKey,
      name: displayName,
      avatar_url: avatarUrl,
      initial_role: isConfiguredAdmin ? 'admin' : (this.feishuSso.defaultUserRole ?? 'viewer'),
      promote_to_admin: isConfiguredAdmin,
    });

    if (!user.enabled) {
      throw new AuthHttpError(403, 'USER_DISABLED', 'User account has been disabled');
    }

    await this.issueSession(c, user);
    return { redirectTo: sanitizeReturnTo(consumed.return_to) || '/projects', user };
  }

  async logout(c: Context): Promise<void> {
    const cookies = parseCookieHeader(c.req.header('cookie'));
    const sessionToken = cookies[SESSION_COOKIE];
    const clearCookie = () => {
      c.header(
        'Set-Cookie',
        serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: this.isSecureOrigin(c) }),
        { append: true }
      );
    };
    if (this.isAuthRequired()) {
      try {
        await this.authenticateRequest(c, { requireSessionOnly: true });
      } catch (err) {
        // Still clear stale/expired cookie on 401 so browser stops sending dead sessions
        if (err instanceof AuthHttpError && err.status === 401) {
          clearCookie();
        }
        throw err;
      }
    }
    if (sessionToken) {
      await this.storage.controlPlane.deleteSessionByDigest(sha256Hex(sessionToken));
    }
    clearCookie();
  }

  private async feishuJson(
    url: string,
    init?: RequestInit
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FEISHU_TIMEOUT_MS);
    try {
      const res = await this.fetcher(url, { ...init, signal: controller.signal });
      const text = await res.text();
      if (text.length > 1024 * 1024) {
        throw new Error('Feishu response too large');
      }
      return JSON.parse(text) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  // ==================== Project Access Authorization ====================

  private hasScope(principal: AuthPrincipal, required: 'read' | 'write' | 'admin'): boolean {
    if (principal.scopes.includes('admin')) return true;
    return principal.scopes.includes(required);
  }

  assertScope(principal: AuthPrincipal, required: 'read' | 'write' | 'admin'): void {
    if (!this.hasScope(principal, required)) {
      throw new AuthHttpError(
        403,
        'INSUFFICIENT_SCOPE',
        `API token lacks required "${required}" scope`
      );
    }
  }

  assertCanCreateProject(principal: AuthPrincipal): void {
    this.assertScope(principal, 'write');
    if (principal.kind === 'open_local') return;
    if (principal.user.role === 'viewer') {
      throw new AuthHttpError(
        403,
        'PROJECT_CREATE_FORBIDDEN',
        'Only members and admins can create projects'
      );
    }
  }

  async listAccessibleProjects(principal: AuthPrincipal): Promise<ProjectConfig[]> {
    this.assertScope(principal, 'read');
    const allProjects = await this.storage.controlPlane.listProjects();
    const tokenProjectAllowlist =
      principal.kind === 'api_token' &&
      principal.token.allowed_project_ids &&
      principal.token.allowed_project_ids.length > 0
        ? new Set(principal.token.allowed_project_ids)
        : null;

    if (principal.kind === 'open_local') {
      return allProjects.map((p) => ({ ...p, effective_role: 'admin' }));
    }
    if (principal.user.role === 'admin') {
      return allProjects
        .filter((p) => !tokenProjectAllowlist || tokenProjectAllowlist.has(p.id))
        .map((p) => ({
          ...p,
          effective_role: p.owner_user_id === principal.user.id ? 'owner' : 'admin',
        }));
    }

    const memberships = await this.storage.controlPlane.listMembershipsForUser(principal.user.id);
    const memberMap = new Map<string, ProjectMemberRole>(
      memberships.map((m) => [m.project_id, m.role])
    );

    const visible: ProjectConfig[] = [];
    for (const p of allProjects) {
      if (tokenProjectAllowlist && !tokenProjectAllowlist.has(p.id)) continue;
      const role = this.computeEffectiveRole(principal, p, memberMap.get(p.id));
      if (!role) continue;
      const canSeeFullKey = role === 'owner' || role === 'admin' || role === 'editor';
      visible.push({
        ...p,
        public_api_key: canSeeFullKey ? p.public_api_key : maskApiKeyForViewer(p.public_api_key),
        effective_role: role,
      });
    }
    return visible;
  }

  private computeEffectiveRole(
    principal: AuthPrincipal,
    project: ProjectConfig,
    membershipRole?: ProjectMemberRole
  ): EffectiveProjectRole | null {
    if (principal.kind === 'open_local') return 'admin';
    if (principal.user.role === 'admin') {
      return project.owner_user_id === principal.user.id ? 'owner' : 'admin';
    }
    if (project.owner_user_id && project.owner_user_id === principal.user.id) {
      return 'owner';
    }
    if (membershipRole === 'editor') return 'editor';
    if (membershipRole === 'viewer') return 'viewer';
    return null;
  }

  async assertProjectAccess(
    principal: AuthPrincipal,
    projectId: string,
    level: 'read' | 'edit' | 'delete'
  ): Promise<{ project: ProjectConfig; effectiveRole: EffectiveProjectRole }> {
    updateRequestContext({ projectId });
    const requiredScope = level === 'read' ? 'read' : 'write';
    if (!this.hasScope(principal, requiredScope)) {
      throw new AuthHttpError(
        403,
        'INSUFFICIENT_SCOPE',
        `API token lacks required "${requiredScope}" scope`,
        { projectId }
      );
    }

    if (
      principal.kind === 'api_token' &&
      principal.token.allowed_project_ids &&
      principal.token.allowed_project_ids.length > 0 &&
      !principal.token.allowed_project_ids.includes(projectId)
    ) {
      throw new AuthHttpError(
        403,
        'TOKEN_PROJECT_FORBIDDEN',
        'API token is not authorized for this project',
        { projectId }
      );
    }

    const project = await this.getCachedProject(projectId);
    if (!project) {
      throw new AuthHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`, {
        projectId,
      });
    }

    let membershipRole: ProjectMemberRole | undefined;
    if (principal.kind !== 'open_local' && principal.user.role !== 'admin') {
      const memberships = await this.getCachedMemberships(principal.user.id);
      membershipRole = memberships.find((m) => m.project_id === projectId)?.role;
    }

    const effectiveRole = this.computeEffectiveRole(principal, project, membershipRole);
    if (!effectiveRole) {
      throw new AuthHttpError(403, 'PROJECT_FORBIDDEN', 'You do not have access to this project', {
        projectId,
      });
    }

    if (level === 'edit' && effectiveRole === 'viewer') {
      throw new AuthHttpError(
        403,
        'PROJECT_EDIT_FORBIDDEN',
        'Only project owners, editors, or admins can modify this project',
        { projectId }
      );
    }
    if (level === 'delete' && effectiveRole !== 'owner' && effectiveRole !== 'admin') {
      throw new AuthHttpError(
        403,
        'PROJECT_DELETE_FORBIDDEN',
        'Only the project owner or an admin can perform this action',
        { projectId }
      );
    }

    return { project, effectiveRole };
  }

  assertAdmin(principal: AuthPrincipal): void {
    if (principal.kind === 'open_local') return;
    if (principal.user.role !== 'admin' || !this.hasScope(principal, 'admin')) {
      throw new AuthHttpError(403, 'ADMIN_REQUIRED', 'Admin privileges required');
    }
  }
}

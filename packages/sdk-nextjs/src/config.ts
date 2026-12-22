const DEFAULT_INGEST_ENDPOINT = 'https://ingest.prooftrace.dev';
const CN_INGEST_ENDPOINT = 'https://ingest-cn.prooftrace.dev';
const DEFAULT_PROXY_PATH = '/__pt';

export interface NextRewriteRule {
  source: string;
  destination: string;
  basePath?: false;
  locale?: false;
  has?: unknown[];
  missing?: unknown[];
}

export interface NextRewritesObject {
  beforeFiles?: NextRewriteRule[];
  afterFiles?: NextRewriteRule[];
  fallback?: NextRewriteRule[];
}

export type NextRewritesResult = NextRewriteRule[] | NextRewritesObject;

export interface NextConfigLike {
  env?: Record<string, string | undefined>;
  rewrites?: () => Promise<NextRewritesResult> | NextRewritesResult;
  [key: string]: unknown;
}

export type NextConfigInput<T extends NextConfigLike = NextConfigLike> =
  | T
  | ((phase: string, defaultConfig: Record<string, unknown>) => T | Promise<T>);

export interface WithProofTraceOptions {
  /**
   * Same-origin ingest proxy prefix (default `'/__pt'`).
   * Maps `/__pt/v1/:path*` -> `${ingestEndpoint}/v1/:path*` so official websites bypass
   * ad-blockers & CORS preflight issues. Set `false` to disable proxy rewrites.
   */
  proxyPath?: string | false;
  /**
   * ProofTrace ingest gateway URL. Always takes precedence over `region`. Defaults to
   * `process.env.PROOFTRACE_INGEST_ENDPOINT || process.env.NEXT_PUBLIC_PROOFTRACE_ENDPOINT`
   * or the region preset (`https://ingest-cn.prooftrace.dev` for `'cn'`, `https://ingest.prooftrace.dev` for `'global'`).
   */
  ingestEndpoint?: string;
  /**
   * Preset ingest routing region for Next.js proxy rewrites when `ingestEndpoint` is omitted
   * (`'global'` default, or `'cn'` for `https://ingest-cn.prooftrace.dev`).
   * Also reads `process.env.PROOFTRACE_REGION || process.env.NEXT_PUBLIC_PROOFTRACE_REGION`.
   */
  region?: 'global' | 'cn';
  /**
   * Explicit release string injected as `NEXT_PUBLIC_PROOFTRACE_RELEASE`.
   * When omitted, auto-derives a short commit release from `VERCEL_GIT_COMMIT_SHA`,
   * `RAILWAY_GIT_COMMIT_SHA`, or `GITHUB_SHA` if present.
   */
  release?: string;
}

function normalizeProxyPath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_PROXY_PATH;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function detectDefaultRelease(): string | undefined {
  if (typeof process === 'undefined') return undefined;
  const explicit = process.env.NEXT_PUBLIC_PROOFTRACE_RELEASE?.trim();
  if (explicit) return explicit;

  const sha = (
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.RAILWAY_GIT_COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    ''
  ).trim();
  const pkgName = process.env.npm_package_name?.trim();
  const pkgVer = process.env.npm_package_version?.trim();

  if (sha) {
    const shortSha = sha.slice(0, 7);
    return pkgName ? `${pkgName}@${shortSha}` : shortSha;
  }
  if (pkgName && pkgVer) {
    return `${pkgName}@${pkgVer}`;
  }
  return undefined;
}

function applyProofTraceToConfig<T extends NextConfigLike>(
  nextConfig: T,
  options: WithProofTraceOptions
): T {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const rawRegion = (
    options.region ??
    env?.PROOFTRACE_REGION ??
    env?.NEXT_PUBLIC_PROOFTRACE_REGION ??
    'global'
  )
    .trim()
    .toLowerCase();
  const regionDefaultEndpoint = rawRegion === 'cn' ? CN_INGEST_ENDPOINT : DEFAULT_INGEST_ENDPOINT;
  const ingestEndpoint = (
    options.ingestEndpoint ??
    env?.PROOFTRACE_INGEST_ENDPOINT ??
    env?.NEXT_PUBLIC_PROOFTRACE_ENDPOINT ??
    regionDefaultEndpoint
  )
    .trim()
    .replace(/\/+$/, '');

  // Static exports (`output: 'export'`) do not support Next.js rewrites
  const isStaticExport = nextConfig.output === 'export';
  const proxyEnabled =
    options.proxyPath !== false && (!isStaticExport || typeof options.proxyPath === 'string');
  const proxyPrefix = proxyEnabled
    ? normalizeProxyPath(typeof options.proxyPath === 'string' ? options.proxyPath : DEFAULT_PROXY_PATH)
    : '';

  const resolvedRelease = options.release?.trim() || detectDefaultRelease();

  const mergedEnv: Record<string, string | undefined> = {
    ...(nextConfig.env ?? {}),
    ...(proxyEnabled ? { NEXT_PUBLIC_PROOFTRACE_PROXY_PATH: proxyPrefix } : {}),
    ...(resolvedRelease && !nextConfig.env?.NEXT_PUBLIC_PROOFTRACE_RELEASE
      ? { NEXT_PUBLIC_PROOFTRACE_RELEASE: resolvedRelease }
      : {}),
  };

  if (!proxyEnabled) {
    return {
      ...nextConfig,
      env: mergedEnv,
    };
  }

  const proxyRule: NextRewriteRule = {
    source: `${proxyPrefix}/v1/:path*`,
    destination: `${ingestEndpoint}/v1/:path*`,
    ...(nextConfig.basePath ? { basePath: false } : {}),
    ...(nextConfig.i18n ? { locale: false } : {}),
  };

  const originalRewrites = nextConfig.rewrites;

  const wrappedRewrites = async (): Promise<NextRewritesResult> => {
    if (!originalRewrites) {
      return [proxyRule];
    }
    const existing = await originalRewrites();
    if (Array.isArray(existing)) {
      return [proxyRule, ...existing];
    }
    return {
      ...existing,
      beforeFiles: [proxyRule, ...(existing.beforeFiles ?? [])],
    };
  };

  return {
    ...nextConfig,
    env: mergedEnv,
    rewrites: wrappedRewrites,
  };
}

/**
 * Wraps your `next.config.ts` / `next.config.mjs` to enable first-party ingest proxying
 * (bypassing ad-blockers & CORS) and automatic release injection.
 */
export function withProofTrace<T extends NextConfigLike>(
  nextConfig: T,
  options?: WithProofTraceOptions
): T;
export function withProofTrace<T extends NextConfigLike>(
  nextConfig: (phase: string, defaultConfig: Record<string, unknown>) => T | Promise<T>,
  options?: WithProofTraceOptions
): (phase: string, defaultConfig: Record<string, unknown>) => Promise<T>;
export function withProofTrace<T extends NextConfigLike>(
  nextConfig: NextConfigInput<T> = {} as T,
  options: WithProofTraceOptions = {}
): NextConfigInput<T> {
  if (typeof nextConfig === 'function') {
    return async (phase: string, defaultConfig: Record<string, unknown>) => {
      const resolved = await nextConfig(phase, defaultConfig);
      return applyProofTraceToConfig(resolved, options);
    };
  }
  return applyProofTraceToConfig(nextConfig, options);
}

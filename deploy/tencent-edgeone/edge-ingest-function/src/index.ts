/**
 * ProofTrace Edge Ingest Function for Tencent Cloud EdgeOne (`ingest-cn.prooftrace.dev/*`)
 *
 * Brings China / APAC accelerated traffic on `ingest-cn.prooftrace.dev` to full security parity
 * with the Cloudflare Edge Worker (`ingest.prooftrace.dev`):
 *
 * 1. Zero-origin-RTT CORS preflight (`OPTIONS /v1/*`) at the nearest EdgeOne PoP.
 * 2. Strips any client-spoofed `x-pt-edge-*`, `x-prooftrace-edge-*`, `x-geo-*`, and `x-real-ip` headers.
 * 3. Injects authoritative client IP (`request.eo.clientIp` / `eo-connecting-ip`), geolocation
 *    (`countryCodeAlpha2`, `regionCode` / `cityName`), ASN (`request.eo.geo.asn`), and optional
 *    EdgeOne Web Security / Bot headers (`EO-Bot-Tag`, `EO-JA4`).
 * 4. Signs edge telemetry using the shared HMAC-SHA256 protocol verified by `ingest-gateway`
 *    (`PROOFTRACE_EDGE_SIGNING_SECRET`), promoting verified EdgeOne batches to `edge_observed`.
 */

export interface EdgeOneGeoInfo {
  asn?: number | string;
  countryName?: string;
  countryCodeAlpha2?: string;
  countryCodeAlpha3?: string;
  regionName?: string;
  regionCode?: string;
  cityName?: string;
  cisp?: string;
}

export interface EdgeOneRequestMeta {
  clientIp?: string;
  uuid?: string;
  geo?: EdgeOneGeoInfo;
}

export interface EdgeOneRequest extends Request {
  eo?: EdgeOneRequestMeta;
}

export interface EdgeOneFunctionEnv {
  /** Shared HMAC secret matching Railway `PROOFTRACE_EDGE_SIGNING_SECRET`. */
  EDGE_SIGNING_SECRET?: string;
  /** Optional explicit origin base URL (leave empty to forward to the configured EdgeOne origin). */
  ORIGIN_BASE_URL?: string;
}

const ALLOWED_CORS_METHODS = 'POST, GET, OPTIONS';
const ALLOWED_CORS_HEADERS =
  'Content-Type, Content-Encoding, X-Api-Key, X-Secret-Key, X-Session-Id, X-Tab-Id, X-Chunk-Index, X-Start-Client-Ts, X-End-Client-Ts, X-Has-Full-Snapshot, X-Events-Count, X-Request-Id, traceparent';

const STRIP_SPOOFABLE_HEADERS = [
  'x-pt-edge-client-ip',
  'x-pt-edge-asn',
  'x-pt-edge-as-org',
  'x-pt-edge-bot-score',
  'x-pt-edge-threat-score',
  'x-pt-edge-ja4',
  'x-prooftrace-edge-sig',
  'x-prooftrace-edge-ts',
  'x-prooftrace-edge-colo',
  'x-prooftrace-edge-provider',
  'x-geo-country',
  'x-geo-region',
  'x-eo-country',
  'x-eo-region',
  'eo-country',
  'eo-region',
  'x-real-ip',
] as const;

function buildCorsHeaders(origin: string | null): Headers {
  const headers = new Headers();
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
  } else {
    headers.set('Access-Control-Allow-Origin', '*');
  }
  headers.set('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
  headers.set('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function parseEdgeOneBotScore(rawTag: string | null): string {
  const trimmed = (rawTag || '').trim();
  if (!trimmed) return '';
  if (/^\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const candidate = parsed.botScore ?? parsed.bot_score ?? parsed.score;
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(Math.max(0, Math.min(100, Math.round(candidate))));
    }
  } catch {
    // Non-JSON bot tag; ignore score parsing
  }
  return '';
}

function sanitizeHeaderAscii(raw: unknown): string {
  return String(raw == null ? '' : raw)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim();
}

function buildOriginUrl(requestUrl: string, env: EdgeOneFunctionEnv): string {
  const override = env.ORIGIN_BASE_URL?.trim();
  if (!override) return requestUrl;
  const incoming = new URL(requestUrl);
  const base = new URL(override);
  base.pathname = incoming.pathname;
  base.search = incoming.search;
  return base.toString();
}

export async function buildSignedEdgeOneHeaders(
  request: EdgeOneRequest,
  env: EdgeOneFunctionEnv = {},
  nowMs = Date.now()
): Promise<Headers> {
  const headers = new Headers(request.headers);
  const eo = request.eo;
  const geo = eo?.geo;

  // Capture any authoritative EdgeOne security headers before stripping spoofable x-pt-* headers
  const botScore = parseEdgeOneBotScore(
    request.headers.get('eo-bot-score') || request.headers.get('eo-bot-tag')
  );
  const ja4 = (
    request.headers.get('eo-ja4') ||
    request.headers.get('eo-tls-ja4') ||
    ''
  ).trim();

  for (const name of STRIP_SPOOFABLE_HEADERS) {
    headers.delete(name);
  }

  const clientIp = sanitizeHeaderAscii(eo?.clientIp || request.headers.get('eo-connecting-ip') || '')
    .split(',')[0]
    .trim();
  const country = sanitizeHeaderAscii(geo?.countryCodeAlpha2 || '').toUpperCase();
  const region = sanitizeHeaderAscii(geo?.regionCode || geo?.regionName || geo?.cityName || '');
  const asn = geo?.asn !== undefined && geo?.asn !== null ? sanitizeHeaderAscii(geo.asn) : '';
  const asOrg = sanitizeHeaderAscii(geo?.cisp || '');
  const threatScore = '';
  const colo = country ? `eo-${country.toLowerCase()}` : 'eo-edge';

  if (clientIp) {
    headers.set('x-pt-edge-client-ip', clientIp);
    headers.set('x-real-ip', clientIp);
    headers.set('eo-connecting-ip', clientIp);
  }
  if (country) {
    headers.set('x-geo-country', country);
    headers.set('x-eo-country', country);
  }
  if (region) {
    headers.set('x-geo-region', region);
    headers.set('x-eo-region', region);
  }
  if (asn) headers.set('x-pt-edge-asn', asn);
  if (asOrg) headers.set('x-pt-edge-as-org', asOrg);
  if (botScore) headers.set('x-pt-edge-bot-score', botScore);
  if (ja4) headers.set('x-pt-edge-ja4', ja4);
  headers.set('x-prooftrace-edge-colo', colo);
  headers.set('x-prooftrace-edge-provider', 'tencent-edgeone');

  const signingSecret = env.EDGE_SIGNING_SECRET?.trim();
  if (signingSecret) {
    const tsStr = String(Math.floor(nowMs / 1000));
    const payload = [tsStr, clientIp, asn, asOrg, botScore, threatScore, ja4, colo].join('|');
    const sig = await hmacSha256Hex(signingSecret, payload);
    headers.set('x-prooftrace-edge-ts', tsStr);
    headers.set('x-prooftrace-edge-sig', sig);
  }

  return headers;
}

export async function handleEdgeOneRequest(
  request: EdgeOneRequest,
  env: EdgeOneFunctionEnv = {},
  fetcher: typeof fetch = fetch
): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');

  // Zero-RTT CORS preflight at EdgeOne PoP
  if (request.method === 'OPTIONS' && url.pathname.startsWith('/v1/')) {
    return new Response(null, { status: 204, headers: buildCorsHeaders(origin) });
  }

  const forwardedHeaders = await buildSignedEdgeOneHeaders(request, env);
  const targetUrl = buildOriginUrl(request.url, env);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const bodyBuf = hasBody && request.body ? await request.arrayBuffer() : undefined;

  const init: RequestInit = {
    method: request.method,
    headers: forwardedHeaders,
    redirect: 'manual',
    ...(bodyBuf && bodyBuf.byteLength > 0 ? { body: bodyBuf } : {}),
  };

  return fetcher(targetUrl, init);
}

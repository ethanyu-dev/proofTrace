/**
 * ProofTrace Tencent Cloud EdgeOne Edge Function (Ready-to-paste JS)
 *
 * Bind trigger rule in EdgeOne Console -> Edge Functions:
 *   Host == ingest-cn.prooftrace.dev AND URI Path starts with /v1/
 *
 * Environment / Secret Variables (configure in EdgeOne Edge Function Settings):
 *   - EDGE_SIGNING_SECRET : same value as Railway `PROOFTRACE_EDGE_SIGNING_SECRET`
 *   - ORIGIN_BASE_URL     : optional (leave unset to use EdgeOne configured origin)
 */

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
];

function buildCorsHeaders(origin) {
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

async function hmacSha256Hex(secret, payload) {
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

function parseEdgeOneBotScore(rawTag) {
  const trimmed = (rawTag || '').trim();
  if (!trimmed) return '';
  if (/^\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    const candidate = parsed.botScore ?? parsed.bot_score ?? parsed.score;
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(Math.max(0, Math.min(100, Math.round(candidate))));
    }
  } catch {
    // ignore
  }
  return '';
}

function sanitizeHeaderAscii(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim();
}

function readEnv(key) {
  try {
    // Tencent Cloud EdgeOne Edge Functions inject secrets/variables on the global `env` object
    if (typeof env !== 'undefined' && env && typeof env[key] === 'string') {
      return env[key];
    }
  } catch {
    // ignore ReferenceError when `env` is not defined
  }
  try {
    if (typeof globalThis !== 'undefined') {
      if (globalThis.env && typeof globalThis.env[key] === 'string') {
        return globalThis.env[key];
      }
      if (typeof globalThis[key] === 'string') {
        return globalThis[key];
      }
    }
  } catch {
    // ignore
  }
  try {
    if (key === 'EDGE_SIGNING_SECRET' && typeof EDGE_SIGNING_SECRET === 'string') {
      return EDGE_SIGNING_SECRET;
    }
    if (key === 'ORIGIN_BASE_URL' && typeof ORIGIN_BASE_URL === 'string') {
      return ORIGIN_BASE_URL;
    }
  } catch {
    // ignore ReferenceError when bare lexical globals are not defined
  }
  return '';
}

async function handleRequest(request) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');

  if (request.method === 'OPTIONS' && url.pathname.startsWith('/v1/')) {
    return new Response(null, { status: 204, headers: buildCorsHeaders(origin) });
  }

  const headers = new Headers(request.headers);
  const eo = request.eo || {};
  const geo = eo.geo || {};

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

  const clientIp = sanitizeHeaderAscii(eo.clientIp || request.headers.get('eo-connecting-ip') || '')
    .split(',')[0]
    .trim();
  const country = sanitizeHeaderAscii(geo.countryCodeAlpha2 || '').toUpperCase();
  const region = sanitizeHeaderAscii(geo.regionCode || geo.regionName || geo.cityName || '');
  const asn = geo.asn !== undefined && geo.asn !== null ? sanitizeHeaderAscii(geo.asn) : '';
  const asOrg = sanitizeHeaderAscii(geo.cisp || '');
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

  const signingSecret = readEnv('EDGE_SIGNING_SECRET').trim();
  if (signingSecret) {
    const tsStr = String(Math.floor(Date.now() / 1000));
    const payload = [tsStr, clientIp, asn, asOrg, botScore, threatScore, ja4, colo].join('|');
    const sig = await hmacSha256Hex(signingSecret, payload);
    headers.set('x-prooftrace-edge-ts', tsStr);
    headers.set('x-prooftrace-edge-sig', sig);
  }

  const originOverride = readEnv('ORIGIN_BASE_URL').trim();
  let targetUrl = request.url;
  if (originOverride) {
    const base = new URL(originOverride);
    base.pathname = url.pathname;
    base.search = url.search;
    targetUrl = base.toString();
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  return fetch(targetUrl, {
    method: request.method,
    headers,
    redirect: 'manual',
    ...(hasBody ? { body: request.body } : {}),
  });
}

addEventListener('fetch', (event) => {
  event.respondWith(handleRequest(event.request));
});

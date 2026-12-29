import crypto from 'node:crypto';
import http from 'node:http';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '::';
const DIST_DIR = path.resolve(process.env.DIST_DIR ?? '/app/dist');
const CONSOLE_API_URL = (process.env.CONSOLE_API_URL ?? '').replace(/\/+$/, '');
const INGEST_GATEWAY_URL = (process.env.INGEST_GATEWAY_URL ?? CONSOLE_API_URL).replace(/\/+$/, '');
const UPSTREAM_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS ?? 30_000);
const UPSTREAM_AGENT_TIMEOUT_MS = Number(process.env.PROXY_AGENT_TIMEOUT_MS ?? 150_000);
const SLOW_PROXY_MS = Number(process.env.SLOW_PROXY_MS ?? 1_500);
const MAX_PROXY_BODY_BYTES = Number(process.env.MAX_PROXY_BODY_BYTES ?? 5 * 1024 * 1024);
const ENABLE_PROXY_GZIP = process.env.ENABLE_PROXY_GZIP !== '0';
const RAW_PROXY_GZIP_MIN_BYTES = Number(process.env.PROXY_GZIP_MIN_BYTES ?? 4096);
const PROXY_GZIP_MIN_BYTES = Number.isFinite(RAW_PROXY_GZIP_MIN_BYTES)
  ? Math.max(0, RAW_PROXY_GZIP_MIN_BYTES)
  : 4096;
const ALLOW_PUBLIC_METRICS = process.env.ALLOW_PUBLIC_METRICS === '1';
const METRICS_BEARER_TOKEN = (process.env.METRICS_BEARER_TOKEN ?? '').trim();
const DRAIN_DELAY_MS = Number(
  process.env.SHUTDOWN_DRAIN_DELAY_MS ?? (process.env.NODE_ENV === 'production' ? 3_000 : 0)
);

let draining = false;

function isLocalhostHost(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

export function parseCspOriginSources(raw, { allowLocalhostHttp = false } = {}) {
  if (!raw || typeof raw !== 'string') return { origins: [], rejected: [] };
  const tokens = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const origins = [];
  const rejected = [];
  const seen = new Set();

  for (const token of tokens) {
    if (/[\s;,'"`]/.test(token) || token === '*' || /^https?:$/i.test(token)) {
      rejected.push(token);
      continue;
    }

    // Valid CSP3 HTTPS subdomain wildcard: https://*.example.com or *.example.com
    const wildcardMatch = token.match(/^(?:https:\/\/)?\*\.([a-z0-9.-]+)$/i);
    if (wildcardMatch) {
      const base = wildcardMatch[1].toLowerCase().replace(/^\.+|\.+$/g, '');
      if (!base || !base.includes('.') || base.includes('..')) {
        rejected.push(token);
        continue;
      }
      const normalized = `https://*.${base}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        origins.push(normalized);
      }
      continue;
    }

    let parsed;
    try {
      parsed = new URL(token);
    } catch {
      rejected.push(token);
      continue;
    }
    if (parsed.username || parsed.password || parsed.hostname.includes('*')) {
      rejected.push(token);
      continue;
    }
    if (parsed.protocol === 'https:') {
      const normalized = parsed.origin.toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        origins.push(normalized);
      }
      continue;
    }
    if (parsed.protocol === 'http:' && allowLocalhostHttp && isLocalhostHost(parsed.hostname)) {
      const normalized = parsed.origin.toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        origins.push(normalized);
      }
      continue;
    }
    rejected.push(token);
  }

  return { origins, rejected };
}

/**
 * Builds the Web Console Content-Security-Policy header.
 *
 * Security model (Option 2 — zero-restart project CSS support + app-layer replay CSS sanitization):
 * - High-risk directives (`default-src`, `script-src`, `frame-ancestors`, `base-uri`, `form-action`)
 *   remain strictly locked down to `'self'`.
 * - By default, `style-src` and `font-src` permit `https:` so `rrweb-player` can render static CSS
 *   and self-hosted fonts from any project's trusted `allowed_origins` (enforced per-project by
 *   `console-api`'s replay CSS sanitizer) without restarting `web-console` for each new site.
 * - Operators who want browser-level origin lockdown on top can explicitly set
 *   `CSP_TRUSTED_STYLE_ORIGINS` (and optionally `CSP_TRUSTED_FONT_ORIGINS`).
 */
export function buildContentSecurityPolicy(env = process.env, onWarn) {
  const allowLocalhostHttp = env.NODE_ENV !== 'production';
  const rawStyle = (env.CSP_TRUSTED_STYLE_ORIGINS ?? '').trim();
  const rawFont = (env.CSP_TRUSTED_FONT_ORIGINS ?? '').trim();

  let styleSrc;
  if (rawStyle) {
    const parsedStyle = parseCspOriginSources(rawStyle, { allowLocalhostHttp });
    if (parsedStyle.rejected.length > 0) {
      onWarn?.('Ignored invalid CSP_TRUSTED_STYLE_ORIGINS entries', {
        rejected: parsedStyle.rejected,
      });
    }
    const sources = ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'];
    for (const o of parsedStyle.origins) {
      if (!sources.includes(o)) sources.push(o);
    }
    styleSrc = `style-src ${sources.join(' ')}`;
  } else {
    styleSrc = "style-src 'self' 'unsafe-inline' https:";
  }

  let fontSrc;
  if (rawFont || rawStyle) {
    const parsedFont = parseCspOriginSources(rawFont || rawStyle, { allowLocalhostHttp });
    if (rawFont && parsedFont.rejected.length > 0) {
      onWarn?.('Ignored invalid CSP_TRUSTED_FONT_ORIGINS entries', {
        rejected: parsedFont.rejected,
      });
    }
    const sources = ["'self'", 'https://fonts.gstatic.com', 'data:'];
    for (const o of parsedFont.origins) {
      if (!sources.includes(o)) sources.push(o);
    }
    fontSrc = `font-src ${sources.join(' ')}`;
  } else {
    fontSrc = "font-src 'self' https: data:";
  }

  return [
    "default-src 'self'",
    "script-src 'self'",
    styleSrc,
    fontSrc,
    "img-src 'self' data: https:",
    "connect-src 'self' https: http:",
    "frame-src 'self' blob: data:",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export function buildSecurityHeaders(env = process.env, onWarn) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': buildContentSecurityPolicy(env, onWarn),
  };
}

const SECURITY_HEADERS = buildSecurityHeaders(process.env, (msg, fields) =>
  logJson('warn', msg, fields)
);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function logJson(level, msg, fields = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: 'web-console-proxy',
    msg,
    ...fields,
  });
  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function isMetricsAllowed(req) {
  if (METRICS_BEARER_TOKEN) {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const supplied = (m?.[1] || String(req.headers['x-metrics-token'] || '')).trim();
    if (!supplied) return false;
    const a = crypto.createHash('sha256').update(supplied).digest();
    const b = crypto.createHash('sha256').update(METRICS_BEARER_TOKEN).digest();
    return crypto.timingSafeEqual(a, b);
  }
  return ALLOW_PUBLIC_METRICS;
}

class BodyTooLargeError extends Error {
  constructor(limit) {
    super(`Request body exceeds ${limit} byte proxy limit`);
  }
}

function readBody(req, maxBytes = MAX_PROXY_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      reject(new BodyTooLargeError(maxBytes));
      return;
    }
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      total += c.byteLength;
      if (total > maxBytes) {
        aborted = true;
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/json|application\/javascript|application\/xml|image\/svg\+xml|text\/)/i;

export function shouldCompressProxyResponse({
  acceptEncoding = '',
  contentType = '',
  contentLength = null,
  status = 200,
  method = 'GET',
  enabled = ENABLE_PROXY_GZIP,
  minBytes = PROXY_GZIP_MIN_BYTES,
}) {
  if (!enabled) return false;
  if (method === 'HEAD' || status < 200 || status === 204 || status === 304) return false;
  const ae = String(acceptEncoding || '');
  if (!/\bgzip\b/i.test(ae) || /\bgzip\s*;\s*q\s*=\s*0(?:\.0*)?(?:\s*,|\s*$)/i.test(ae)) {
    return false;
  }
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!ct || ct === 'text/event-stream' || !COMPRESSIBLE_CONTENT_TYPE_RE.test(ct)) return false;
  if (contentLength !== null && Number.isFinite(contentLength) && contentLength < minBytes) {
    return false;
  }
  return true;
}

export function resolveProxyTimeoutMs({
  urlPath = '/',
  accept = '',
  defaultTimeoutMs = UPSTREAM_TIMEOUT_MS,
  agentTimeoutMs = UPSTREAM_AGENT_TIMEOUT_MS,
}) {
  const cleanPath = String(urlPath || '/').split('?')[0];
  const isSse = /\btext\/event-stream\b/i.test(String(accept || ''));
  const isLongAgentRoute =
    /^\/api\/projects\/[^/]+\/agent\/threads\/[^/]+\/messages$/.test(cleanPath) ||
    /^\/api\/projects\/[^/]+\/security\/automation-clusters\/[^/]+\/investigate$/.test(cleanPath);
  return isSse || isLongAgentRoute ? Math.max(defaultTimeoutMs, agentTimeoutMs) : defaultTimeoutMs;
}

function appendVaryHeader(existing, token) {
  if (!existing) return token;
  const parts = String(existing)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    return parts.join(', ');
  }
  return [...parts, token].join(', ');
}

async function proxyRequest(req, res, targetBase) {
  if (!targetBase) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream target URL not configured' }));
    return;
  }

  const start = performance.now();
  const requestId =
    String(req.headers['x-request-id'] || '').trim() ||
    `req_${crypto.randomBytes(8).toString('hex')}`;
  const targetUrl = `${targetBase}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'transfer-encoding' ||
      lower === 'content-length'
    ) {
      continue;
    }
    if (Array.isArray(v)) headers.set(k, v.join(', '));
    else if (v !== undefined) headers.set(k, v);
  }
  headers.set('x-request-id', requestId);
  if (!headers.has('x-forwarded-host') && req.headers.host) {
    headers.set('x-forwarded-host', String(req.headers.host));
  }
  if (!headers.has('x-forwarded-proto')) {
    headers.set('x-forwarded-proto', 'http');
  }
  if (!headers.has('x-forwarded-for') && req.socket?.remoteAddress) {
    headers.set('x-forwarded-for', req.socket.remoteAddress);
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  let body;
  if (hasBody) {
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        res.writeHead(413, { 'Content-Type': 'application/json', 'x-request-id': requestId });
        res.end(JSON.stringify({ error: err.message, request_id: requestId }));
        return;
      }
      throw err;
    }
  }

  const abortController = new AbortController();
  const proxyTimeoutMs = resolveProxyTimeoutMs({
    urlPath: req.url,
    accept: String(req.headers.accept || ''),
  });
  const timeoutId = setTimeout(() => abortController.abort(new Error('Proxy timeout')), proxyTimeoutMs);
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      signal: abortController.signal,
    });

    const outHeaders = {};
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === 'transfer-encoding' ||
        lower === 'content-encoding' ||
        lower === 'content-length' ||
        lower === 'set-cookie'
      ) {
        return;
      }
      outHeaders[key] = val;
    });
    const setCookies =
      typeof upstream.headers.getSetCookie === 'function'
        ? upstream.headers.getSetCookie()
        : [];
    if (setCookies.length > 0) {
      outHeaders['set-cookie'] = setCookies;
    }
    outHeaders['x-request-id'] = outHeaders['x-request-id'] || requestId;

    const rawContentLen = upstream.headers.get('content-length');
    const parsedContentLen =
      rawContentLen !== null && rawContentLen.trim() !== '' && Number.isFinite(Number(rawContentLen))
        ? Number(rawContentLen)
        : null;
    const useGzip =
      Boolean(upstream.body) &&
      shouldCompressProxyResponse({
        acceptEncoding: String(req.headers['accept-encoding'] || ''),
        contentType: upstream.headers.get('content-type') || '',
        contentLength: parsedContentLen,
        status: upstream.status,
        method: req.method,
      });

    if (useGzip) {
      outHeaders['content-encoding'] = 'gzip';
      outHeaders['vary'] = appendVaryHeader(outHeaders['vary'] ?? outHeaders['Vary'], 'Accept-Encoding');
      delete outHeaders['Vary'];
      // RFC 9110: transforming a representation with Content-Encoding invalidates a strong ETag
      const etagKey = Object.keys(outHeaders).find((k) => k.toLowerCase() === 'etag');
      if (etagKey && typeof outHeaders[etagKey] === 'string' && !outHeaders[etagKey].startsWith('W/')) {
        outHeaders[etagKey] = `W/${outHeaders[etagKey]}`;
      }
    }

    res.writeHead(upstream.status, outHeaders);
    if (
      upstream.body &&
      req.method !== 'HEAD' &&
      upstream.status !== 204 &&
      upstream.status !== 304
    ) {
      // Stream upstream responses directly (supports SSE/MCP streaming and compresses large replay/analytics JSON)
      if (useGzip) {
        await pipeline(Readable.fromWeb(upstream.body), createGzip({ level: 5 }), res);
      } else {
        await pipeline(Readable.fromWeb(upstream.body), res);
      }
    } else {
      res.end();
    }

    const durMs = Number((performance.now() - start).toFixed(2));
    if (upstream.status >= 500) {
      logJson('error', 'Upstream returned 5xx', {
        request_id: requestId,
        method: req.method,
        path: (req.url ?? '/').split('?')[0],
        status: upstream.status,
        duration_ms: durMs,
      });
    } else if (durMs >= SLOW_PROXY_MS) {
      logJson('warn', 'Slow proxied upstream request', {
        request_id: requestId,
        method: req.method,
        path: (req.url ?? '/').split('?')[0],
        status: upstream.status,
        duration_ms: durMs,
      });
    }
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined;
    if (code === 'ERR_STREAM_PREMATURE_CLOSE' || (res.destroyed && res.headersSent)) {
      return;
    }
    const durMs = Number((performance.now() - start).toFixed(2));
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message === 'Proxy timeout');
    logJson('error', isTimeout ? 'Upstream proxy timeout' : 'Upstream proxy error', {
      request_id: requestId,
      method: req.method,
      path: (req.url ?? '/').split('?')[0],
      duration_ms: durMs,
      error: err instanceof Error ? err.message : String(err),
    });
    if (!res.headersSent) {
      res.writeHead(isTimeout ? 504 : 502, {
        'Content-Type': 'application/json',
        'x-request-id': requestId,
      });
      res.end(
        JSON.stringify({
          error: isTimeout ? 'Upstream gateway timeout' : 'Upstream proxy error',
          request_id: requestId,
        })
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

async function serveFile(res, filePath, cacheControl) {
  const data = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': cacheControl,
    'Content-Length': String(data.byteLength),
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];

  if (urlPath === '/health' || urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'web-console-proxy' }));
    return;
  }

  if (urlPath === '/readyz') {
    if (draining) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'draining', ready: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ready', ready: true }));
    return;
  }

  if (urlPath === '/runtime-config.js') {
    const cfg = {
      demoSiteUrl: process.env.PUBLIC_DEMO_URL ?? '',
      consoleUrl: process.env.PUBLIC_CONSOLE_URL ?? '',
      ingestEndpoint: process.env.PUBLIC_INGEST_URL ?? '',
      apiKey: process.env.PUBLIC_TRACKER_API_KEY ?? 'pk_demo_prooftrace_2026',
    };
    const js = `window.__PROOFTRACE_CONFIG__ = ${JSON.stringify(cfg)};\n`;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(js);
    return;
  }

  if (urlPath.startsWith('/api/') || urlPath.startsWith('/demo-api/') || urlPath === '/mcp') {
    await proxyRequest(req, res, CONSOLE_API_URL);
    return;
  }

  if (urlPath === '/metrics') {
    if (!isMetricsAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error:
            'Metrics endpoint is disabled on public proxy (configure METRICS_BEARER_TOKEN or scrape internal service port)',
        })
      );
      return;
    }
    await proxyRequest(req, res, INGEST_GATEWAY_URL);
    return;
  }

  if (urlPath.startsWith('/v1/')) {
    await proxyRequest(req, res, INGEST_GATEWAY_URL);
    return;
  }

  // Static SPA file serving with safe path resolution
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const candidate = path.resolve(DIST_DIR, rel);
  const distPrefix = DIST_DIR.endsWith(path.sep) ? DIST_DIR : `${DIST_DIR}${path.sep}`;
  if (candidate === DIST_DIR || candidate.startsWith(distPrefix)) {
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) {
        const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
        await serveFile(res, candidate, cache);
        return;
      }
    } catch {
      // Fallback to index.html for SPA routes
    }
  }

  try {
    await serveFile(res, path.join(DIST_DIR, 'index.html'), 'no-cache');
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
});

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fsSync.realpathSync(fileURLToPath(import.meta.url)) === fsSync.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isDirectEntrypoint()) {
  server.listen(PORT, HOST, () => {
    logJson('info', 'static-server started', {
      host: HOST,
      port: PORT,
      dist: DIST_DIR,
      api: CONSOLE_API_URL || 'unset',
      ingest: INGEST_GATEWAY_URL || 'unset',
    });
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    draining = true;
    logJson('info', 'static-server shutting down', { signal, drain_delay_ms: DRAIN_DELAY_MS });
    const closeNow = () => {
      server.close(() => process.exit(0));
    };
    if (DRAIN_DELAY_MS > 0) {
      setTimeout(closeNow, DRAIN_DELAY_MS).unref();
    } else {
      closeNow();
    }
    setTimeout(() => process.exit(1), Math.max(8_000, DRAIN_DELAY_MS + 8_000)).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

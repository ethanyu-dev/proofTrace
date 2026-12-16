import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '::';
const DIST_DIR = path.resolve(process.env.DIST_DIR ?? '/app/dist');
const CONSOLE_API_URL = (process.env.CONSOLE_API_URL ?? '').replace(/\/+$/, '');
const INGEST_GATEWAY_URL = (process.env.INGEST_GATEWAY_URL ?? CONSOLE_API_URL).replace(/\/+$/, '');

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function proxyRequest(req, res, targetBase) {
  if (!targetBase) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream target URL not configured' }));
    return;
  }

  const targetUrl = `${targetBase}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length') {
      continue;
    }
    if (Array.isArray(v)) headers.set(k, v.join(', '));
    else if (v !== undefined) headers.set(k, v);
  }
  if (!headers.has('x-forwarded-host') && req.headers.host) {
    headers.set('x-forwarded-host', String(req.headers.host));
  }
  if (!headers.has('x-forwarded-proto')) {
    headers.set('x-forwarded-proto', 'http');
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const body = hasBody ? await readBody(req) : undefined;

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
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

    const buf = Buffer.from(await upstream.arrayBuffer());
    outHeaders['content-length'] = String(buf.byteLength);
    res.writeHead(upstream.status, outHeaders);
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream proxy error', message: err instanceof Error ? err.message : String(err) }));
  }
}

async function serveFile(res, filePath, cacheControl) {
  const data = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': cacheControl,
    'Content-Length': String(data.byteLength),
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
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

  if (urlPath.startsWith('/v1/') || urlPath === '/metrics') {
    await proxyRequest(req, res, INGEST_GATEWAY_URL);
    return;
  }

  // Static SPA file serving with safe path resolution
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const candidate = path.resolve(DIST_DIR, rel);
  if (candidate.startsWith(DIST_DIR)) {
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

server.listen(PORT, HOST, () => {
  console.log(
    `[static-server] listening on http://[${HOST}]:${PORT} (dist=${DIST_DIR}, api=${CONSOLE_API_URL || 'unset'}, ingest=${INGEST_GATEWAY_URL || 'unset'})`
  );
});

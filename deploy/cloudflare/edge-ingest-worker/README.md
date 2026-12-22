# ProofTrace Edge Ingest & SDK CDN Worker

Cloudflare Worker mounted on `ingest.prooftrace.dev/*` to accelerate Asia/China/Global telemetry ingestion and host the standalone `@prooftrace/sdk-web` browser ESM bundle.

## Capabilities

1. **Zero-Origin-RTT CORS Preflight (`OPTIONS /v1/*`)**: Answered directly at the nearest Cloudflare PoP (`204 No Content`, `X-ProofTrace-Edge: preflight`).
2. **Edge-Cached Remote Config (`GET /v1/config`)**: Caches per `(sha256(api_key), origin)` for `30s` at Cloudflare Edge (`X-ProofTrace-Edge: config-hit`), preserving origin `allowed_origins` enforcement.
3. **Verified Fast-Ack (`POST /v1/e` & `POST /v1/r`)**: Once `(api_key, origin)` is verified by the origin (60s edge cache), validates payload size / replay headers / gzip magic at edge, returns `202 Accepted` immediately (`X-ProofTrace-Edge: fast-ack`), and forwards to Railway Singapore in `ctx.waitUntil()` with up to 3 attempts on 5xx/timeout. Evicts auth cache immediately if origin returns `401`/`403`.
4. **Self-Hosted Edge SDK CDN (`GET /sdk/*`)**: Serves the slim standalone `@prooftrace/sdk-web` ESM bundle (~280 KB raw / ~87 KB gzip) from Cloudflare R2 (`prooftrace-sdk-cdn`, APAC) + Cloudflare Edge Cache, with automatic origin self-seeding fallback from `ingest-gateway`.

## Deploy & Upload SDK CDN Bundle

```bash
# 1. Build workspace & slim browser SDK CDN bundle
pnpm build
pnpm run build:sdk-cdn

# 2. Upload versioned + latest bundles to R2 (APAC bucket: prooftrace-sdk-cdn)
SDK_VER=$(node -p "require('./packages/sdk-web/package.json').version")
npx wrangler r2 object put "prooftrace-sdk-cdn/sdk/v${SDK_VER}/prooftrace-sdk.mjs" \
  --file "deploy/cloudflare/edge-ingest-worker/sdk-dist/v${SDK_VER}/prooftrace-sdk.mjs" \
  --content-type "application/javascript; charset=utf-8" \
  --cache-control "public, max-age=31536000, immutable"

npx wrangler r2 object put "prooftrace-sdk-cdn/sdk/latest/prooftrace-sdk.mjs" \
  --file "deploy/cloudflare/edge-ingest-worker/sdk-dist/latest/prooftrace-sdk.mjs" \
  --content-type "application/javascript; charset=utf-8" \
  --cache-control "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"

npx wrangler r2 object put "prooftrace-sdk-cdn/sdk/manifest.json" \
  --file "deploy/cloudflare/edge-ingest-worker/sdk-dist/manifest.json" \
  --content-type "application/json; charset=utf-8"

# 3. Deploy Worker & bind route ingest.prooftrace.dev/*
npx wrangler deploy -c deploy/cloudflare/edge-ingest-worker/wrangler.jsonc
```

## Verify Live

```bash
# 1. Edge CORS preflight (expect 204 + X-ProofTrace-Edge: preflight)
curl -i -X OPTIONS -H "Origin: https://example.com" https://ingest.prooftrace.dev/v1/r

# 2. Self-hosted SDK CDN (expect 200 + X-ProofTrace-Edge: sdk-cdn-r2 / sdk-cdn-hit)
curl -i https://ingest.prooftrace.dev/sdk/latest/prooftrace-sdk.js | head -n 20

# 3. Health passthrough (expect 200 + X-ProofTrace-Edge: passthrough)
curl -i https://ingest.prooftrace.dev/health
```

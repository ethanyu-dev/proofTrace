# @prooftrace/sdk-web

Lightweight browser telemetry, active dwell / module duration tracking, JS error & Fetch/XHR correlation, and `rrweb` session replay SDK for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

## Installation

```bash
pnpm add @prooftrace/sdk-web
# or
npm install @prooftrace/sdk-web
```

## Quick Start

```ts
import { createTracker } from '@prooftrace/sdk-web';

export const tracker = createTracker({
  apiKey: 'pk_test_xxxxxxxxxxxxxxxxxxxxxxxx',
  endpoint: 'https://your-prooftrace-console.example.com',
  release: 'my-app@1.0.0',
  lifecycle: {
    heartbeatIntervalMs: 30_000,
    idleTimeoutMs: 60_000,
  },
  replay: {
    mode: 'on_error', // 'off' | 'sample' | 'on_error' | 'always'
    bufferWindowMs: 60_000,
    maskAllInputs: true,
  },
});

// Track custom business events
tracker.track('submit_order', { plan: 'pro', amount: 99 });

// Track sub-tabs / sub-modules inside a page
tracker.trackSubView('pricing-discount', 'tier-rules');

// Track structured API write mutations
tracker.trackApiAction({
  method: 'POST',
  endpoint: '/api/v1/pricing/rules',
  status: 200,
  durationMs: 184,
  moduleKey: 'pricing-discount',
  success: true,
});

// Stitch pre-login anonymous behavior after sign-in
tracker.identify('user_8848', { role: 'ops' });

// Reset identity on sign-out to avoid cross-user mixing
await tracker.reset();
```

## License

MIT

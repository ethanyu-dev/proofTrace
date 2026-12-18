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
  // Optional: defaults to 'https://ingest.prooftrace.dev' (override for self-hosted deployments)
  endpoint: 'https://ingest.prooftrace.dev',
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

## Micro-Frontend Session Replay (Wujie / qiankun / iframe)

`@prooftrace/sdk-web` handles micro-frontend replay out of the box:

- **Wujie (Zero Host Changes)**: Automatically detects `window.__POWERED_BY_WUJIE__` and records the full same-origin host page + `<wujie-app>` open `ShadowRoot`, inlining ShadowRoot `<link rel="stylesheet">` stylesheets, rewriting relative sub-app asset URLs, excluding Wujie's hidden `0x0` JS sandbox iframe, and auto-pausing when `<wujie-app>` detaches or hides in `alive` mode.
- **Optional Host Replay Bridge (Best Fidelity)**: Host apps can install a 1-line multiplexed bridge (`installHostReplayBridge()`) or set `replay.exposeHostBridge: true` on the host tracker so embedded Wujie/qiankun sub-apps share one host-realm `rrweb.record()` instance with zero prototype conflicts:

```ts
// Host application entry (optional)
import { installHostReplayBridge } from '@prooftrace/sdk-web';

const uninstall = installHostReplayBridge({ maskAllInputs: true });
```

- **Cross-Origin `<iframe>`**: Pass `replay: { recordCrossOriginIframes: true }` on both host and child iframe trackers.
- **Keep-Alive Control**: Call `tracker.pauseReplay()` / `tracker.resumeReplay()` / `tracker.takeReplaySnapshot()` in keep-alive lifecycle hooks if needed.

## License

MIT

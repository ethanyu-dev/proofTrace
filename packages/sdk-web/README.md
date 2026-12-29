# @prooftrace/sdk-web

Lightweight browser telemetry, active dwell / module duration tracking, JS error & Fetch/XHR API health monitoring, Core Web Vitals & frustration signals, and `rrweb` session replay SDK for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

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
  // Optional: defaults to 'https://ingest.prooftrace.dev' (region: 'global').
  // For China mainland / APAC acceleration, pass endpoint: 'https://ingest-cn.prooftrace.dev'
  // (or region: 'cn' / 'auto' for automatic cross-region failover).
  endpoint: 'https://ingest.prooftrace.dev',
  // Optional ordered backup endpoints tried automatically on consecutive transient failures
  // fallbackEndpoints: ['https://ingest-cn.prooftrace.dev'],
  release: 'my-app@1.0.0',
  lifecycle: {
    heartbeatIntervalMs: 30_000,
    idleTimeoutMs: 60_000,
  },
  network: {
    enabled: true,
    slowThresholdMs: 2_000,
    // 10% unbiased sampling of healthy fast requests for API Health error-rate & P50/P95/P99
    healthSampleRate: 0.1,
    // Built-in presets ignore common third-party marketing/analytics/CRM platforms by default
    // (Google GA4/GTM/Ads, Meta, TikTok, Clarity, Baidu, OceanEngine, Tencent, Amplitude, Brevo, Intercom, etc.).
    // Customize via `ignoreDefaultAnalytics: false | ['google', 'cn_platforms', ...]` and `ignoreUrls`:
    ignoreUrls: ['/health', '*.my-analytics-vendor.com'],
  },
  vitals: { enabled: true, sampleRate: 1 },
  frustration: { enabled: true },
  replay: {
    mode: 'on_error', // 'off' | 'sample' | 'on_error' | 'always'
    bufferWindowMs: 60_000,
    triggerOnFrustration: true,
    maskAllInputs: true,
  },
});

// Track custom business events
tracker.track('submit_order', { plan: 'pro', amount: 99 });

// Track sub-tabs / sub-modules inside a page
tracker.setSubModule('tier-rules', { tab: 'pricing-discount' });

// Track structured API write mutations
tracker.trackApiAction({
  method: 'POST',
  apiPath: '/api/v1/pricing/rules',
  httpStatus: 200,
  durationMs: 184,
  bizSuccess: true,
});

// Mark soft-route content ready for SPA / Wujie `$route_perf` timing
tracker.markRouteReady({ module: 'pricing-rules' });

// Stitch pre-login anonymous behavior after sign-in
tracker.identify('user_8848', { role: 'ops' });

// Reset identity on sign-out to avoid cross-user mixing
await tracker.reset();
```

## Stability, Web Vitals & Frustration Signals (v0.4.0)

- **API Health, Third-Party Platform Presets & Custom Ignore Allowlist**: Set `network.healthSampleRate` (e.g. `0.1`) to sample healthy fast requests alongside 100% error/slow capture so ProofTrace can compute unbiased API error rates and P50/P95/P99 latencies. Common third-party marketing, ad-attribution, product-analytics, and CRM beacons (`google`, `global_ads`, `cn_platforms`, `product_analytics`, `marketing_crm`) are ignored automatically by default (`network.ignoreDefaultAnalytics`, set `false` or a preset subset to customize). Merge your own allowlist via `network.ignoreUrls` (substrings, `*.domain.com` wildcards, or `RegExp`), `tracker.addNetworkIgnoreUrls(...)`, or remote `network_ignore_urls`. Use `network.inspectJsonError` to classify HTTP-200 business errors (`$api_biz_error`) and `network.normalizeEndpoint` for custom route grouping (such as GraphQL operations).
- **Console Breadcrumbs & Error Filtering**: Captures `console.warn` / `console.error` into the local 15-item breadcrumb ring buffer (`console.levels`), and supports `error.ignoreErrors`, `error.denyUrls`, and `error.beforeFingerprint`.
- **Core Web Vitals, LoAF & Soft Routes**: `VitalsPlugin` is enabled by default and reports `LCP`, `INP`, `CLS`, `FCP`, `TTFB`, Long Animation Frames (`$long_task`), and SPA/Wujie `$route_perf` timings (optionally finalized with `tracker.markRouteReady()`).
- **Frustration Signals & Replay Linkage**: `FrustrationPlugin` automatically reports `$rage_click` and `$dead_click`, and triggers retroactive replay upload in `on_error` mode (`replay.triggerOnFrustration`, default `true`). Add `data-pt-no-frustration` to high-frequency interactive controls (such as steppers or canvas buttons) to opt out.
- **Hidden SourceMaps**: Pair your build with [`@prooftrace/cli`](https://www.npmjs.com/package/@prooftrace/cli) (`@prooftrace/cli/vite` or `prooftrace sourcemaps upload`) using the same `release` value to symbolicate minified production stacks without serving `.map` files publicly.

## Cybersecurity Telemetry & Forensic Replay (v0.5.0)

`SecurityPlugin` is built in and enabled with zero false-positive baseline discovery by default:

- **Client-Side Supply-Chain, XSS & Phishing Detection**: Automatically reports CSP violations (`$sec_csp_violation`), unauthorized `<script>` / `<iframe>` / `<form action>` DOM tampering (`$sec_dom_tamper`), SRI integrity failures (`$sec_sri_failure`), reverse-proxy phishing hosts / unauthorized clickjacking frames (`$sec_phishing_host`), sensitive-route outbound exfil / copy bursts (`$sec_exfil_suspect`, zero clipboard plaintext access), and non-invasive automation flags (`$sec_bot_signal`).
- **Forensic Replay & Real-Time Directives**: High-severity security events and gateway Piggyback `security_directive.force_replay` signals automatically trigger retroactive `on_error` `rrweb` uploads (`replay.triggerOnSecurity`, default `true`). Subscribe to real-time risk directives with `tracker.onSecurityDirective(...)`:

```ts
const unsubscribe = tracker.onSecurityDirective((directive) => {
  if (directive.challenge_required || directive.step_up_required) {
    // Present Turnstile / MFA step-up challenge in your UI
  }
});

// Emit custom client-side security signals (tagged client_advisory)
tracker.trackSecurityEvent({
  eventName: '$sec_access_anomaly',
  severity: 'medium',
  title: 'Client detected unexpected privilege toggle',
});
```

- **Remote Allowlist Sync**: Configure `allowed_hosts`, `allowed_script_domains`, `allowed_connect_domains`, `allowed_frame_ancestors`, and `sensitive_routes` once in the ProofTrace Security Console — the SDK picks them up automatically via `/v1/config` without redeploying frontend code.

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

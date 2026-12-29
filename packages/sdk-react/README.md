# @prooftrace/sdk-react

First-class React 18/19 Provider, StrictMode-safe singleton lifecycle, strongly-typed custom event hooks, exposure deduplication, declarative click tracking, ErrorBoundary & React 19 root error handlers for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

## Installation

```bash
pnpm add @prooftrace/sdk-react
# or
npm install @prooftrace/sdk-react
```

## Quick Start

```tsx
import {
  ProofTraceProvider,
  ProofTraceErrorBoundary,
  createTypedProofTraceHooks,
} from '@prooftrace/sdk-react';

interface AppEvents {
  select_plan: { plan_id: 'starter' | 'pro'; price_usd: number };
  submit_order: { plan_id: string; amount: number };
  upgrade_modal_viewed: { source: string };
}

export const { useTrack, useTrackExposure, TrackClick } =
  createTypedProofTraceHooks<AppEvents>();

export function App({ user }: { user: { id: string; name: string } | null }) {
  return (
    <ProofTraceProvider
      apiKey={import.meta.env.VITE_PROOFTRACE_API_KEY}
      endpoint="https://ingest.prooftrace.dev"
      release="my-react-app@1.0.0"
      user={user ? { id: user.id, traits: { display_name: user.name } } : null}
      config={{
        network: {
          healthSampleRate: 0.1,
          // Built-in presets ignore GA4/GTM/Meta/TikTok/Baidu/OceanEngine/Amplitude/Brevo/Intercom etc. by default.
          // Append your own path substrings, '*.domain.com' wildcards, or RegExp patterns:
          ignoreUrls: ['/health'],
        },
        vitals: { enabled: true },
        frustration: { enabled: true },
        replay: {
          mode: 'on_error',
          maskAllInputs: true,
          triggerEvents: ['payment_failed'],
          triggerOnFrustration: true,
        },
      }}
    >
      <ProofTraceErrorBoundary fallback={<div>Something went wrong</div>}>
        <PricingSection />
      </ProofTraceErrorBoundary>
    </ProofTraceProvider>
  );
}

function PricingSection() {
  const { track, trackAndFlush } = useTrack();
  useTrackExposure('upgrade_modal_viewed', { source: 'pricing_page' });

  return (
    <TrackClick event="select_plan" props={{ plan_id: 'pro', price_usd: 99 }}>
      <button
        type="button"
        onClick={() => void trackAndFlush('submit_order', { plan_id: 'pro', amount: 99 })}
      >
        Choose Pro
      </button>
    </TrackClick>
  );
}
```

## Declarative `data-pt-event` Tracking

By default `autoTrackDeclarativeEvents` is enabled, so static elements can emit custom events with zero JS handlers:

```tsx
<a
  href="/pricing"
  data-pt-event="hero_cta_click"
  data-pt-props='{"position":"top_banner"}'
>
  View Pricing
</a>
```

## React 19 Root Error Handlers & Production SourceMaps

Forward React 19 `createRoot` / `hydrateRoot` errors (with component stacks) to ProofTrace:

```tsx
import { createRoot } from 'react-dom/client';
import { createReactErrorHandlers } from '@prooftrace/sdk-react';

createRoot(document.getElementById('root')!, {
  ...createReactErrorHandlers(),
}).render(<App />);
```

Use [`@prooftrace/cli`](https://www.npmjs.com/package/@prooftrace/cli) (`@prooftrace/cli/vite` or `npx @prooftrace/cli sourcemaps upload`) with a matching `release` string to symbolicate minified stacks in ProofTrace Stability Issues. Add `data-pt-no-frustration` to controls that intentionally receive rapid clicks to exclude them from `$rage_click` / `$dead_click` detection.

## Cybersecurity Telemetry & Directives (v0.5.0)

`<ProofTraceProvider>` automatically activates `SecurityPlugin` via `@prooftrace/sdk-web` (CSP violations, DOM script/form tampering, SRI failures, phishing host / clickjacking detection, sensitive-route exfil bursts, and `replay.triggerOnSecurity` forensic capture). You can customize allowlists via `config.security` (or remotely in the ProofTrace Security Console) and subscribe to real-time gateway directives through `useProofTrace()`:

```tsx
const { tracker } = useProofTrace();

useEffect(() => {
  if (!tracker) return;
  return tracker.onSecurityDirective((directive) => {
    if (directive.challenge_required) {
      // Trigger Turnstile / CAPTCHA / MFA verification modal
    }
  });
}, [tracker]);
```

## License

MIT

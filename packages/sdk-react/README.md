# @prooftrace/sdk-react

First-class React Provider, StrictMode-safe singleton lifecycle, strongly-typed custom event hooks, exposure deduplication, declarative click tracking, and ErrorBoundary for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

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
        replay: {
          mode: 'on_error',
          maskAllInputs: true,
          triggerEvents: ['payment_failed'],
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

## License

MIT

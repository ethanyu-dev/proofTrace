# @prooftrace/sdk-nextjs

Zero-boilerplate Next.js App Router, first-party ingest proxy (`next.config`), Server Actions / Route Handlers, and `instrumentation.ts` SDK for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

## Installation

```bash
pnpm add @prooftrace/sdk-nextjs
# or
npm install @prooftrace/sdk-nextjs
```

## 1. Enable First-Party Proxy in `next.config.ts` (Recommended)

Routes telemetry through your own domain (`/__pt/v1/*` -> `https://ingest.prooftrace.dev/v1/*`) to bypass browser ad-blockers and CORS preflight overhead, while auto-injecting release SHA:

```ts
// next.config.ts
import type { NextConfig } from 'next';
import { withProofTrace } from '@prooftrace/sdk-nextjs/config';

const nextConfig: NextConfig = {};

export default withProofTrace(nextConfig, {
  proxyPath: '/__pt',
});
```

## 2. Mount Provider in `app/layout.tsx`

`<ProofTraceNextProvider>` is a `'use client'` component that automatically reads `NEXT_PUBLIC_PROOFTRACE_API_KEY`, uses your `withProofTrace()` proxy, normalizes dynamic routes (`/blog/[slug]`) without breaking SSG/ISR (no `useSearchParams()` bailout), and enables zero-JS Server Component `data-pt-event` tracking:

```tsx
// app/layout.tsx
import { ProofTraceNextProvider } from '@prooftrace/sdk-nextjs';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <ProofTraceNextProvider
          config={{
            network: { healthSampleRate: 0.1 },
            vitals: { enabled: true },
            frustration: { enabled: true },
            replay: { triggerOnFrustration: true },
          }}
        >
          {children}
        </ProofTraceNextProvider>
      </body>
    </html>
  );
}
```

## 3. Track Custom Events (RSC + Client Components + Server Actions)

### Server Components (Zero `'use client'` required)

```tsx
<a
  href="/pricing"
  data-pt-event="hero_cta_click"
  data-pt-props='{"position":"hero"}'
>
  View Pricing
</a>
```

### Client Components (Typed Hooks)

```tsx
'use client';
import { useTrack, useTrackExposure } from '@prooftrace/sdk-nextjs';

export function PricingCard() {
  const { track, trackAndFlush } = useTrack();
  useTrackExposure('pricing_section_viewed', { variant: 'v2' });

  return (
    <button
      type="button"
      onClick={() => void trackAndFlush('select_plan', { plan_id: 'pro', price_usd: 99 })}
    >
      Choose Pro
    </button>
  );
}
```

### Server Actions / Route Handlers / Webhooks (Zero `rrweb` or DOM deps)

`trackServerEvent` is fail-open (never throws, 2s default timeout, and built-in circuit breaker). In Next.js 15+, wrap it in `after()` for zero added response latency:

```ts
import { headers } from 'next/headers';
import { after } from 'next/server';
import { trackServerEvent } from '@prooftrace/sdk-nextjs/server';

export async function submitLeadAction(formData: FormData) {
  'use server';
  const reqHeaders = await headers();
  after(() =>
    trackServerEvent('lead_form_submitted', {
      path: '/contact',
      headers: reqHeaders,
      props: { company_size: String(formData.get('size') ?? '') },
    })
  );
}
```

### SSR & Route Handler Error Capture (`instrumentation.ts`)

```ts
// instrumentation.ts
import { createNextRequestErrorHandler } from '@prooftrace/sdk-nextjs/server';

export const onRequestError = createNextRequestErrorHandler();
```

## 4. Production SourceMaps & Web Vitals (v0.4.0)

- Core Web Vitals (`LCP`, `INP`, `CLS`, `FCP`, `TTFB`), LoAF long tasks, and frustration signals (`$rage_click`, `$dead_click`) are enabled automatically in `v0.4.0` and link directly to `on_error` session replays (`replay.triggerOnFrustration`).
- To symbolicate minified production stacks without exposing `.map` files publicly, enable `productionBrowserSourceMaps: true` in `next.config.ts` and upload `.next/static` during CI with [`@prooftrace/cli`](https://www.npmjs.com/package/@prooftrace/cli) using `--delete-after-upload` and the same `release` SHA injected by `withProofTrace()`.

## License

MIT

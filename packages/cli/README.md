# @prooftrace/cli

CLI and Vite build plugin for uploading hidden SourceMaps to ProofTrace and injecting `debugId` references.

## CLI Usage

```bash
npx @prooftrace/cli sourcemaps upload \
  --dir ./dist \
  --release 2026.12.20-a1b2c3 \
  --project proj_xxx \
  --api https://prooftrace.example.com \
  --token pt_pat_xxx \
  --delete-after-upload
```

Environment variables supported as defaults:
- `PROOFTRACE_API_URL`
- `PROOFTRACE_TOKEN`
- `PROOFTRACE_PROJECT_ID`
- `PROOFTRACE_RELEASE`

## Vite Plugin Usage

```ts
import { defineConfig } from 'vite';
import { prooftraceSourceMapPlugin } from '@prooftrace/cli/vite';

export default defineConfig({
  plugins: [
    prooftraceSourceMapPlugin({
      projectId: process.env.PROOFTRACE_PROJECT_ID,
      release: process.env.VITE_APP_RELEASE,
      apiUrl: process.env.PROOFTRACE_API_URL,
      token: process.env.PROOFTRACE_TOKEN,
      deleteAfterUpload: true,
    }),
  ],
});
```

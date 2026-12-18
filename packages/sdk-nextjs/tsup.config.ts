import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};

const sharedDefine = {
  __PROOFTRACE_NEXTJS_SDK_VERSION__: JSON.stringify(pkg.version),
};

export default defineConfig([
  // Client entrypoints: prefixed with 'use client' for Next.js App Router RSC compatibility
  {
    entry: {
      index: 'src/index.ts',
      client: 'src/client.tsx',
    },
    format: ['esm'],
    dts: false,
    clean: true,
    sourcemap: false,
    splitting: false,
    target: 'es2020',
    external: [
      'react',
      'react/jsx-runtime',
      'next',
      'next/navigation',
      '@prooftrace/sdk-react',
      '@prooftrace/sdk-web',
      '@prooftrace/protocol',
    ],
    banner: {
      js: "'use client';",
    },
    define: sharedDefine,
  },
  // Server & next.config entrypoints: zero React / DOM / rrweb dependencies, Node + Edge safe
  {
    entry: {
      server: 'src/server.ts',
      config: 'src/config.ts',
    },
    format: ['esm'],
    dts: false,
    clean: false,
    sourcemap: false,
    splitting: false,
    target: 'es2022',
    external: ['@prooftrace/protocol'],
    define: sharedDefine,
  },
]);

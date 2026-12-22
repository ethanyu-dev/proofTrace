import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    include: [
      'packages/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.ts',
      'deploy/cloudflare/*/test/**/*.test.ts',
    ],
    testTimeout: 15000,
  },
});

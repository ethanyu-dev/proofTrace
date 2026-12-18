import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: false,
  clean: true,
  sourcemap: false,
  splitting: false,
  target: 'es2020',
  external: ['react', 'react/jsx-runtime', '@prooftrace/sdk-web', '@prooftrace/protocol'],
  banner: {
    js: "'use client';",
  },
  define: {
    __PROOFTRACE_REACT_SDK_VERSION__: JSON.stringify(pkg.version),
  },
});

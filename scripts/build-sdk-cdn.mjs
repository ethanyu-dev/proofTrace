import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

// Resolve esbuild from workspace (already installed via vite/tsup)
const require = createRequire(import.meta.url);
let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  const tsupPkgPath = require.resolve('tsup/package.json', { paths: [REPO_ROOT] });
  const tsupRequire = createRequire(tsupPkgPath);
  esbuild = tsupRequire('esbuild');
}

async function main() {
  const sdkPkgPath = resolve(REPO_ROOT, 'packages/sdk-web/package.json');
  const sdkPkg = JSON.parse(await readFile(sdkPkgPath, 'utf8'));
  const version = sdkPkg.version;
  const entry = resolve(REPO_ROOT, 'packages/sdk-web/src/index.ts');
  const outRoot = resolve(REPO_ROOT, 'deploy/cloudflare/edge-ingest-worker/sdk-dist');
  const versionDir = resolve(outRoot, `v${version}`);
  const latestDir = resolve(outRoot, 'latest');

  await rm(outRoot, { recursive: true, force: true });
  await mkdir(versionDir, { recursive: true });
  await mkdir(latestDir, { recursive: true });

  const versionOut = resolve(versionDir, 'prooftrace-sdk.mjs');
  const latestOut = resolve(latestDir, 'prooftrace-sdk.mjs');

  // Browser SDK only needs pure runtime helpers from @prooftrace/protocol (privacy/analytics/clock),
  // not server-side Zod validation schemas (~450KB). Resolving @prooftrace/protocol directly to its
  // pure source modules cuts the CDN bundle by >60% without affecting the npm package contract.
  const protocolBrowserOnlyPlugin = {
    name: 'prooftrace-protocol-browser-slim',
    setup(build) {
      build.onResolve({ filter: /^@prooftrace\/protocol$/ }, () => ({
        path: 'prooftrace-protocol-browser-slim',
        namespace: 'prooftrace-virtual',
      }));
      build.onLoad({ filter: /.*/, namespace: 'prooftrace-virtual' }, () => ({
        contents: [
          `export * from ${JSON.stringify(resolve(REPO_ROOT, 'packages/protocol/src/privacy.ts'))};`,
          `export * from ${JSON.stringify(resolve(REPO_ROOT, 'packages/protocol/src/analytics.ts'))};`,
          `export * from ${JSON.stringify(resolve(REPO_ROOT, 'packages/protocol/src/clock.ts'))};`,
          `export * from ${JSON.stringify(resolve(REPO_ROOT, 'packages/protocol/src/security.ts'))};`,
        ].join('\n'),
        resolveDir: resolve(REPO_ROOT, 'packages/protocol/src'),
        loader: 'ts',
      }));
    },
  };

  await esbuild.build({
    entryPoints: [entry],
    outfile: versionOut,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    treeShaking: true,
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    plugins: [protocolBrowserOnlyPlugin],
    define: {
      __PROOFTRACE_SDK_VERSION__: JSON.stringify(version),
      'process.env.NODE_ENV': '"production"',
    },
    banner: {
      js: `/* @prooftrace/sdk-web v${version} | Self-Hosted Edge ESM Bundle | MIT License */`,
    },
  });

  const bundleBytes = await readFile(versionOut);
  await writeFile(latestOut, bundleBytes);

  const sha256 = createHash('sha256').update(bundleBytes).digest('hex');
  const sriSha384 = `sha384-${createHash('sha384').update(bundleBytes).digest('base64')}`;

  const manifest = {
    package: '@prooftrace/sdk-web',
    version,
    built_at: new Date().toISOString(),
    files: {
      versioned: `/sdk/v${version}/prooftrace-sdk.js`,
      latest: '/sdk/latest/prooftrace-sdk.js',
    },
    byte_size: bundleBytes.byteLength,
    sha256,
    integrity: sriSha384,
  };

  await writeFile(resolve(outRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(
    JSON.stringify(
      {
        ok: true,
        version,
        byte_size: bundleBytes.byteLength,
        integrity: sriSha384,
        out: versionOut,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[build-sdk-cdn] failed:', err);
  process.exit(1);
});

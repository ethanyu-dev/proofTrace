import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  PUBLIC_PACKAGES,
  REPO_ROOT,
  assertLockstepPackageVersion,
  computeTarballDigests,
  expectedTarballFilename,
  formatSha256Sums,
} from './release-lib.mjs';

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 120_000;
const COMMAND_MAX_BUFFER = 16 * 1024 * 1024;

const FORBIDDEN_TARBALL_ENTRY_PATTERNS = [
  /^package\/src\//,
  /^package\/tests?\//,
  /\.map$/,
  /(^|\/)\.env(\.|$)/,
];

const FORBIDDEN_DEPENDENCY_PATTERNS = [/^@prooftrace\/(storage|console-api|ingest-)/];

async function runChecked(command, args, options = {}) {
  try {
    return await execFileAsync(command, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
      ...options,
    });
  } catch (error) {
    const stdout = error?.stdout ? `\nstdout:\n${error.stdout}` : '';
    const stderr = error?.stderr ? `\nstderr:\n${error.stderr}` : '';
    throw new Error(`Command failed: ${command} ${args.join(' ')}${stdout}${stderr}`, {
      cause: error,
    });
  }
}

async function verifyExtractedTarball({
  pkgMeta,
  tarballPath,
  expectedVersion,
  rootLicense,
  scratchDir,
}) {
  const { stdout: listStdout } = await runChecked('tar', ['-tzf', tarballPath]);
  const entries = listStdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const entry of entries) {
    for (const pattern of FORBIDDEN_TARBALL_ENTRY_PATTERNS) {
      assert.equal(pattern.test(entry), false, `${pkgMeta.name} tarball contains forbidden entry: ${entry}`);
    }
  }

  for (const requiredFile of [
    'package/package.json',
    'package/LICENSE',
    'package/README.md',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    ...(pkgMeta.extraRequiredFiles ?? []),
  ]) {
    assert.ok(entries.includes(requiredFile), `${pkgMeta.name} tarball missing required file: ${requiredFile}`);
  }

  const extractDir = join(scratchDir, `extract-${pkgMeta.key}`);
  await mkdir(extractDir, { recursive: true });
  await runChecked('tar', ['-xzf', tarballPath, '-C', extractDir]);

  const packedManifest = JSON.parse(
    await readFile(join(extractDir, 'package', 'package.json'), 'utf8')
  );
  assert.equal(packedManifest.name, pkgMeta.name);
  assert.equal(packedManifest.version, expectedVersion);
  assert.notEqual(packedManifest.private, true, `${pkgMeta.name} must not set private: true`);
  assert.equal(packedManifest.license, 'MIT');
  assert.equal(packedManifest.publishConfig?.access, 'public');
  assert.ok(
    typeof packedManifest.engines?.node === 'string' && packedManifest.engines.node.length > 0,
    `${pkgMeta.name} missing engines.node`
  );

  for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = packedManifest[depField] ?? {};
    for (const [depName, depRange] of Object.entries(deps)) {
      assert.equal(
        String(depRange).startsWith('workspace:'),
        false,
        `${pkgMeta.name}.${depField}.${depName} still uses workspace: protocol (${depRange})`
      );
      for (const forbidden of FORBIDDEN_DEPENDENCY_PATTERNS) {
        assert.equal(forbidden.test(depName), false, `${pkgMeta.name} must not depend on internal ${depName}`);
      }
    }
  }

  const actualDeps = Object.keys(packedManifest.dependencies ?? {}).sort();
  assert.deepEqual(
    actualDeps,
    [...pkgMeta.expectedDependencies].sort(),
    `${pkgMeta.name} runtime dependencies mismatch`
  );

  for (const depName of actualDeps) {
    if (depName.startsWith('@prooftrace/')) {
      assert.equal(
        packedManifest.dependencies[depName],
        expectedVersion,
        `${pkgMeta.name} internal dep ${depName} must pin exact version ${expectedVersion}`
      );
    }
  }

  const packedLicense = await readFile(join(extractDir, 'package', 'LICENSE'), 'utf8');
  assert.equal(packedLicense, rootLicense, `${pkgMeta.name}/LICENSE differs from root LICENSE`);

  const packedReadme = await readFile(join(extractDir, 'package', 'README.md'), 'utf8');
  assert.equal(packedReadme.includes('../../'), false, `${pkgMeta.name}/README.md has broken relative links`);

  for (const clientFile of pkgMeta.clientBannerFiles ?? []) {
    const content = await readFile(join(extractDir, clientFile), 'utf8');
    assert.ok(
      content.startsWith("'use client';") || content.startsWith('"use client";'),
      `${pkgMeta.name} ${clientFile} must start with 'use client' directive for RSC compatibility`
    );
  }

  for (const serverFile of pkgMeta.serverPureFiles ?? []) {
    const content = await readFile(join(extractDir, serverFile), 'utf8');
    assert.equal(
      content.includes('use client'),
      false,
      `${pkgMeta.name} ${serverFile} must not contain 'use client' directive`
    );
    assert.equal(
      content.includes('rrweb'),
      false,
      `${pkgMeta.name} ${serverFile} must not bundle or import rrweb`
    );
  }
}

/**
 * Installs production third-party dependencies offline via `pnpm deploy`, replaces `@prooftrace/*`
 * with the freshly packed `.tgz` tarballs, and validates both ESM runtime execution and strict
 * TypeScript consumer typechecking (NodeNext + Bundler).
 */
async function verifyIsolatedConsumer({ tarballs, expectedVersion, scratchDir }) {
  const stageDir = join(scratchDir, 'consumer-stage');
  await runChecked(
    'pnpm',
    [
      '--config.shamefully-hoist=true',
      '--filter',
      '@prooftrace/sdk-web',
      'deploy',
      '--prod',
      '--legacy',
      stageDir,
    ],
    { cwd: REPO_ROOT }
  );

  // Copy React peer deps & types from the workspace (100% offline, no npmjs fetch of `next`)
  const deployedNodeModules = join(stageDir, 'node_modules');
  const reactPkgNodeModules = resolve(REPO_ROOT, 'packages/sdk-react/node_modules');
  for (const peerPkg of ['react', 'react-dom', '@types/react']) {
    const srcPeer = join(reactPkgNodeModules, peerPkg);
    const dstPeer = join(deployedNodeModules, peerPkg);
    await mkdir(join(dstPeer, '..'), { recursive: true });
    await rm(dstPeer, { recursive: true, force: true });
    await runChecked('cp', ['-RL', srcPeer, dstPeer]);
  }
  const scopeDir = join(deployedNodeModules, '@prooftrace');
  await rm(scopeDir, { recursive: true, force: true });
  await mkdir(scopeDir, { recursive: true });

  for (const pkgMeta of PUBLIC_PACKAGES) {
    const tmpExtract = join(scratchDir, `stage-extract-${pkgMeta.key}`);
    await mkdir(tmpExtract, { recursive: true });
    await runChecked('tar', ['-xzf', tarballs.get(pkgMeta.key), '-C', tmpExtract]);
    const targetDir = join(scopeDir, pkgMeta.key);
    await rm(targetDir, { recursive: true, force: true });
    await runChecked('mv', [join(tmpExtract, 'package'), targetDir]);
  }

  // Remove deployed package source files so stageDir acts purely as an external consumer app
  for (const leftover of ['dist', 'src', 'types', 'package.json', 'README.md', 'LICENSE', 'tsconfig.json', 'tsup.config.ts']) {
    await rm(join(stageDir, leftover), { recursive: true, force: true });
  }
  await writeFile(
    join(stageDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'prooftrace-npm-consumer-smoke',
        version: '0.0.0',
        private: true,
        type: 'module',
      },
      null,
      2
    )}\n`
  );

  // 1. ESM runtime smoke check (including zero-DOM Next.js server & config entrypoints)
  const runtimeSmoke = `
    import assert from 'node:assert/strict';
    import {
      BatchEnvelopeSchema,
      mergeActiveIntervals,
      deriveDefaultModuleFromPath,
      sanitizeUrl,
    } from '@prooftrace/protocol';
    import {
      BehaviorTracker,
      SDK_NAME,
      SDK_VERSION,
      createTracker,
    } from '@prooftrace/sdk-web';
    import {
      REACT_SDK_NAME,
      REACT_SDK_VERSION,
      ProofTraceProvider,
      ProofTraceErrorBoundary,
      createTypedProofTraceHooks,
    } from '@prooftrace/sdk-react';
    import {
      NEXTJS_SERVER_SDK_NAME,
      NEXTJS_SERVER_SDK_VERSION,
      createServerTracker,
      createNextRequestErrorHandler,
    } from '@prooftrace/sdk-nextjs/server';
    import { withProofTrace } from '@prooftrace/sdk-nextjs/config';
    import { uploadSourceMaps, buildArtifactUrlPath } from '@prooftrace/cli';
    import { prooftraceSourceMapPlugin } from '@prooftrace/cli/vite';

    assert.equal(SDK_NAME, '@prooftrace/sdk-web');
    assert.equal(SDK_VERSION, ${JSON.stringify(expectedVersion)});
    assert.equal(REACT_SDK_NAME, '@prooftrace/sdk-react');
    assert.equal(REACT_SDK_VERSION, ${JSON.stringify(expectedVersion)});
    assert.equal(NEXTJS_SERVER_SDK_NAME, '@prooftrace/sdk-nextjs/server');
    assert.equal(NEXTJS_SERVER_SDK_VERSION, ${JSON.stringify(expectedVersion)});
    assert.equal(typeof createTracker, 'function');
    assert.equal(typeof BehaviorTracker, 'function');
    assert.equal(typeof ProofTraceProvider, 'function');
    assert.equal(typeof ProofTraceErrorBoundary, 'function');
    assert.equal(typeof createTypedProofTraceHooks, 'function');
    assert.equal(typeof createServerTracker, 'function');
    assert.equal(typeof createNextRequestErrorHandler, 'function');
    assert.equal(typeof withProofTrace, 'function');
    const nextCfg = withProofTrace({}, { proxyPath: '/__pt', ingestEndpoint: 'https://ingest.prooftrace.dev' });
    assert.equal(nextCfg.env.NEXT_PUBLIC_PROOFTRACE_PROXY_PATH, '/__pt');
    const rewrites = await nextCfg.rewrites();
    assert.equal(rewrites[0].source, '/__pt/v1/:path*');
    assert.equal(typeof BatchEnvelopeSchema.safeParse, 'function');
    assert.equal(
      sanitizeUrl('https://console.example.com/pricing?token=secret123&tab=rules').url,
      'https://console.example.com/pricing?token=%5BREDACTED%5D&tab=rules'
    );
    assert.equal(deriveDefaultModuleFromPath('/pricing/discount').module_key, 'pricing-discount');
    assert.equal(mergeActiveIntervals([{ start: 0, end: 1000 }, { start: 500, end: 2500 }]), 2500);
    assert.equal(typeof uploadSourceMaps, 'function');
    assert.equal(buildArtifactUrlPath('assets/app.js.map', '/'), '/assets/app.js');
    assert.equal(prooftraceSourceMapPlugin({ upload: false }).name, 'prooftrace-sourcemap-plugin');
  `;
  await writeFile(join(stageDir, 'runtime-smoke.mjs'), runtimeSmoke);
  await runChecked('node', ['runtime-smoke.mjs'], { cwd: stageDir });

  // 2. Strict TypeScript consumer checks (both NodeNext and Bundler moduleResolution)
  const consumerTs = `
    import {
      sanitizeUrl,
      deriveDefaultModuleFromPath,
      type BatchEnvelope,
      type ModuleUsageReport,
      type ProjectConfig,
    } from '@prooftrace/protocol';
    import {
      createTracker,
      SDK_VERSION,
      type BehaviorTracker,
      type TrackerConfig,
    } from '@prooftrace/sdk-web';
    import {
      ProofTraceProvider,
      ProofTraceErrorBoundary,
      createTypedProofTraceHooks,
      type ProofTraceProviderProps,
    } from '@prooftrace/sdk-react';
    import {
      ProofTraceNextProvider,
      normalizeNextRoutePath,
      type ProofTraceNextProviderProps,
    } from '@prooftrace/sdk-nextjs';
    import {
      createServerTracker,
      createNextRequestErrorHandler,
      type ServerTrackerConfig,
    } from '@prooftrace/sdk-nextjs/server';
    import { withProofTrace, type WithProofTraceOptions } from '@prooftrace/sdk-nextjs/config';
    import { uploadSourceMaps, type UploadSourceMapsOptions } from '@prooftrace/cli';
    import {
      prooftraceSourceMapPlugin,
      type ProofTraceVitePluginOptions,
    } from '@prooftrace/cli/vite';

    export const info = {
      sdkVersion: SDK_VERSION,
      cleaned: sanitizeUrl('https://example.com/?a=1'),
      mod: deriveDefaultModuleFromPath('/llm/product'),
      nextRoute: normalizeNextRoutePath('/blog/hello', { slug: 'hello' }),
    };

    export const typedHooks = createTypedProofTraceHooks<{
      select_plan: { plan_id: string; price: number };
    }>();

    export function initExample(config: TrackerConfig): BehaviorTracker {
      return createTracker(config);
    }

    export function initServer(config: ServerTrackerConfig) {
      return {
        tracker: createServerTracker(config),
        onRequestError: createNextRequestErrorHandler(config),
      };
    }

    export function wrapNext(opts: WithProofTraceOptions) {
      return withProofTrace({ reactStrictMode: true }, opts);
    }

    export function configureSourceMaps(
      cliOpts: UploadSourceMapsOptions,
      viteOpts: ProofTraceVitePluginOptions
    ) {
      return {
        upload: () => uploadSourceMaps(cliOpts),
        plugin: prooftraceSourceMapPlugin(viteOpts),
      };
    }

    export function acceptContracts(
      env: BatchEnvelope,
      report: ModuleUsageReport,
      project: ProjectConfig,
      reactProps: ProofTraceProviderProps,
      nextProps: ProofTraceNextProviderProps
    ) {
      return {
        env,
        report,
        project,
        reactProps,
        nextProps,
        ProofTraceProvider,
        ProofTraceErrorBoundary,
        ProofTraceNextProvider,
      };
    }
  `;
  await writeFile(join(stageDir, 'consumer.ts'), consumerTs);

  const tscBin = resolve(REPO_ROOT, 'node_modules/.bin/tsc');
  for (const mode of [
    { name: 'nodenext', module: 'NodeNext', moduleResolution: 'NodeNext' },
    { name: 'bundler', module: 'ESNext', moduleResolution: 'Bundler' },
  ]) {
    const cfgName = `tsconfig.${mode.name}.json`;
    await writeFile(
      join(stageDir, cfgName),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: mode.module,
            moduleResolution: mode.moduleResolution,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ['consumer.ts'],
        },
        null,
        2
      )}\n`
    );
    await runChecked(tscBin, ['-p', cfgName], { cwd: stageDir });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'pack-dir': { type: 'string' },
      'skip-build': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const expectedVersion = await assertLockstepPackageVersion();
  const rootLicense = await readFile(resolve(REPO_ROOT, 'LICENSE'), 'utf8');

  if (!values['skip-build']) {
    const filterArgs = PUBLIC_PACKAGES.flatMap((pkg) => ['--filter', pkg.name]);
    await runChecked('pnpm', [...filterArgs, '-r', '--workspace-concurrency=1', 'build'], {
      cwd: REPO_ROOT,
    });
  }

  const scratchDir = await mkdtemp(join(tmpdir(), 'prooftrace-npm-pack-'));
  const packOutputDir = values['pack-dir']
    ? resolve(REPO_ROOT, values['pack-dir'])
    : join(scratchDir, 'tarballs');

  try {
    if (values['pack-dir']) {
      await rm(packOutputDir, { recursive: true, force: true });
    }
    await mkdir(packOutputDir, { recursive: true });

    const tarballs = new Map();
    const digestSummary = [];

    for (const pkgMeta of PUBLIC_PACKAGES) {
      const pkgDir = resolve(REPO_ROOT, pkgMeta.dir);
      await runChecked('pnpm', ['pack', '--pack-destination', packOutputDir], { cwd: pkgDir });
      const filename = expectedTarballFilename(pkgMeta.name, expectedVersion);
      const tarballPath = join(packOutputDir, filename);
      const bytes = await readFile(tarballPath);
      const digests = computeTarballDigests(bytes);
      tarballs.set(pkgMeta.key, tarballPath);
      digestSummary.push({
        key: pkgMeta.key,
        name: pkgMeta.name,
        version: expectedVersion,
        filename,
        sizeBytes: bytes.byteLength,
        ...digests,
      });

      await verifyExtractedTarball({
        pkgMeta,
        tarballPath,
        expectedVersion,
        rootLicense,
        scratchDir,
      });
    }

    await verifyIsolatedConsumer({ tarballs, expectedVersion, scratchDir });

    if (values['pack-dir']) {
      await writeFile(join(packOutputDir, 'SHA256SUMS'), formatSha256Sums(digestSummary), 'utf8');
      await writeFile(
        join(packOutputDir, 'manifest.json'),
        `${JSON.stringify({ version: expectedVersion, packages: digestSummary }, null, 2)}\n`,
        'utf8'
      );
      await chmod(join(packOutputDir, 'SHA256SUMS'), 0o644);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          version: expectedVersion,
          packages: digestSummary.map((item) => ({
            name: item.name,
            filename: item.filename,
            sizeBytes: item.sizeBytes,
            sha256: item.sha256,
            integrity: item.integrity,
          })),
        },
        null,
        2
      )
    );
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Public npm packages in strict topological dependency order:
 * @prooftrace/protocol -> @prooftrace/sdk-web -> @prooftrace/sdk-react -> @prooftrace/sdk-nextjs -> @prooftrace/cli
 */
export const PUBLIC_PACKAGES = [
  {
    key: 'protocol',
    name: '@prooftrace/protocol',
    dir: 'packages/protocol',
    expectedDependencies: ['zod'],
  },
  {
    key: 'sdk-web',
    name: '@prooftrace/sdk-web',
    dir: 'packages/sdk-web',
    expectedDependencies: ['@prooftrace/protocol', 'fflate', 'rrweb'],
  },
  {
    key: 'sdk-react',
    name: '@prooftrace/sdk-react',
    dir: 'packages/sdk-react',
    expectedDependencies: ['@prooftrace/sdk-web'],
    clientBannerFiles: ['package/dist/index.js'],
  },
  {
    key: 'sdk-nextjs',
    name: '@prooftrace/sdk-nextjs',
    dir: 'packages/sdk-nextjs',
    expectedDependencies: ['@prooftrace/protocol', '@prooftrace/sdk-react', '@prooftrace/sdk-web'],
    extraRequiredFiles: [
      'package/dist/client.js',
      'package/dist/client.d.ts',
      'package/dist/server.js',
      'package/dist/server.d.ts',
      'package/dist/config.js',
      'package/dist/config.d.ts',
    ],
    clientBannerFiles: ['package/dist/index.js', 'package/dist/client.js'],
    serverPureFiles: ['package/dist/server.js', 'package/dist/config.js'],
  },
  {
    key: 'cli',
    name: '@prooftrace/cli',
    dir: 'packages/cli',
    expectedDependencies: [],
    extraRequiredFiles: [
      'package/dist/cli.js',
      'package/dist/vite.js',
      'package/dist/vite.d.ts',
    ],
  },
];

/** Strict SemVer 2.0 pattern without leading `v` or build metadata. */
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

export const DIST_TAG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

export function isPrereleaseVersion(version) {
  return version.includes('-');
}

export function assertValidPackageVersion(version) {
  if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
    throw new Error(
      `Invalid SemVer version "${version}": must match X.Y.Z or X.Y.Z-prerelease without leading "v"`
    );
  }
  return version;
}

export function assertValidDistTag(version, distTag) {
  assertValidPackageVersion(version);
  if (typeof distTag !== 'string' || !DIST_TAG_PATTERN.test(distTag)) {
    throw new Error(
      `Invalid npm dist-tag "${distTag}": must be lowercase alphanumeric/hyphen (e.g. latest, next, alpha)`
    );
  }
  if (isPrereleaseVersion(version) && distTag === 'latest') {
    throw new Error(
      `Prerelease version ${version} cannot be published under "latest" dist-tag; use "next" or "alpha"`
    );
  }
  return distTag;
}

export function computeTarballDigests(bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return { sha256, sha1, integrity };
}

export function expectedTarballFilename(packageName, version) {
  const normalized = packageName.replace(/^@/, '').replace(/\//g, '-');
  return `${normalized}-${version}.tgz`;
}

export async function readPublicPackageManifests(repoRoot = REPO_ROOT) {
  const results = [];
  for (const entry of PUBLIC_PACKAGES) {
    const manifestPath = resolve(repoRoot, entry.dir, 'package.json');
    const raw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(raw);
    results.push({ ...entry, manifestPath, manifest });
  }
  return results;
}

export async function assertLockstepPackageVersion(repoRoot = REPO_ROOT) {
  const manifests = await readPublicPackageManifests(repoRoot);
  const versions = new Map(manifests.map((item) => [item.name, item.manifest.version]));
  const unique = new Set(versions.values());
  if (unique.size !== 1) {
    const detail = [...versions.entries()].map(([name, ver]) => `${name}=${ver}`).join(', ');
    throw new Error(`Public npm packages must share one lockstep version: ${detail}`);
  }
  const [version] = [...unique];
  return assertValidPackageVersion(version);
}

export async function setPublicPackageVersions(version, repoRoot = REPO_ROOT) {
  assertValidPackageVersion(version);
  const manifests = await readPublicPackageManifests(repoRoot);
  for (const item of manifests) {
    const updated = { ...item.manifest, version };
    await writeFile(item.manifestPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  }
  return manifests.map((item) => ({
    name: item.name,
    manifestPath: item.manifestPath,
    version,
  }));
}

export function formatSha256Sums(entries) {
  return (
    [...entries]
      .sort((a, b) => a.filename.localeCompare(b.filename))
      .map((entry) => `${entry.sha256}  ${entry.filename}`)
      .join('\n') + '\n'
  );
}

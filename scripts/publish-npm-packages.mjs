import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_NPM_REGISTRY,
  PUBLIC_PACKAGES,
  REPO_ROOT,
  assertValidDistTag,
  assertValidPackageVersion,
  computeTarballDigests,
  formatSha256Sums,
} from './release-lib.mjs';

const execFileAsync = promisify(execFile);

const PUBLISH_TIMEOUT_MS = 120_000;
/**
 * Newly created npm packages undergo an async security scan (usually 1-4 minutes).
 * 96 attempts x 5s = 8 minutes max polling window.
 */
const VERIFY_MAX_ATTEMPTS = 96;
const VERIFY_RETRY_DELAY_MS = 5_000;
const VERIFY_LOG_EVERY_ATTEMPTS = 6;
const TAR_TIMEOUT_MS = 60_000;

export function normalizeRegistryUrl(rawUrl) {
  const url = (rawUrl || DEFAULT_NPM_REGISTRY).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) {
    throw new Error(`Invalid npm registry URL: ${url}`);
  }
  return url;
}

export function registryAuthKeyPrefix(registryUrl) {
  const parsed = new URL(registryUrl);
  const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  return `//${parsed.host}${pathname}`;
}

async function collectDirectoryHashes(rootDir, currentDir = rootDir, map = {}) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectDirectoryHashes(rootDir, fullPath, map);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
      const bytes = await readFile(fullPath);
      map[rel] = createHash('sha256').update(bytes).digest('hex');
    } else {
      throw new Error(`Tarball contains non-regular file entry: ${fullPath}`);
    }
  }
  return map;
}

export async function computeTarballContentFingerprint(tarballPath) {
  const scratchDir = await mkdtemp(join(tmpdir(), 'prooftrace-tar-fp-'));
  try {
    await execFileAsync('tar', ['-xzf', tarballPath, '-C', scratchDir], {
      timeout: TAR_TIMEOUT_MS,
    });
    return await collectDirectoryHashes(scratchDir);
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export function assertMatchingTarballFingerprints(packageName, localFp, remoteFp) {
  const localKeys = Object.keys(localFp).sort();
  const remoteKeys = Object.keys(remoteFp).sort();
  if (localKeys.length !== remoteKeys.length) {
    throw new Error(
      `${packageName} resume check failed: remote file count (${remoteKeys.length}) != local (${localKeys.length})`
    );
  }
  for (let i = 0; i < localKeys.length; i++) {
    const key = localKeys[i];
    if (key !== remoteKeys[i]) {
      throw new Error(
        `${packageName} resume check failed: mismatched entry (local=${key}, remote=${remoteKeys[i]})`
      );
    }
    if (localFp[key] !== remoteFp[key]) {
      throw new Error(
        `${packageName} resume check failed: byte mismatch on ${key}; refusing to skip`
      );
    }
  }
}

async function fetchRegistryVersionMeta(registryUrl, packageName, version, bustCache = false) {
  const encodedPkg = encodeURIComponent(packageName);
  const encodedVersion = encodeURIComponent(version);
  const query = bustCache ? `?t=${Date.now()}` : '';
  const response = await fetch(`${registryUrl}/${encodedPkg}/${encodedVersion}${query}`, {
    headers: {
      accept: 'application/json',
      ...(bustCache ? { 'cache-control': 'no-cache' } : {}),
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Failed querying ${packageName}@${version} (HTTP ${response.status}): ${body.slice(0, 300)}`
    );
  }
  return response.json();
}

async function verifyPublishedVersion(registryUrl, packageName, version, expectedIntegrity) {
  for (let attempt = 1; attempt <= VERIFY_MAX_ATTEMPTS; attempt++) {
    const meta = await fetchRegistryVersionMeta(registryUrl, packageName, version, true);
    if (meta && meta.version === version) {
      const actualIntegrity = meta.dist?.integrity;
      if (actualIntegrity !== expectedIntegrity) {
        throw new Error(
          `${packageName}@${version} SRI integrity mismatch: expected=${expectedIntegrity} actual=${actualIntegrity}`
        );
      }
      console.log(`Verified published artifact: ${packageName}@${version} (${actualIntegrity})`);
      return {
        name: packageName,
        version,
        tarballUrl: meta.dist?.tarball ?? '',
        shasum: meta.dist?.shasum ?? '',
        integrity: actualIntegrity,
      };
    }
    if (attempt % VERIFY_LOG_EVERY_ATTEMPTS === 0) {
      console.log(
        `Waiting for ${packageName}@${version} to become publicly readable on npm (${attempt}/${VERIFY_MAX_ATTEMPTS})...`
      );
    }
    if (attempt < VERIFY_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, VERIFY_RETRY_DELAY_MS));
    }
  }
  throw new Error(
    `Timed out waiting for ${packageName}@${version} to appear on ${registryUrl}`
  );
}

async function verifyAndAdoptResumedPackage({ pkg, existingMeta, packDir }) {
  const tarballUrl = existingMeta.dist?.tarball;
  const expectedIntegrity = existingMeta.dist?.integrity;
  if (!tarballUrl || !expectedIntegrity) {
    throw new Error(`Published ${pkg.name}@${pkg.version} missing dist.tarball or dist.integrity`);
  }
  const response = await fetch(tarballUrl);
  if (!response.ok) {
    throw new Error(`Failed downloading ${tarballUrl} (HTTP ${response.status})`);
  }
  const remoteBytes = new Uint8Array(await response.arrayBuffer());
  const remoteDigests = computeTarballDigests(remoteBytes);
  if (remoteDigests.integrity !== expectedIntegrity) {
    throw new Error(
      `Remote tarball SRI mismatch for ${tarballUrl}: expected=${expectedIntegrity} actual=${remoteDigests.integrity}`
    );
  }

  const scratchDir = await mkdtemp(join(tmpdir(), 'prooftrace-resume-check-'));
  try {
    const remoteTarballPath = join(scratchDir, pkg.filename);
    await writeFile(remoteTarballPath, remoteBytes);
    const localTarballPath = join(packDir, pkg.filename);
    const [localFp, remoteFp] = await Promise.all([
      computeTarballContentFingerprint(localTarballPath),
      computeTarballContentFingerprint(remoteTarballPath),
    ]);
    assertMatchingTarballFingerprints(pkg.name, localFp, remoteFp);
    await writeFile(localTarballPath, remoteBytes);
    console.log(
      `Resume verified: ${pkg.name}@${pkg.version} matches published bytes (${remoteDigests.integrity})`
    );
    return {
      name: pkg.name,
      version: pkg.version,
      filename: pkg.filename,
      sha256: remoteDigests.sha256,
      shasum: existingMeta.dist?.shasum ?? remoteDigests.sha1,
      integrity: remoteDigests.integrity,
      tarballUrl,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export function formatPublishSummaryMarkdown({ version, distTag, registryUrl, dryRun, packages }) {
  const lines = [
    `## ProofTrace npm Release Summary (\`sdk-v${version}\`)`,
    '',
    `- **Version**: \`${version}\``,
    `- **dist-tag**: \`${distTag}\``,
    `- **Registry**: \`${registryUrl}\``,
    `- **Mode**: ${dryRun ? '`dry-run` (not pushed to registry)' : 'Published & SRI-verified'}`,
    '',
    '| Package | Version | Tarball SHA-256 | npm `dist.integrity` | Tarball URL |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const pkg of packages) {
    lines.push(
      `| \`${pkg.name}\` | \`${pkg.version}\` | \`${pkg.sha256}\` | \`${pkg.integrity}\` | ${pkg.tarballUrl ? `\`${pkg.tarballUrl}\`` : '-'} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'pack-dir': { type: 'string' },
      version: { type: 'string' },
      'dist-tag': { type: 'string', default: 'latest' },
      registry: { type: 'string', default: DEFAULT_NPM_REGISTRY },
      'dry-run': { type: 'boolean', default: false },
      'resume-partial': { type: 'boolean', default: false },
      'summary-file': { type: 'string' },
    },
    strict: true,
  });

  if (!values['pack-dir'] || !values.version) {
    throw new Error(
      'Usage: node scripts/publish-npm-packages.mjs --pack-dir <dir> --version <semver> [--dist-tag <tag>] [--dry-run] [--resume-partial]'
    );
  }

  const version = assertValidPackageVersion(values.version);
  const distTag = assertValidDistTag(version, values['dist-tag']);
  const registryUrl = normalizeRegistryUrl(values.registry);
  const packDir = resolve(REPO_ROOT, values['pack-dir']);
  const resumePartial = Boolean(values['resume-partial']);
  const manifest = JSON.parse(await readFile(join(packDir, 'manifest.json'), 'utf8'));
  if (manifest.version !== version) {
    throw new Error(`Manifest version ${manifest.version} != target version ${version}`);
  }

  const byKey = new Map(manifest.packages.map((item) => [item.key, item]));
  const orderedPackages = PUBLIC_PACKAGES.map((meta) => {
    const item = byKey.get(meta.key);
    if (!item || item.name !== meta.name || item.version !== version) {
      throw new Error(`Manifest missing or mismatched package: ${meta.name}@${version}`);
    }
    return item;
  });

  const existingMap = new Map();
  for (const pkg of orderedPackages) {
    const existing = await fetchRegistryVersionMeta(registryUrl, pkg.name, version, true);
    if (existing) {
      if (!resumePartial) {
        throw new Error(
          `${pkg.name}@${version} already exists on ${registryUrl}; overwriting published versions is forbidden`
        );
      }
      existingMap.set(pkg.name, existing);
    }
  }
  if (resumePartial && existingMap.size === orderedPackages.length) {
    throw new Error(`All packages for ${version} are already published on ${registryUrl}`);
  }

  const resultByName = new Map();
  if (values['dry-run']) {
    for (const pkg of orderedPackages) {
      const existing = existingMap.get(pkg.name);
      if (existing) {
        resultByName.set(
          pkg.name,
          await verifyAndAdoptResumedPackage({ pkg, existingMeta: existing, packDir })
        );
      } else {
        resultByName.set(pkg.name, {
          name: pkg.name,
          version: pkg.version,
          filename: pkg.filename,
          sha256: pkg.sha256,
          integrity: pkg.integrity,
          tarballUrl: '',
        });
      }
    }
  } else {
    const token = process.env.NPM_TOKEN?.trim();
    if (!token) {
      throw new Error(
        'Missing NPM_TOKEN environment variable: configure a Granular Access Token with publish permission for @prooftrace/*'
      );
    }

    for (const pkg of orderedPackages) {
      const existing = existingMap.get(pkg.name);
      if (existing) {
        resultByName.set(
          pkg.name,
          await verifyAndAdoptResumedPackage({ pkg, existingMeta: existing, packDir })
        );
      }
    }

    const authDir = await mkdtemp(join(tmpdir(), 'prooftrace-npm-auth-'));
    const npmrcPath = join(authDir, '.npmrc');
    try {
      const authPrefix = registryAuthKeyPrefix(registryUrl);
      await writeFile(
        npmrcPath,
        `registry=${registryUrl}/\n${authPrefix}:_authToken=${token}\nalways-auth=true\n`,
        'utf8'
      );
      await chmod(npmrcPath, 0o600);

      const publishEnv = {
        ...process.env,
        NPM_CONFIG_USERCONFIG: npmrcPath,
      };

      const { stdout: whoamiOut } = await execFileAsync(
        'npm',
        ['whoami', '--registry', registryUrl],
        { env: publishEnv, timeout: PUBLISH_TIMEOUT_MS }
      );
      console.log(`npm authenticated as: ${whoamiOut.trim()}`);

      const pendingVerify = [];
      for (const pkg of orderedPackages) {
        if (resultByName.has(pkg.name)) continue;
        const tarballPath = join(packDir, pkg.filename);
        const { stdout: pubOut, stderr: pubErr } = await execFileAsync(
          'npm',
          [
            'publish',
            tarballPath,
            '--access',
            'public',
            '--tag',
            distTag,
            '--registry',
            registryUrl,
          ],
          { env: publishEnv, timeout: PUBLISH_TIMEOUT_MS }
        );
        console.log(`Submitted publish: ${pkg.name}@${version}`);
        if (pubOut.trim()) console.log(pubOut.trim());
        if (pubErr.trim()) console.error(pubErr.trim());
        pendingVerify.push(pkg);
      }

      const verifiedList = await Promise.all(
        pendingVerify.map(async (pkg) => {
          const verified = await verifyPublishedVersion(
            registryUrl,
            pkg.name,
            version,
            pkg.integrity
          );
          return {
            ...verified,
            filename: pkg.filename,
            sha256: pkg.sha256,
          };
        })
      );
      for (const item of verifiedList) {
        resultByName.set(item.name, item);
      }
    } finally {
      await rm(authDir, { recursive: true, force: true });
    }
  }

  const orderedResults = orderedPackages.map((pkg) => {
    const item = resultByName.get(pkg.name);
    if (!item) throw new Error(`Internal error: missing result for ${pkg.name}`);
    return item;
  });

  if (existingMap.size > 0) {
    await mkdir(packDir, { recursive: true });
    await writeFile(join(packDir, 'SHA256SUMS'), formatSha256Sums(orderedResults), 'utf8');
  }

  const summaryMarkdown = formatPublishSummaryMarkdown({
    version,
    distTag,
    registryUrl,
    dryRun: Boolean(values['dry-run']),
    packages: orderedResults,
  });

  if (values['summary-file']) {
    await writeFile(resolve(values['summary-file']), summaryMarkdown, 'utf8');
  }
  console.log(summaryMarkdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

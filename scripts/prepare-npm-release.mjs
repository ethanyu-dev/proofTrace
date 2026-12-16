import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  assertLockstepPackageVersion,
  assertValidDistTag,
  assertValidPackageVersion,
  setPublicPackageVersions,
} from './release-lib.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'dist-tag': { type: 'string' },
      check: { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values.check) {
    const currentVersion = await assertLockstepPackageVersion();
    if (values.version && values.version !== currentVersion) {
      throw new Error(
        `Current public package version ${currentVersion} does not match expected ${values.version}`
      );
    }
    if (values['dist-tag']) {
      assertValidDistTag(currentVersion, values['dist-tag']);
    }
    console.log(
      JSON.stringify({
        ok: true,
        mode: 'check',
        version: currentVersion,
        ...(values['dist-tag'] ? { distTag: values['dist-tag'] } : {}),
      })
    );
    return;
  }

  if (!values.version) {
    throw new Error(
      'Usage: node scripts/prepare-npm-release.mjs --version <semver> [--dist-tag <tag>] | --check'
    );
  }
  const version = assertValidPackageVersion(values.version);
  if (values['dist-tag']) {
    assertValidDistTag(version, values['dist-tag']);
  }
  const updated = await setPublicPackageVersions(version);
  console.log(
    JSON.stringify({
      ok: true,
      mode: 'set',
      version,
      ...(values['dist-tag'] ? { distTag: values['dist-tag'] } : {}),
      packages: updated.map((item) => item.name),
    })
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

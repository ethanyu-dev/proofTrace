#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { uploadSourceMaps } from './index.js';

function printHelp(): void {
  console.log(`ProofTrace CLI

Usage:
  prooftrace sourcemaps upload [options]

Options:
  --dir <path>             Directory containing build artifacts and .map files (default: ./dist)
  --release <version>      Release version string (or env PROOFTRACE_RELEASE)
  --project <projectId>    Project ID (or env PROOFTRACE_PROJECT_ID)
  --api <url>              Console API base URL (or env PROOFTRACE_API_URL)
  --token <pat>            Personal API Token with write scope (or env PROOFTRACE_TOKEN)
  --url-prefix <prefix>    Public URL prefix for assets (default: /)
  --delete-after-upload    Delete .map files and strip sourceMappingURL comments after upload
  --dry-run                Discover files without uploading or deleting
  --concurrency <n>        Parallel uploads (default: 4)
  -h, --help               Show this help
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    printHelp();
    process.exit(0);
  }

  const [group, subcommand, ...rest] = argv;
  if (group !== 'sourcemaps' || subcommand !== 'upload') {
    console.error(`Unknown command: ${argv.join(' ')}\n`);
    printHelp();
    process.exit(1);
  }

  const parsed = parseArgs({
    args: rest,
    options: {
      dir: { type: 'string', default: './dist' },
      release: { type: 'string' },
      project: { type: 'string' },
      api: { type: 'string' },
      token: { type: 'string' },
      'url-prefix': { type: 'string', default: '/' },
      'delete-after-upload': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '4' },
    },
    strict: true,
  });

  const dir = parsed.values.dir ?? './dist';
  const release = parsed.values.release ?? process.env.PROOFTRACE_RELEASE ?? '';
  const projectId = parsed.values.project ?? process.env.PROOFTRACE_PROJECT_ID ?? '';
  const apiUrl = parsed.values.api ?? process.env.PROOFTRACE_API_URL ?? '';
  const token = parsed.values.token ?? process.env.PROOFTRACE_TOKEN ?? '';
  const urlPrefix = parsed.values['url-prefix'] ?? '/';
  const deleteAfterUpload = Boolean(parsed.values['delete-after-upload']);
  const dryRun = Boolean(parsed.values['dry-run']);
  const concurrency = Number(parsed.values.concurrency ?? '4') || 4;

  try {
    const result = await uploadSourceMaps({
      dir,
      release,
      projectId,
      apiUrl,
      token,
      urlPrefix,
      deleteAfterUpload,
      dryRun,
      concurrency,
      onProgress: (msg) => console.log(`[prooftrace] ${msg}`),
    });

    console.log(
      `[prooftrace] Done: discovered=${result.discovered} uploaded=${result.uploaded.length} failed=${result.failed.length} deleted=${result.deletedFiles.length} totalBytes=${result.totalCompressedBytes}`
    );
    if (result.failed.length > 0) {
      for (const f of result.failed) {
        console.error(`[prooftrace] FAILED ${f.urlPath}: ${f.error}`);
      }
      process.exit(1);
    }
  } catch (err) {
    console.error(`[prooftrace] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

void main();

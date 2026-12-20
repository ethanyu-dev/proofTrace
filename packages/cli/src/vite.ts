import crypto from 'node:crypto';
import path from 'node:path';
import { buildArtifactUrlPath, uploadSourceMaps } from './index.js';

export interface ProofTraceVitePluginOptions {
  projectId?: string;
  release?: string;
  apiUrl?: string;
  token?: string;
  urlPrefix?: string;
  /** Default: true when token, projectId, release, and apiUrl are all present. */
  upload?: boolean;
  /** Default: true — remove .map files from dist after successful upload. */
  deleteAfterUpload?: boolean;
  /** Default: true — set build.sourcemap = 'hidden' unless already enabled. */
  ensureHiddenSourceMap?: boolean;
  /** Default: false — fail build if upload fails. */
  failOnUploadError?: boolean;
  fetchImpl?: typeof fetch;
}

interface RollupOutputChunkLike {
  type: 'chunk';
  fileName: string;
  code: string;
}

interface RollupOutputAssetLike {
  type: 'asset';
  fileName: string;
  source: string | Uint8Array;
}

type RollupOutputBundleLike = Record<string, RollupOutputChunkLike | RollupOutputAssetLike>;

interface ViteResolvedConfigLike {
  root?: string;
  base?: string;
  build?: {
    outDir?: string;
    sourcemap?: boolean | 'inline' | 'hidden';
  };
}

export function deterministicDebugId(seed: string): string {
  const hex = crypto.createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Vite / Rollup plugin that:
 * 1) Ensures hidden SourceMaps are emitted during production builds.
 * 2) Injects deterministic `debugId` into every `.map` file and registers it on `window._debugIds`.
 * 3) Optionally uploads SourceMaps to ProofTrace in `closeBundle` and deletes local `.map` files.
 */
export function prooftraceSourceMapPlugin(options: ProofTraceVitePluginOptions = {}) {
  let outDir = 'dist';
  let resolvedRoot = process.cwd();
  let resolvedUrlPrefix = options.urlPrefix;

  return {
    name: 'prooftrace-sourcemap-plugin',
    apply: 'build' as const,
    enforce: 'post' as const,

    config(userConfig: ViteResolvedConfigLike) {
      if (options.ensureHiddenSourceMap === false) return;
      if (!userConfig?.build?.sourcemap) {
        return {
          build: {
            sourcemap: 'hidden' as const,
          },
        };
      }
      return undefined;
    },

    configResolved(config: ViteResolvedConfigLike) {
      if (config.root) resolvedRoot = config.root;
      if (config.build?.outDir) outDir = config.build.outDir;
      if (!resolvedUrlPrefix && config.base) {
        resolvedUrlPrefix = config.base;
      }
    },

    generateBundle(_outputOptions: unknown, bundle: RollupOutputBundleLike) {
      const release = options.release ?? process.env.PROOFTRACE_RELEASE ?? '';
      for (const [fileName, entry] of Object.entries(bundle)) {
        if (entry.type !== 'chunk') continue;
        const mapKey = `${fileName}.map`;
        const mapAsset = bundle[mapKey];
        if (!mapAsset || mapAsset.type !== 'asset') continue;

        const mapText =
          typeof mapAsset.source === 'string'
            ? mapAsset.source
            : Buffer.from(mapAsset.source).toString('utf8');
        let parsedMap: Record<string, unknown>;
        try {
          parsedMap = JSON.parse(mapText) as Record<string, unknown>;
        } catch {
          continue;
        }

        const debugId =
          typeof parsedMap.debugId === 'string' && parsedMap.debugId.trim()
            ? parsedMap.debugId.trim()
            : deterministicDebugId(`${release}:${fileName}:${entry.code}`);

        parsedMap.debugId = debugId;
        mapAsset.source = JSON.stringify(parsedMap);

        const urlPath = buildArtifactUrlPath(mapKey, resolvedUrlPrefix);
        // Append at end of chunk so all line/column mappings in the generated SourceMap stay exact.
        const snippet = `\n!function(){try{var g=typeof window!="undefined"?window:globalThis;g._debugIds=g._debugIds||{};g._debugIds[${JSON.stringify(urlPath)}]=${JSON.stringify(debugId)};}catch(_){}}();\n`;
        entry.code = entry.code + snippet;
      }
    },

    async closeBundle() {
      const projectId = options.projectId ?? process.env.PROOFTRACE_PROJECT_ID ?? '';
      const release = options.release ?? process.env.PROOFTRACE_RELEASE ?? '';
      const apiUrl = options.apiUrl ?? process.env.PROOFTRACE_API_URL ?? '';
      const token = options.token ?? process.env.PROOFTRACE_TOKEN ?? '';

      const shouldUpload =
        options.upload !== undefined
          ? options.upload
          : Boolean(projectId && release && apiUrl && token);

      if (!shouldUpload) return;

      const absOutDir = path.isAbsolute(outDir) ? outDir : path.resolve(resolvedRoot, outDir);
      try {
        const res = await uploadSourceMaps({
          dir: absOutDir,
          release,
          projectId,
          apiUrl,
          token,
          urlPrefix: resolvedUrlPrefix,
          deleteAfterUpload: options.deleteAfterUpload ?? true,
          fetchImpl: options.fetchImpl,
        });
        if (res.failed.length > 0 && options.failOnUploadError) {
          throw new Error(
            `ProofTrace SourceMap upload failed for ${res.failed.length} file(s): ${res.failed[0].error}`
          );
        }
      } catch (err) {
        if (options.failOnUploadError) throw err;
        console.warn(
          `[prooftrace-vite] SourceMap upload warning: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
  };
}

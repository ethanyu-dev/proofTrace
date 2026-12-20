import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export interface DiscoveredSourceMap {
  absolutePath: string;
  relativePath: string;
  fileName: string;
  urlPath: string;
  debugId: string;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  gzipPayload: Uint8Array;
}

export interface UploadSourceMapsOptions {
  dir: string;
  release: string;
  projectId: string;
  apiUrl: string;
  token: string;
  urlPrefix?: string;
  deleteAfterUpload?: boolean;
  stripComment?: boolean;
  dryRun?: boolean;
  concurrency?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (msg: string) => void;
}

export interface UploadedSourceMapItem {
  fileName: string;
  urlPath: string;
  debugId: string;
  compressedBytes: number;
  sha256: string;
  status: 'uploaded' | 'dry_run';
}

export interface FailedSourceMapItem {
  fileName: string;
  urlPath: string;
  error: string;
}

export interface UploadSourceMapsResult {
  release: string;
  projectId: string;
  discovered: number;
  uploaded: UploadedSourceMapItem[];
  failed: FailedSourceMapItem[];
  deletedFiles: string[];
  totalCompressedBytes: number;
}

export function normalizeUrlPrefix(raw?: string): string {
  const trimmed = (raw ?? '/').trim();
  if (!trimmed || trimmed === '/') return '/';
  let p = trimmed.replace(/\\/g, '/');
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname || '/';
    } catch {
      p = '/';
    }
  }
  if (!p.startsWith('/')) p = `/${p}`;
  if (!p.endsWith('/')) p = `${p}/`;
  return p.replace(/\/{2,}/g, '/');
}

export function buildArtifactUrlPath(relativeMapPath: string, urlPrefix?: string): string {
  const prefix = normalizeUrlPrefix(urlPrefix);
  let rel = relativeMapPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel.endsWith('.map')) {
    rel = rel.slice(0, -4);
  }
  return `${prefix}${rel}`.replace(/\/{2,}/g, '/');
}

async function walkDir(dir: string, acc: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      acc.push(full);
    }
  }
  return acc;
}

export function extractDebugIdFromSourceMapText(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as { debugId?: unknown; debug_id?: unknown };
    const candidate =
      typeof parsed.debugId === 'string'
        ? parsed.debugId
        : typeof parsed.debug_id === 'string'
          ? parsed.debug_id
          : '';
    return candidate.trim().slice(0, 128);
  } catch {
    return '';
  }
}

export async function collectSourceMapFiles(
  dir: string,
  urlPrefix?: string
): Promise<DiscoveredSourceMap[]> {
  const rootDir = path.resolve(dir);
  const mapPaths = await walkDir(rootDir);
  mapPaths.sort();

  const items: DiscoveredSourceMap[] = [];
  for (const abs of mapPaths) {
    const rawBuf = await fs.readFile(abs);
    const rawText = rawBuf.toString('utf8');
    // Skip non-JSON .map files defensively
    if (!rawText.trimStart().startsWith('{')) continue;

    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    const urlPath = buildArtifactUrlPath(rel, urlPrefix);
    const debugId = extractDebugIdFromSourceMapText(rawText);
    const gzipPayload = gzipSync(rawBuf, { level: 6 });
    const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');

    items.push({
      absolutePath: abs,
      relativePath: rel,
      fileName: path.basename(abs),
      urlPath,
      debugId,
      rawBytes: rawBuf.byteLength,
      compressedBytes: gzipPayload.byteLength,
      sha256,
      gzipPayload,
    });
  }
  return items;
}

export async function stripSourceMappingUrlComment(jsFilePath: string): Promise<boolean> {
  try {
    const content = await fs.readFile(jsFilePath, 'utf8');
    const stripped = content
      .replace(/^\s*\/\/[#@]\s*sourceMappingURL=.*$/gm, '')
      .replace(/\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g, '');
    if (stripped !== content) {
      await fs.writeFile(jsFilePath, stripped, 'utf8');
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function uploadSourceMaps(
  options: UploadSourceMapsOptions
): Promise<UploadSourceMapsResult> {
  const release = options.release.trim();
  const projectId = options.projectId.trim();
  const apiUrl = options.apiUrl.trim().replace(/\/+$/, '');
  const token = options.token.trim();

  if (!release) throw new Error('release is required');
  if (!projectId) throw new Error('projectId is required');
  if (!apiUrl) throw new Error('apiUrl is required');
  if (!token && !options.dryRun) throw new Error('token is required');

  const files = await collectSourceMapFiles(options.dir, options.urlPrefix);
  const uploaded: UploadedSourceMapItem[] = [];
  const failed: FailedSourceMapItem[] = [];
  const deletedFiles: string[] = [];
  let totalCompressedBytes = 0;

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 4));
  const endpoint = `${apiUrl}/api/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(release)}/sourcemaps`;

  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      const item = files[idx];
      if (!item) break;

      if (options.dryRun) {
        uploaded.push({
          fileName: item.fileName,
          urlPath: item.urlPath,
          debugId: item.debugId,
          compressedBytes: item.compressedBytes,
          sha256: item.sha256,
          status: 'dry_run',
        });
        totalCompressedBytes += item.compressedBytes;
        options.onProgress?.(`[dry-run] ${item.urlPath} (${item.compressedBytes} B)`);
        continue;
      }

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/gzip',
            'x-prooftrace-filename': item.fileName,
            'x-prooftrace-url-path': item.urlPath,
            ...(item.debugId ? { 'x-prooftrace-debug-id': item.debugId } : {}),
            'x-prooftrace-sha256': item.sha256,
          },
          body: new Uint8Array(item.gzipPayload),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          failed.push({
            fileName: item.fileName,
            urlPath: item.urlPath,
            error: `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
          });
          continue;
        }

        uploaded.push({
          fileName: item.fileName,
          urlPath: item.urlPath,
          debugId: item.debugId,
          compressedBytes: item.compressedBytes,
          sha256: item.sha256,
          status: 'uploaded',
        });
        totalCompressedBytes += item.compressedBytes;
        options.onProgress?.(`Uploaded ${item.urlPath} (${item.compressedBytes} B)`);

        if (options.deleteAfterUpload) {
          await fs.unlink(item.absolutePath);
          deletedFiles.push(item.absolutePath);
          if (options.stripComment !== false && item.absolutePath.endsWith('.map')) {
            await stripSourceMappingUrlComment(item.absolutePath.slice(0, -4));
          }
        }
      } catch (err) {
        failed.push({
          fileName: item.fileName,
          urlPath: item.urlPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () => worker()));

  return {
    release,
    projectId,
    discovered: files.length,
    uploaded,
    failed,
    deletedFiles,
    totalCompressedBytes,
  };
}

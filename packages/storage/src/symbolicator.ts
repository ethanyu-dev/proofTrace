import crypto from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {
  LEAST_UPPER_BOUND,
  TraceMap,
  originalPositionFor,
  sourceContentFor,
} from '@jridgewell/trace-mapping';
import {
  MAX_SOURCEMAP_DECOMPRESSED_BYTES,
  truncateString,
  type ErrorStackFrame,
  type ErrorStackFrameSourceContext,
  type ReleaseSourceMapRecord,
} from '@prooftrace/protocol';
import type {
  ControlPlaneStore,
  ReplayBlobStore,
  SymbolicatedFrameCacheEntry,
} from './interfaces.js';

const MAX_CONTEXT_LINES = 5;
const MAX_LINE_CHARS = 300;
const DEFAULT_LRU_CAPACITY = 24;

export function normalizeSourceMapUrlPath(raw: string): string {
  let clean = (raw || '').trim();
  if (!clean) return '/';
  try {
    if (/^https?:\/\//i.test(clean)) {
      clean = new URL(clean).pathname || '/';
    } else {
      clean = clean.split('#')[0].split('?')[0];
    }
  } catch {
    clean = clean.split('#')[0].split('?')[0];
  }
  clean = clean.replace(/\\/g, '/');
  if (clean.endsWith('.map')) {
    clean = clean.slice(0, -4);
  }
  if (!clean.startsWith('/')) clean = `/${clean}`;
  return clean.replace(/\/{2,}/g, '/').slice(0, 512);
}

export function buildSourceMapObjectKey(
  projectId: string,
  releaseVersion: string,
  sha256: string
): string {
  const safeProj = projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeRel = releaseVersion.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return `sourcemaps/${safeProj}/${safeRel}/${sha256}.map.gz`;
}

function computeFrameHash(file: string, line: number, col: number, debugId?: string): string {
  return crypto
    .createHash('sha256')
    .update(`${file}\0${line}\0${col}\0${debugId || ''}`)
    .digest('hex')
    .slice(0, 48);
}

function extractSourceContext(
  sourceText: string | null | undefined,
  oneBasedLine: number
): ErrorStackFrameSourceContext | undefined {
  if (!sourceText || oneBasedLine < 1) return undefined;
  const lines = sourceText.split(/\r?\n/);
  const idx = oneBasedLine - 1;
  if (idx < 0 || idx >= lines.length) return undefined;
  const start = Math.max(0, idx - MAX_CONTEXT_LINES);
  const end = Math.min(lines.length - 1, idx + MAX_CONTEXT_LINES);
  return {
    pre: lines.slice(start, idx).map((l) => truncateString(l, MAX_LINE_CHARS)),
    line: truncateString(lines[idx] ?? '', MAX_LINE_CHARS),
    post: lines.slice(idx + 1, end + 1).map((l) => truncateString(l, MAX_LINE_CHARS)),
  };
}

/**
 * On-demand, read-time SourceMap symbolicator with bounded in-process TraceMap LRU cache
 * and persistent DB frame caching. Never parses VLQ SourceMaps in the hot ingest path.
 */
export class SourceMapSymbolicator {
  private readonly lru = new Map<string, TraceMap>();

  constructor(
    private readonly controlPlane: ControlPlaneStore,
    private readonly blobs: ReplayBlobStore,
    private readonly maxCachedMaps = DEFAULT_LRU_CAPACITY
  ) {}

  invalidateCacheForRelease(projectId: string, releaseVersion: string): void {
    const prefix = `sourcemaps/${projectId.replace(/[^a-zA-Z0-9._-]/g, '_')}/${releaseVersion.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96)}/`;
    for (const key of Array.from(this.lru.keys())) {
      if (key.startsWith(prefix)) {
        this.lru.delete(key);
      }
    }
  }

  private async loadTraceMap(record: ReleaseSourceMapRecord): Promise<TraceMap | null> {
    const cached = this.lru.get(record.object_key);
    if (cached) {
      // Refresh LRU recency
      this.lru.delete(record.object_key);
      this.lru.set(record.object_key, cached);
      return cached;
    }

    const compressed = await this.blobs.getChunk(record.object_key);
    if (!compressed) return null;

    let rawJsonText: string;
    try {
      // Support both gzipped and raw JSON blobs cleanly
      const isGzip = compressed.length >= 2 && compressed[0] === 0x1f && compressed[1] === 0x8b;
      const bytes = isGzip
        ? gunzipSync(compressed, { maxOutputLength: MAX_SOURCEMAP_DECOMPRESSED_BYTES })
        : compressed;
      if (bytes.byteLength > MAX_SOURCEMAP_DECOMPRESSED_BYTES) return null;
      rawJsonText = new TextDecoder().decode(bytes);
    } catch {
      return null;
    }

    try {
      const parsed = JSON.parse(rawJsonText);
      const map = new TraceMap(parsed);
      if (this.lru.size >= this.maxCachedMaps) {
        const oldestKey = this.lru.keys().next().value;
        if (oldestKey) this.lru.delete(oldestKey);
      }
      this.lru.set(record.object_key, map);
      return map;
    } catch {
      return null;
    }
  }

  async symbolicateFrames(params: {
    projectId: string;
    releaseVersion: string;
    frames: ErrorStackFrame[];
    debugIdsByFile?: Record<string, string>;
  }): Promise<ErrorStackFrame[]> {
    const { projectId, releaseVersion, frames, debugIdsByFile } = params;
    if (frames.length === 0) return frames;

    const releaseKey = (releaseVersion || '').trim() || '__unversioned__';
    const frameDescriptors = frames.map((frame) => {
      const debugId =
        frame.debug_id ||
        debugIdsByFile?.[frame.file] ||
        debugIdsByFile?.[normalizeSourceMapUrlPath(frame.file)] ||
        '';
      const canResolve = Boolean(frame.file && frame.line > 0);
      const hash = canResolve
        ? computeFrameHash(frame.file, frame.line, frame.col, debugId)
        : '';
      return { frame, debugId, canResolve, hash };
    });

    const candidateHashes = Array.from(
      new Set(frameDescriptors.filter((d) => d.canResolve).map((d) => d.hash))
    );
    if (candidateHashes.length === 0) return frames;

    const cachedEntries = await this.controlPlane
      .getSymbolicatedFramesCache(projectId, releaseKey, candidateHashes)
      .catch(() => new Map<string, SymbolicatedFrameCacheEntry>());

    const toPersist: SymbolicatedFrameCacheEntry[] = [];
    const results: ErrorStackFrame[] = [];

    for (const desc of frameDescriptors) {
      if (!desc.canResolve) {
        results.push(desc.frame);
        continue;
      }

      const hit = cachedEntries.get(desc.hash);
      if (hit) {
        results.push({
          ...desc.frame,
          symbolicated: true,
          orig_file: hit.orig_file,
          orig_fn: hit.orig_fn || desc.frame.fn,
          orig_line: hit.orig_line,
          orig_col: hit.orig_col,
          ...(desc.debugId ? { debug_id: desc.debugId } : {}),
          ...(hit.source_context ? { source_context: hit.source_context } : {}),
        });
        continue;
      }

      const mapRecord = await this.controlPlane
        .findSourceMapForFrame(projectId, releaseVersion, desc.frame.file, desc.debugId || undefined)
        .catch(() => null);
      if (!mapRecord) {
        results.push(desc.frame);
        continue;
      }

      const traceMap = await this.loadTraceMap(mapRecord);
      if (!traceMap) {
        results.push(desc.frame);
        continue;
      }

      const zeroBasedCol = Math.max(0, desc.frame.col > 0 ? desc.frame.col - 1 : 0);
      const safeLine = Math.max(1, desc.frame.line);
      let pos = originalPositionFor(traceMap, {
        line: safeLine,
        column: zeroBasedCol,
      });
      if (!pos.source || pos.line === null) {
        pos = originalPositionFor(traceMap, {
          line: safeLine,
          column: zeroBasedCol,
          bias: LEAST_UPPER_BOUND,
        });
      }

      if (!pos.source || pos.line === null) {
        results.push(desc.frame);
        continue;
      }

      const sourceContent = sourceContentFor(traceMap, pos.source);
      const sourceContext = extractSourceContext(sourceContent, pos.line);
      const origFile = truncateString(pos.source, 512);
      const origFn = truncateString(pos.name || desc.frame.fn || '<anonymous>', 256);
      const origLine = pos.line;
      const origCol = pos.column !== null ? pos.column + 1 : 0;

      const cacheEntry: SymbolicatedFrameCacheEntry = {
        project_id: projectId,
        release_version: releaseKey,
        frame_hash: desc.hash,
        orig_file: origFile,
        orig_fn: origFn,
        orig_line: origLine,
        orig_col: origCol,
        source_context: sourceContext,
        sourcemap_id: mapRecord.id,
      };
      toPersist.push(cacheEntry);
      cachedEntries.set(desc.hash, cacheEntry);

      results.push({
        ...desc.frame,
        symbolicated: true,
        orig_file: origFile,
        orig_fn: origFn,
        orig_line: origLine,
        orig_col: origCol,
        ...(mapRecord.debug_id ? { debug_id: mapRecord.debug_id } : {}),
        ...(sourceContext ? { source_context: sourceContext } : {}),
      });
    }

    if (toPersist.length > 0) {
      await this.controlPlane.upsertSymbolicatedFramesCache(toPersist).catch(() => {
        // Caching failure must never block symbolicated response
      });
    }

    return results;
  }
}

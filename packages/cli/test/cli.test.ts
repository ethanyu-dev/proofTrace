import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectSourceMapFiles, uploadSourceMaps } from '../src/index.js';
import { prooftraceSourceMapPlugin } from '../src/vite.js';

describe('@prooftrace/cli SourceMap uploader and Vite plugin', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-cli-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('discovers .map files, uploads gzipped payloads with debugId, deletes local .map, and strips sourceMappingURL', async () => {
    const assetsDir = path.join(tmpDir, 'dist', 'assets');
    await fs.mkdir(assetsDir, { recursive: true });

    const jsPath = path.join(assetsDir, 'checkout-abc12345.js');
    const mapPath = `${jsPath}.map`;
    await fs.writeFile(
      jsPath,
      'export function run(){return 1}\n//# sourceMappingURL=checkout-abc12345.js.map\n',
      'utf8'
    );
    await fs.writeFile(
      mapPath,
      JSON.stringify({
        version: 3,
        debugId: '11111111-2222-4333-a444-555555555555',
        sources: ['src/checkout.ts'],
        names: ['run'],
        mappings: 'AAAA',
      }),
      'utf8'
    );

    const discovered = await collectSourceMapFiles(path.join(tmpDir, 'dist'), '/sub-app');
    expect(discovered).toHaveLength(1);
    expect(discovered[0].urlPath).toBe('/sub-app/assets/checkout-abc12345.js');
    expect(discovered[0].debugId).toBe('11111111-2222-4333-a444-555555555555');

    const received: Array<{
      url: string;
      headers: Record<string, string>;
      decompressed: string;
    }> = [];

    const result = await uploadSourceMaps({
      dir: path.join(tmpDir, 'dist'),
      release: '2.5.0',
      projectId: 'proj_cli',
      apiUrl: 'https://console.example.com/',
      token: 'pt_pat_test_secret',
      urlPrefix: '/sub-app',
      deleteAfterUpload: true,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const rawBody = Buffer.from(init?.body as Uint8Array);
        received.push({
          url: String(url),
          headers: hdrs,
          decompressed: gunzipSync(rawBody).toString('utf8'),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }) as typeof fetch,
    });

    expect(result.discovered).toBe(1);
    expect(result.uploaded).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    expect(result.deletedFiles).toHaveLength(1);

    expect(received[0].url).toBe(
      'https://console.example.com/api/projects/proj_cli/releases/2.5.0/sourcemaps'
    );
    expect(received[0].headers.Authorization).toBe('Bearer pt_pat_test_secret');
    expect(received[0].headers['x-prooftrace-url-path']).toBe('/sub-app/assets/checkout-abc12345.js');
    expect(received[0].headers['x-prooftrace-debug-id']).toBe(
      '11111111-2222-4333-a444-555555555555'
    );
    expect(JSON.parse(received[0].decompressed).version).toBe(3);

    // .map file must be deleted and sourceMappingURL comment stripped from JS file
    await expect(fs.access(mapPath)).rejects.toThrow();
    const cleanedJs = await fs.readFile(jsPath, 'utf8');
    expect(cleanedJs).not.toContain('sourceMappingURL');
    expect(cleanedJs).toContain('export function run()');
  });

  it('Vite plugin forces hidden sourcemap and injects deterministic debugId at end of chunk without shifting line numbers', () => {
    const plugin = prooftraceSourceMapPlugin({
      release: '3.0.0',
      urlPrefix: '/',
      upload: false,
    });

    expect(plugin.config({ build: {} })).toEqual({ build: { sourcemap: 'hidden' } });
    expect(plugin.config({ build: { sourcemap: true } })).toBeUndefined();

    const bundle = {
      'assets/app.js': {
        type: 'chunk' as const,
        fileName: 'assets/app.js',
        code: 'console.log("line1");\nconsole.log("line2");',
      },
      'assets/app.js.map': {
        type: 'asset' as const,
        fileName: 'assets/app.js.map',
        source: JSON.stringify({
          version: 3,
          sources: ['src/app.ts'],
          names: [],
          mappings: 'AAAA',
        }),
      },
    };

    plugin.generateBundle({}, bundle);

    const parsedMap = JSON.parse(bundle['assets/app.js.map'].source as string) as {
      debugId?: string;
    };
    expect(parsedMap.debugId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
    );
    // Original lines MUST remain on lines 1 and 2 (snippet appended at end)
    const lines = bundle['assets/app.js'].code.split('\n');
    expect(lines[0]).toBe('console.log("line1");');
    expect(lines[1]).toBe('console.log("line2");');
    expect(bundle['assets/app.js'].code).toContain(`_debugIds["/assets/app.js"]="${parsedMap.debugId}"`);
  });
});

import readline from 'node:readline';
import { createStorageFromEnv } from '@prooftrace/storage';
import { handleMcpJsonRpc, type JsonRpcRequest } from './mcp.js';

/**
 * Zero-dependency Stdio MCP Server entrypoint for ProofTrace.
 * Allows local AI Agents (Claude Desktop, Cursor, Antigravity, etc.) to connect via stdio
 * using the exact same StorageRuntime and MCP toolset as the HTTP `/mcp` endpoint.
 */
async function main() {
  const storage = await createStorageFromEnv(process.env);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const res = await handleMcpJsonRpc(storage, req);
        if (res) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        }
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Parse error',
            },
          })}\n`
        );
      }
    })();
  });

  const shutdown = async () => {
    rl.close();
    await storage.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`[prooftrace-mcp] fatal startup error: ${String(err)}\n`);
  process.exit(1);
});

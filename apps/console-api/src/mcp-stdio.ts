import readline from 'node:readline';
import { createStorageFromEnv } from '@prooftrace/storage';
import { handleMcpJsonRpc, type JsonRpcRequest, type McpAccessContext } from './mcp.js';

/**
 * Zero-dependency Stdio MCP Server entrypoint for ProofTrace.
 * Allows local AI Agents (Claude Desktop, Cursor, Antigravity, etc.) to connect via stdio
 * using the exact same StorageRuntime and MCP toolset as the HTTP `/mcp` endpoint.
 *
 * All diagnostic logs are routed exclusively to stderr so stdout remains strictly reserved
 * for newline-delimited JSON-RPC 2.0 frames.
 */
async function main() {
  // Force all StructuredLogger output to stderr BEFORE initializing storage
  process.env.PROOFTRACE_LOG_TO_STDERR = '1';

  const storage = await createStorageFromEnv({
    ...process.env,
    PROOFTRACE_LOG_TO_STDERR: '1',
    SERVICE_NAME: process.env.SERVICE_NAME || 'prooftrace-mcp-stdio',
  });

  // Optional project allowlist for local stdio deployments
  const allowedProjectIds = (process.env.MCP_ALLOWED_PROJECT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const access: McpAccessContext | undefined =
    allowedProjectIds.length > 0
      ? {
          assertProjectRead: async (projectId: string) => {
            if (!allowedProjectIds.includes(projectId)) {
              throw new Error(`Project "${projectId}" is not in MCP_ALLOWED_PROJECT_IDS`);
            }
          },
          assertProjectWrite: async (projectId: string) => {
            if (!allowedProjectIds.includes(projectId)) {
              throw new Error(`Project "${projectId}" is not in MCP_ALLOWED_PROJECT_IDS`);
            }
          },
          actorName: 'mcp-stdio',
          listAccessibleProjects: async () => {
            const all = await storage.controlPlane.listProjects();
            return all.filter((p) => allowedProjectIds.includes(p.id));
          },
        }
      : undefined;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const MAX_BATCH = 20;
  // Serialize frame handling to preserve stdout framing order
  let chain: Promise<void> = Promise.resolve();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest | JsonRpcRequest[];
        if (Array.isArray(parsed)) {
          if (parsed.length === 0 || parsed.length > MAX_BATCH) {
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32600,
                  message:
                    parsed.length === 0
                      ? 'Invalid Request: empty batch'
                      : `Invalid Request: batch size exceeds ${MAX_BATCH}`,
                },
              })}\n`
            );
            return;
          }
          const responses = (
            await Promise.all(parsed.map((item) => handleMcpJsonRpc(storage, item, access)))
          ).filter(Boolean);
          if (responses.length > 0) {
            process.stdout.write(`${JSON.stringify(responses)}\n`);
          }
          return;
        }
        const res = await handleMcpJsonRpc(storage, parsed, access);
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
    });
  });

  const shutdown = async () => {
    rl.close();
    await chain.catch(() => {});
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

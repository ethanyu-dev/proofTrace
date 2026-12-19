import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

const SENSITIVE_KEY_RE = /(password|secret|token|authorization|cookie|api_key|apikey)/i;

export interface RequestContext {
  requestId: string;
  traceId: string;
  service?: string;
  route?: string;
  method?: string;
  projectId?: string;
  actorId?: string;
}

const requestStorage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return requestStorage.run(ctx, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return requestStorage.getStore();
}

export function updateRequestContext(patch: Partial<RequestContext>): void {
  const current = requestStorage.getStore();
  if (!current) return;
  Object.assign(current, patch);
}

export function extractOrCreateRequestIds(
  getHeader: (name: string) => string | undefined | null
): { requestId: string; traceId: string; traceparent: string } {
  const incomingReqId = (getHeader('x-request-id') || '').trim().slice(0, 64);
  const requestId = incomingReqId || `req_${crypto.randomBytes(8).toString('hex')}`;

  const incomingTp = (getHeader('traceparent') || '').trim();
  const tpParts = incomingTp.split('-');
  if (tpParts.length === 4 && /^[0-9a-f]{32}$/i.test(tpParts[1]) && /^[0-9a-f]{16}$/i.test(tpParts[2])) {
    return {
      requestId,
      traceId: tpParts[1].toLowerCase(),
      traceparent: incomingTp,
    };
  }

  const traceId = crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  return {
    requestId,
    traceId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const anyErr = err as Error & { code?: string | number; status?: number };
    return {
      name: err.name,
      message: err.message.slice(0, 1024),
      ...(anyErr.code !== undefined ? { code: anyErr.code } : {}),
      ...(anyErr.status !== undefined ? { status: anyErr.status } : {}),
      ...(err.stack ? { stack: err.stack.split('\n').slice(0, 6).join('\n') } : {}),
    };
  }
  return { message: String(err).slice(0, 1024) };
}

function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v instanceof Error) {
      out[k] = serializeError(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function parseLogLevel(raw?: string, env: Record<string, string | undefined> = process.env): LogLevel {
  const val = (raw ?? env.LOG_LEVEL ?? '').trim().toLowerCase();
  if (val === 'debug' || val === 'info' || val === 'warn' || val === 'error' || val === 'silent') {
    return val;
  }
  // Keep Vitest test runs clean unless LOG_LEVEL is explicitly configured
  if (env.VITEST === 'true' || env.NODE_ENV === 'test') {
    return 'error';
  }
  return 'info';
}

export interface StructuredLoggerOptions {
  service: string;
  level?: LogLevel;
  stderrOnly?: boolean;
  sink?: (line: string, level: LogLevel) => void;
}

export class StructuredLogger {
  private readonly service: string;
  private readonly level: LogLevel;
  private readonly sink: (line: string, level: LogLevel) => void;

  constructor(options: StructuredLoggerOptions) {
    this.service = options.service;
    this.level = options.level ?? parseLogLevel();
    const forceStderr = options.stderrOnly ?? process.env.PROOFTRACE_LOG_TO_STDERR === '1';
    this.sink =
      options.sink ??
      ((line, level) => {
        if (forceStderr || level === 'error' || level === 'warn') {
          process.stderr.write(`${line}\n`);
        } else {
          process.stdout.write(`${line}\n`);
        }
      });
  }

  child(service: string): StructuredLogger {
    return new StructuredLogger({
      service,
      level: this.level,
      sink: this.sink,
    });
  }

  isEnabled(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.level] && this.level !== 'silent';
  }

  log(level: Exclude<LogLevel, 'silent'>, msg: string, fields?: Record<string, unknown>): void {
    if (!this.isEnabled(level)) return;
    const ctx = getRequestContext();
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      service: this.service,
      msg,
      ...(ctx?.requestId ? { request_id: ctx.requestId } : {}),
      ...(ctx?.traceId ? { trace_id: ctx.traceId } : {}),
      ...(ctx?.route ? { route: ctx.route } : {}),
      ...(ctx?.projectId ? { project_id: ctx.projectId } : {}),
      ...sanitizeFields(fields),
    };
    try {
      this.sink(JSON.stringify(record), level);
    } catch {
      // Never allow logging failures to disrupt request handling
    }
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.log('debug', msg, fields);
  }

  info(msg: string, fields?: Record<string, unknown>): void {
    this.log('info', msg, fields);
  }

  warn(msg: string, fields?: Record<string, unknown>): void {
    this.log('warn', msg, fields);
  }

  error(msg: string, fields?: Record<string, unknown>): void {
    this.log('error', msg, fields);
  }
}

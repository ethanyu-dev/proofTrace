import { truncateString } from '@prooftrace/protocol';
import type { ConsolePluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

type ConsoleLevel = 'warn' | 'error' | 'info' | 'log';

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) {
    return `${arg.name || 'Error'}: ${arg.message || ''}`.trim();
  }
  if (arg === null || arg === undefined) return String(arg);
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') {
    return String(arg);
  }
  try {
    const seen = new WeakSet<object>();
    const serialized = JSON.stringify(arg, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && typeof v === 'object') {
        if (seen.has(v as object)) return '[Circular]';
        seen.add(v as object);
      }
      return v;
    });
    return serialized ?? Object.prototype.toString.call(arg);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * Captures `console.warn` / `console.error` into the tracker's in-memory breadcrumb ring buffer
 * (never emitted as standalone telemetry events) so Error Issues and Session Replays include
 * console context immediately preceding crashes without extra ingestion cost.
 */
export class ConsolePlugin implements TrackerPlugin {
  readonly name = 'console';
  private kernel!: TrackerKernel;
  private readonly levels: ConsoleLevel[];
  private readonly maxMessageLength: number;
  private originals = new Map<ConsoleLevel, (...args: unknown[]) => void>();
  private wrappers = new Map<ConsoleLevel, (...args: unknown[]) => void>();
  private capturing = false;

  constructor(config: ConsolePluginConfig = {}) {
    this.levels =
      config.levels && config.levels.length > 0 ? [...new Set(config.levels)] : ['warn', 'error'];
    this.maxMessageLength = Math.max(64, Math.min(1024, config.maxMessageLength ?? 320));
  }

  setup(kernel: TrackerKernel): void {
    if (typeof console === 'undefined') return;
    this.kernel = kernel;

    for (const level of this.levels) {
      const orig = console[level];
      if (typeof orig !== 'function') continue;

      const boundOrig = orig.bind(console);
      const wrapped = (...args: unknown[]) => {
        if (!this.capturing) {
          this.capturing = true;
          try {
            const first = args[0];
            const isInternalLog =
              typeof first === 'string' &&
              (first.startsWith('[BehaviorTracker]') || first.startsWith('[ProofTrace]'));
            if (!isInternalLog && args.length > 0) {
              const joined = args.map(formatConsoleArg).join(' ');
              this.kernel.addBreadcrumb({
                category: 'console',
                message: truncateString(`[${level}] ${joined}`, this.maxMessageLength),
                data: { level },
              });
            }
          } catch {
            // Never disrupt application console calls
          } finally {
            this.capturing = false;
          }
        }
        boundOrig(...args);
      };

      this.originals.set(level, orig);
      this.wrappers.set(level, wrapped);
      try {
        console[level] = wrapped;
      } catch {
        // Frozen console object in strict host environments
        this.originals.delete(level);
        this.wrappers.delete(level);
      }
    }
  }

  teardown(): void {
    if (typeof console === 'undefined') return;
    for (const [level, orig] of this.originals.entries()) {
      const wrapped = this.wrappers.get(level);
      try {
        if (console[level] === wrapped) {
          console[level] = orig;
        }
      } catch {
        // Ignore read-only console properties
      }
    }
    this.originals.clear();
    this.wrappers.clear();
  }
}

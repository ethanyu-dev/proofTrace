import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export type Labels = Record<string, string>;

export const DEFAULT_HTTP_BUCKETS_SEC = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

export const DEFAULT_QUERY_BUCKETS_SEC = [
  0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15,
];

export const DEFAULT_BATCH_SIZE_BUCKETS = [1, 10, 50, 100, 500, 1000, 2000, 5000];

export const DEFAULT_LAG_BUCKETS_SEC = [0.1, 0.5, 1, 2, 5, 15, 30, 60, 300];

function escapeLabelValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function serializeLabels(labels?: Labels): { key: string; formatted: string } {
  if (!labels) return { key: '', formatted: '' };
  const entries = Object.entries(labels)
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return { key: '', formatted: '' };

  const parts = entries.map(([k, v]) => `${k}="${escapeLabelValue(String(v))}"`);
  const formatted = `{${parts.join(',')}}`;
  return { key: formatted, formatted };
}

function overflowLabels(labels: Labels): Labels {
  const out: Labels = {};
  for (const [k, v] of Object.entries(labels)) {
    if (k === 'project_id' || k === 'sdk_version' || k === 'route' || k === 'tool') {
      out[k] = '_overflow';
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface SeriesEntry {
  labels: Labels;
  formattedLabels: string;
  value: number;
}

export class CounterMetric {
  private readonly series = new Map<string, SeriesEntry>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    private readonly maxSeries = 2000
  ) {}

  inc(labels?: Labels, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) return;
    const targetLabels = labels ? { ...labels } : {};
    let { key, formatted } = serializeLabels(targetLabels);
    let entry = this.series.get(key);
    if (!entry) {
      if (this.series.size >= this.maxSeries && Object.keys(targetLabels).length > 0) {
        const capped = overflowLabels(targetLabels);
        ({ key, formatted } = serializeLabels(capped));
        entry = this.series.get(key);
        if (!entry) {
          entry = { labels: capped, formattedLabels: formatted, value: 0 };
          this.series.set(key, entry);
        }
      } else {
        entry = { labels: targetLabels, formattedLabels: formatted, value: 0 };
        this.series.set(key, entry);
      }
    }
    entry.value += delta;
  }

  get(labels?: Labels): number {
    const { key } = serializeLabels(labels);
    return this.series.get(key)?.value ?? 0;
  }

  values(): SeriesEntry[] {
    return Array.from(this.series.values());
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.series.size === 0) {
      return lines;
    }
    for (const s of this.series.values()) {
      const valStr = Number.isInteger(s.value) ? String(s.value) : s.value.toFixed(4);
      lines.push(`${this.name}${s.formattedLabels} ${valStr}`);
    }
    return lines;
  }
}

export class GaugeMetric {
  private readonly series = new Map<string, SeriesEntry>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    private readonly maxSeries = 2000
  ) {}

  set(value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) return;
    const entry = this.getOrCreate(labels);
    entry.value = value;
  }

  inc(labels?: Labels, delta = 1): void {
    if (!Number.isFinite(delta)) return;
    const entry = this.getOrCreate(labels);
    entry.value += delta;
  }

  dec(labels?: Labels, delta = 1): void {
    if (!Number.isFinite(delta)) return;
    const entry = this.getOrCreate(labels);
    entry.value -= delta;
  }

  get(labels?: Labels): number {
    const { key } = serializeLabels(labels);
    return this.series.get(key)?.value ?? 0;
  }

  values(): SeriesEntry[] {
    return Array.from(this.series.values());
  }

  private getOrCreate(labels?: Labels): SeriesEntry {
    const targetLabels = labels ? { ...labels } : {};
    let { key, formatted } = serializeLabels(targetLabels);
    let entry = this.series.get(key);
    if (!entry) {
      if (this.series.size >= this.maxSeries && Object.keys(targetLabels).length > 0) {
        const capped = overflowLabels(targetLabels);
        ({ key, formatted } = serializeLabels(capped));
        entry = this.series.get(key);
        if (!entry) {
          entry = { labels: capped, formattedLabels: formatted, value: 0 };
          this.series.set(key, entry);
        }
      } else {
        entry = { labels: targetLabels, formattedLabels: formatted, value: 0 };
        this.series.set(key, entry);
      }
    }
    return entry;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const s of this.series.values()) {
      const valStr = Number.isInteger(s.value) ? String(s.value) : s.value.toFixed(6);
      lines.push(`${this.name}${s.formattedLabels} ${valStr}`);
    }
    return lines;
  }
}

export interface HistogramSeries {
  labels: Labels;
  bucketCounts: number[];
  sum: number;
  count: number;
}

export class HistogramMetric {
  public readonly buckets: number[];
  private readonly series = new Map<string, HistogramSeries>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    buckets: number[] = DEFAULT_HTTP_BUCKETS_SEC,
    private readonly maxSeries = 1000
  ) {
    this.buckets = Array.from(new Set(buckets))
      .filter((b) => Number.isFinite(b) && b > 0)
      .sort((a, b) => a - b);
  }

  observe(value: number, labels?: Labels): void {
    if (!Number.isFinite(value) || value < 0) return;
    const targetLabels = labels ? { ...labels } : {};
    let { key } = serializeLabels(targetLabels);
    let s = this.series.get(key);
    if (!s) {
      if (this.series.size >= this.maxSeries && Object.keys(targetLabels).length > 0) {
        const capped = overflowLabels(targetLabels);
        ({ key } = serializeLabels(capped));
        s = this.series.get(key);
        if (!s) {
          s = {
            labels: capped,
            bucketCounts: new Array(this.buckets.length).fill(0),
            sum: 0,
            count: 0,
          };
          this.series.set(key, s);
        }
      } else {
        s = {
          labels: targetLabels,
          bucketCounts: new Array(this.buckets.length).fill(0),
          sum: 0,
          count: 0,
        };
        this.series.set(key, s);
      }
    }

    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) {
        s.bucketCounts[i]++;
      }
    }
    s.sum += value;
    s.count += 1;
  }

  /**
   * Estimates quantile (0..1) from cumulative histogram buckets using linear interpolation
   * (matching Prometheus histogram_quantile semantics).
   */
  estimateQuantile(quantile: number, labels?: Labels): number | null {
    const { key } = serializeLabels(labels);
    const s = this.series.get(key);
    if (!s || s.count === 0) return null;
    const rank = quantile * s.count;
    let prevBound = 0;
    let prevCount = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      const count = s.bucketCounts[i];
      const upper = this.buckets[i];
      if (count >= rank) {
        const bucketSpan = count - prevCount;
        if (bucketSpan <= 0) return upper;
        return prevBound + ((rank - prevCount) / bucketSpan) * (upper - prevBound);
      }
      prevBound = upper;
      prevCount = count;
    }
    return this.buckets[this.buckets.length - 1] ?? null;
  }

  values(): HistogramSeries[] {
    return Array.from(this.series.values());
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      const basePairs = Object.entries(s.labels)
        .filter(([, v]) => v !== undefined && v !== null)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}="${escapeLabelValue(String(v))}"`);

      const formatWithLe = (le: string) =>
        `{${[...basePairs, `le="${le}"`].join(',')}}`;
      const baseFormatted = basePairs.length > 0 ? `{${basePairs.join(',')}}` : '';

      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(`${this.name}_bucket${formatWithLe(String(this.buckets[i]))} ${s.bucketCounts[i]}`);
      }
      lines.push(`${this.name}_bucket${formatWithLe('+Inf')} ${s.count}`);
      lines.push(`${this.name}_sum${baseFormatted} ${s.sum.toFixed(6)}`);
      lines.push(`${this.name}_count${baseFormatted} ${s.count}`);
    }
    return lines;
  }
}

export interface NodeRuntimeSnapshot {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  uptimeSeconds: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, CounterMetric>();
  private readonly gauges = new Map<string, GaugeMetric>();
  private readonly histograms = new Map<string, HistogramMetric>();
  private readonly scrapeCallbacks = new Set<() => void>();
  private readonly customRenderers = new Set<() => string>();
  private elMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private elMonitorLastResetMs = 0;
  private runtimeMetricsBound = false;

  counter(name: string, help: string, maxSeries = 2000): CounterMetric {
    let m = this.counters.get(name);
    if (!m) {
      m = new CounterMetric(name, help, maxSeries);
      this.counters.set(name, m);
    }
    return m;
  }

  gauge(name: string, help: string, maxSeries = 2000): GaugeMetric {
    let m = this.gauges.get(name);
    if (!m) {
      m = new GaugeMetric(name, help, maxSeries);
      this.gauges.set(name, m);
    }
    return m;
  }

  histogram(
    name: string,
    help: string,
    buckets: number[] = DEFAULT_HTTP_BUCKETS_SEC,
    maxSeries = 1000
  ): HistogramMetric {
    let m = this.histograms.get(name);
    if (!m) {
      m = new HistogramMetric(name, help, buckets, maxSeries);
      this.histograms.set(name, m);
    }
    return m;
  }

  onBeforeScrape(fn: () => void): () => void {
    this.scrapeCallbacks.add(fn);
    return () => this.scrapeCallbacks.delete(fn);
  }

  addCustomRenderer(fn: () => string): () => void {
    this.customRenderers.add(fn);
    return () => this.customRenderers.delete(fn);
  }

  enableNodeRuntimeMetrics(): void {
    if (this.runtimeMetricsBound) return;
    this.runtimeMetricsBound = true;

    try {
      this.elMonitor = monitorEventLoopDelay({ resolution: 20 });
      this.elMonitor.enable();
      this.elMonitorLastResetMs = Date.now();
    } catch {
      this.elMonitor = null;
    }

    const rssGauge = this.gauge(
      'prooftrace_process_resident_memory_bytes',
      'Resident set size (RSS) memory in bytes'
    );
    const heapUsedGauge = this.gauge(
      'prooftrace_nodejs_heap_used_bytes',
      'Node.js V8 heap used in bytes'
    );
    const heapTotalGauge = this.gauge(
      'prooftrace_nodejs_heap_total_bytes',
      'Node.js V8 heap total in bytes'
    );
    const uptimeGauge = this.gauge(
      'prooftrace_process_uptime_seconds',
      'Node.js process uptime in seconds'
    );
    const elP99Gauge = this.gauge(
      'prooftrace_nodejs_eventloop_lag_p99_seconds',
      'Node.js event loop delay p99 in seconds'
    );
    const elMaxGauge = this.gauge(
      'prooftrace_nodejs_eventloop_lag_max_seconds',
      'Node.js event loop delay max in seconds'
    );

    this.onBeforeScrape(() => {
      const snap = this.getNodeRuntimeSnapshot();
      rssGauge.set(snap.rssBytes);
      heapUsedGauge.set(snap.heapUsedBytes);
      heapTotalGauge.set(snap.heapTotalBytes);
      uptimeGauge.set(snap.uptimeSeconds);
      elP99Gauge.set(snap.eventLoopLagP99Ms / 1000);
      elMaxGauge.set(snap.eventLoopLagMaxMs / 1000);
      // Periodically reset event-loop histogram so cold-start spikes do not permanently pin P99/max
      const now = Date.now();
      if (this.elMonitor && now - this.elMonitorLastResetMs >= 60_000) {
        this.elMonitor.reset();
        this.elMonitorLastResetMs = now;
      }
    });
  }

  getNodeRuntimeSnapshot(): NodeRuntimeSnapshot {
    const mem = typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? process.memoryUsage()
      : { rss: 0, heapUsed: 0, heapTotal: 0, external: 0 };
    const uptime = typeof process !== 'undefined' && typeof process.uptime === 'function'
      ? process.uptime()
      : 0;

    let p99Ms = 0;
    let maxMs = 0;
    if (this.elMonitor) {
      const p99Ns = Number(this.elMonitor.percentile(99));
      const maxNs = Number(this.elMonitor.max);
      if (Number.isFinite(p99Ns) && p99Ns > 0) p99Ms = p99Ns / 1e6;
      if (Number.isFinite(maxNs) && maxNs > 0) maxMs = maxNs / 1e6;
    }

    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      uptimeSeconds: uptime,
      eventLoopLagP99Ms: Number(p99Ms.toFixed(2)),
      eventLoopLagMaxMs: Number(maxMs.toFixed(2)),
    };
  }

  resetEventLoopMonitor(): void {
    this.elMonitor?.reset();
    this.elMonitorLastResetMs = Date.now();
  }

  renderPrometheus(): string {
    for (const cb of this.scrapeCallbacks) {
      try {
        cb();
      } catch {
        // Never break metrics scraping due to a single collector callback
      }
    }

    const blocks: string[] = [];
    for (const renderer of this.customRenderers) {
      try {
        const text = renderer().trim();
        if (text) blocks.push(text);
      } catch {
        // Ignore broken custom renderer
      }
    }
    for (const c of this.counters.values()) {
      const rendered = c.render();
      if (rendered.length > 2) blocks.push(rendered.join('\n'));
    }
    for (const g of this.gauges.values()) {
      const rendered = g.render();
      if (rendered.length > 2) blocks.push(rendered.join('\n'));
    }
    for (const h of this.histograms.values()) {
      const rendered = h.render();
      if (rendered.length > 2) blocks.push(rendered.join('\n'));
    }

    return blocks.length > 0 ? `${blocks.join('\n')}\n` : '';
  }

  close(): void {
    if (this.elMonitor) {
      try {
        this.elMonitor.disable();
      } catch {
        // ignore
      }
      this.elMonitor = null;
    }
  }
}

function sha256Buffer(val: string): Buffer {
  return crypto.createHash('sha256').update(val).digest();
}

/**
 * Checks whether an incoming `/metrics` request is authorized when `METRICS_BEARER_TOKEN` is set.
 * When `METRICS_BEARER_TOKEN` is unset, `/metrics` remains open for internal cluster scraping.
 */
export function isMetricsAuthorized(
  getHeader: (name: string) => string | undefined | null,
  env: Record<string, string | undefined> = process.env
): boolean {
  const expected = env.METRICS_BEARER_TOKEN?.trim();
  if (!expected) return true;

  const auth = getHeader('authorization') || '';
  const bearerMatch = auth.match(/^Bearer\s+(.+)$/i);
  const supplied = (bearerMatch?.[1] || getHeader('x-metrics-token') || '').trim();
  if (!supplied) return false;

  return crypto.timingSafeEqual(sha256Buffer(supplied), sha256Buffer(expected));
}

/**
 * Strips raw backend error strings from unauthenticated `/readyz` probes in production
 * so internal DB hostnames or driver messages are never exposed publicly.
 */
export function sanitizeDependenciesForProbe<T extends { ok: boolean; latency_ms: number; error?: string }>(
  dependencies: Record<string, T>,
  includeDetails: boolean
): Record<string, { ok: boolean; latency_ms: number; error?: string }> {
  if (includeDetails) return dependencies;
  const sanitized: Record<string, { ok: boolean; latency_ms: number; error?: string }> = {};
  for (const [k, v] of Object.entries(dependencies)) {
    sanitized[k] = v.ok
      ? { ok: true, latency_ms: v.latency_ms }
      : { ok: false, latency_ms: v.latency_ms, error: 'unavailable' };
  }
  return sanitized;
}

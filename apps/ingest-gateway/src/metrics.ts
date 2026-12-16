import {
  DEFAULT_HTTP_BUCKETS_SEC,
  MetricsRegistry,
  type CounterMetric,
  type GaugeMetric,
  type HistogramMetric,
  type ProjectMetricsSignal,
} from '@prooftrace/storage';

export class IngestMetrics {
  public readonly registry: MetricsRegistry;

  // Legacy aggregate counters (kept for 100% dashboard & test backward compatibility)
  private readonly cEventsReceived: CounterMetric;
  private readonly cEventsAccepted: CounterMetric;
  private readonly cEventsDropped: CounterMetric;
  private readonly cReplayChunksAccepted: CounterMetric;
  private readonly cReplayBytesTotal: CounterMetric;
  private readonly cRateLimitedRequests: CounterMetric;
  private readonly cAuthRejectedRequests: CounterMetric;
  private readonly cOverflowEventsCapped: CounterMetric;
  private readonly cRequestLatencySumMs: CounterMetric;
  private readonly cRequestCount: CounterMetric;

  // Multi-project & bottleneck observability metrics
  public readonly projectEvents: CounterMetric;
  public readonly projectReplayChunks: CounterMetric;
  public readonly projectReplayBytes: CounterMetric;
  public readonly projectRateLimited: CounterMetric;
  public readonly projectSdkBatches: CounterMetric;
  public readonly projectSchemaNames: GaugeMetric;
  public readonly requestDurationSec: HistogramMetric;
  public readonly stageDurationSec: HistogramMetric;
  public readonly requestsInFlight: GaugeMetric;
  public readonly asyncErrors: CounterMetric;

  private readonly rateLimitedByProject = new Map<string, number>();
  private readonly overflowByProject = new Map<string, number>();
  private readonly schemaNamesByProject = new Map<string, number>();

  constructor(registry?: MetricsRegistry) {
    this.registry = registry ?? new MetricsRegistry();

    this.cEventsReceived = this.registry.counter(
      'prooftrace_ingest_events_received_total',
      'Total raw telemetry events received'
    );
    this.cEventsAccepted = this.registry.counter(
      'prooftrace_ingest_events_accepted_total',
      'Total validated events enqueued'
    );
    this.cEventsDropped = this.registry.counter(
      'prooftrace_ingest_events_dropped_total',
      'Total invalid or dropped events'
    );
    this.cReplayChunksAccepted = this.registry.counter(
      'prooftrace_ingest_replay_chunks_total',
      'Total rrweb replay chunks stored'
    );
    this.cReplayBytesTotal = this.registry.counter(
      'prooftrace_ingest_replay_bytes_total',
      'Total compressed replay bytes ingested'
    );
    this.cRateLimitedRequests = this.registry.counter(
      'prooftrace_ingest_rate_limited_total',
      'Total 429 rate-limited requests'
    );
    this.cAuthRejectedRequests = this.registry.counter(
      'prooftrace_ingest_auth_rejected_total',
      'Total 401/403 authentication or origin rejected requests'
    );
    this.cOverflowEventsCapped = this.registry.counter(
      'prooftrace_ingest_overflow_events_total',
      'Events remapped by cardinality guard'
    );
    this.cRequestLatencySumMs = this.registry.counter(
      'prooftrace_ingest_request_latency_ms_sum',
      'Cumulative gateway request latency in ms'
    );
    this.cRequestCount = this.registry.counter(
      'prooftrace_ingest_requests_total',
      'Total ingest HTTP requests handled'
    );

    // Ensure scalar counters always render even at zero
    this.cEventsReceived.inc(undefined, 0);
    this.cEventsAccepted.inc(undefined, 0);
    this.cEventsDropped.inc(undefined, 0);
    this.cReplayChunksAccepted.inc(undefined, 0);
    this.cReplayBytesTotal.inc(undefined, 0);
    this.cRateLimitedRequests.inc(undefined, 0);
    this.cAuthRejectedRequests.inc(undefined, 0);
    this.cOverflowEventsCapped.inc(undefined, 0);
    this.cRequestLatencySumMs.inc(undefined, 0);
    this.cRequestCount.inc(undefined, 0);

    // Multi-project labeled series
    this.projectEvents = this.registry.counter(
      'prooftrace_ingest_project_events_total',
      'Ingested telemetry events labeled by project_id, outcome, and reason'
    );
    this.projectReplayChunks = this.registry.counter(
      'prooftrace_ingest_project_replay_chunks_total',
      'Ingested replay chunks labeled by project_id and outcome'
    );
    this.projectReplayBytes = this.registry.counter(
      'prooftrace_ingest_project_replay_bytes_total',
      'Ingested compressed replay bytes labeled by project_id'
    );
    this.projectRateLimited = this.registry.counter(
      'prooftrace_ingest_project_rate_limited_total',
      'Rate-limited ingest requests labeled by project_id and limiter dimension'
    );
    this.projectSdkBatches = this.registry.counter(
      'prooftrace_ingest_project_sdk_batches_total',
      'Ingested event batches labeled by project_id and sdk_version'
    );
    this.projectSchemaNames = this.registry.gauge(
      'prooftrace_ingest_project_schema_names_count',
      'Number of distinct registered custom event names per project'
    );
    this.requestDurationSec = this.registry.histogram(
      'prooftrace_ingest_request_duration_seconds',
      'Ingest gateway request latency histogram by route and status class',
      DEFAULT_HTTP_BUCKETS_SEC
    );
    this.stageDurationSec = this.registry.histogram(
      'prooftrace_ingest_stage_duration_seconds',
      'Ingest gateway internal stage duration histogram (gunzip, validate, auth, enqueue, s3_put, ch_replay_meta)',
      DEFAULT_HTTP_BUCKETS_SEC
    );
    this.requestsInFlight = this.registry.gauge(
      'prooftrace_ingest_requests_in_flight',
      'Currently in-flight ingest HTTP requests by route'
    );
    this.asyncErrors = this.registry.counter(
      'prooftrace_ingest_async_errors_total',
      'Background waitUntil or unhandled ingest persistence errors by route'
    );
  }

  get eventsReceived(): number {
    return this.cEventsReceived.get();
  }
  get eventsAccepted(): number {
    return this.cEventsAccepted.get();
  }
  get eventsDropped(): number {
    return this.cEventsDropped.get();
  }
  get replayChunksAccepted(): number {
    return this.cReplayChunksAccepted.get();
  }
  get replayBytesTotal(): number {
    return this.cReplayBytesTotal.get();
  }
  get rateLimitedRequests(): number {
    return this.cRateLimitedRequests.get();
  }
  get authRejectedRequests(): number {
    return this.cAuthRejectedRequests.get();
  }
  get overflowEventsCapped(): number {
    return this.cOverflowEventsCapped.get();
  }
  get requestLatencySumMs(): number {
    return this.cRequestLatencySumMs.get();
  }
  get requestCount(): number {
    return this.cRequestCount.get();
  }

  recordRequestStart(route: string): void {
    this.cRequestCount.inc();
    this.requestsInFlight.inc({ route });
  }

  recordRequestEnd(route: string, status: number, durationMs: number): void {
    this.requestsInFlight.dec({ route });
    this.cRequestLatencySumMs.inc(undefined, durationMs);
    const statusClass = `${Math.floor(status / 100)}xx`;
    this.requestDurationSec.observe(durationMs / 1000, {
      route,
      status: String(status),
      status_class: statusClass,
    });
  }

  observeStage(stage: string, durationMs: number): void {
    this.stageDurationSec.observe(durationMs / 1000, { stage });
  }

  recordEventsReceived(count: number): void {
    this.cEventsReceived.inc(undefined, count);
  }

  recordEventsAccepted(projectId: string, count: number, sdkVersion?: string): void {
    this.cEventsAccepted.inc(undefined, count);
    this.projectEvents.inc({ project_id: projectId, outcome: 'accepted', reason: 'ok' }, count);
    this.projectSdkBatches.inc({
      project_id: projectId,
      sdk_version: (sdkVersion || 'unknown').slice(0, 32),
    });
  }

  recordEventsDropped(projectId: string, count: number, reason: string): void {
    this.cEventsDropped.inc(undefined, count);
    this.projectEvents.inc({ project_id: projectId, outcome: 'dropped', reason }, count);
  }

  recordAuthRejected(projectId: string, reason: 'invalid_api_key' | 'origin_not_allowed', droppedEvents = 0): void {
    this.cAuthRejectedRequests.inc();
    if (droppedEvents > 0) {
      this.recordEventsDropped(projectId, droppedEvents, reason);
    }
  }

  recordRateLimited(
    projectId: string,
    dimension: 'project' | 'session' | 'ip' | 'replay',
    droppedEvents = 0
  ): void {
    this.cRateLimitedRequests.inc();
    this.projectRateLimited.inc({ project_id: projectId, dimension });
    this.rateLimitedByProject.set(
      projectId,
      (this.rateLimitedByProject.get(projectId) ?? 0) + 1
    );
    if (droppedEvents > 0) {
      this.recordEventsDropped(projectId, droppedEvents, `rate_limit_${dimension}`);
    }
  }

  recordOverflowEvent(projectId: string): void {
    this.cOverflowEventsCapped.inc();
    this.projectEvents.inc({
      project_id: projectId,
      outcome: 'overflow',
      reason: 'cardinality_limit',
    });
    this.overflowByProject.set(projectId, (this.overflowByProject.get(projectId) ?? 0) + 1);
  }

  recordSchemaCount(projectId: string, count: number): void {
    this.schemaNamesByProject.set(projectId, count);
    this.projectSchemaNames.set(count, { project_id: projectId });
  }

  recordReplayAccepted(projectId: string, byteSize: number): void {
    this.cReplayChunksAccepted.inc();
    this.cReplayBytesTotal.inc(undefined, byteSize);
    this.projectReplayChunks.inc({ project_id: projectId, outcome: 'accepted' });
    this.projectReplayBytes.inc({ project_id: projectId }, byteSize);
  }

  recordReplayRejected(projectId: string, reason: string): void {
    this.projectReplayChunks.inc({ project_id: projectId, outcome: `rejected_${reason}` });
  }

  recordAsyncError(route: string): void {
    this.asyncErrors.inc({ route });
  }

  getProjectAlertSignals(maxDistinctNames: number): ProjectMetricsSignal[] {
    const projectIds = new Set<string>([
      ...this.rateLimitedByProject.keys(),
      ...this.overflowByProject.keys(),
      ...this.schemaNamesByProject.keys(),
    ]);
    return Array.from(projectIds)
      .filter((pid) => pid && pid !== 'unknown')
      .map((pid) => ({
        project_id: pid,
        rate_limited_total: this.rateLimitedByProject.get(pid) ?? 0,
        overflow_total: this.overflowByProject.get(pid) ?? 0,
        schema_names_count: this.schemaNamesByProject.get(pid),
        schema_names_limit: maxDistinctNames,
      }));
  }

  renderPrometheus(): string {
    return this.registry.renderPrometheus();
  }
}

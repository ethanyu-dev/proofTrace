export class IngestMetrics {
  eventsReceived = 0;
  eventsAccepted = 0;
  eventsDropped = 0;
  replayChunksAccepted = 0;
  replayBytesTotal = 0;
  rateLimitedRequests = 0;
  authRejectedRequests = 0;
  overflowEventsCapped = 0;
  requestLatencySumMs = 0;
  requestCount = 0;

  renderPrometheus(): string {
    return [
      '# HELP prooftrace_ingest_events_received_total Total raw telemetry events received',
      '# TYPE prooftrace_ingest_events_received_total counter',
      `prooftrace_ingest_events_received_total ${this.eventsReceived}`,
      '# HELP prooftrace_ingest_events_accepted_total Total validated events enqueued',
      '# TYPE prooftrace_ingest_events_accepted_total counter',
      `prooftrace_ingest_events_accepted_total ${this.eventsAccepted}`,
      '# HELP prooftrace_ingest_events_dropped_total Total invalid or dropped events',
      '# TYPE prooftrace_ingest_events_dropped_total counter',
      `prooftrace_ingest_events_dropped_total ${this.eventsDropped}`,
      '# HELP prooftrace_ingest_replay_chunks_total Total rrweb replay chunks stored',
      '# TYPE prooftrace_ingest_replay_chunks_total counter',
      `prooftrace_ingest_replay_chunks_total ${this.replayChunksAccepted}`,
      '# HELP prooftrace_ingest_replay_bytes_total Total compressed replay bytes ingested',
      '# TYPE prooftrace_ingest_replay_bytes_total counter',
      `prooftrace_ingest_replay_bytes_total ${this.replayBytesTotal}`,
      '# HELP prooftrace_ingest_rate_limited_total Total 429 rate-limited requests',
      '# TYPE prooftrace_ingest_rate_limited_total counter',
      `prooftrace_ingest_rate_limited_total ${this.rateLimitedRequests}`,
      '# HELP prooftrace_ingest_overflow_events_total Events remapped by cardinality guard',
      '# TYPE prooftrace_ingest_overflow_events_total counter',
      `prooftrace_ingest_overflow_events_total ${this.overflowEventsCapped}`,
      '# HELP prooftrace_ingest_request_latency_ms_sum Cumulative gateway request latency in ms',
      '# TYPE prooftrace_ingest_request_latency_ms_sum counter',
      `prooftrace_ingest_request_latency_ms_sum ${this.requestLatencySumMs.toFixed(2)}`,
      '# HELP prooftrace_ingest_requests_total Total ingest HTTP requests handled',
      '# TYPE prooftrace_ingest_requests_total counter',
      `prooftrace_ingest_requests_total ${this.requestCount}`,
      '',
    ].join('\n');
  }
}

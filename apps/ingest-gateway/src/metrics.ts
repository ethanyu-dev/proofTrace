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
      '# HELP behavior_ingest_events_received_total Total raw telemetry events received',
      '# TYPE behavior_ingest_events_received_total counter',
      `behavior_ingest_events_received_total ${this.eventsReceived}`,
      '# HELP behavior_ingest_events_accepted_total Total validated events enqueued',
      '# TYPE behavior_ingest_events_accepted_total counter',
      `behavior_ingest_events_accepted_total ${this.eventsAccepted}`,
      '# HELP behavior_ingest_events_dropped_total Total invalid or dropped events',
      '# TYPE behavior_ingest_events_dropped_total counter',
      `behavior_ingest_events_dropped_total ${this.eventsDropped}`,
      '# HELP behavior_ingest_replay_chunks_total Total rrweb replay chunks stored',
      '# TYPE behavior_ingest_replay_chunks_total counter',
      `behavior_ingest_replay_chunks_total ${this.replayChunksAccepted}`,
      '# HELP behavior_ingest_replay_bytes_total Total compressed replay bytes ingested',
      '# TYPE behavior_ingest_replay_bytes_total counter',
      `behavior_ingest_replay_bytes_total ${this.replayBytesTotal}`,
      '# HELP behavior_ingest_rate_limited_total Total 429 rate-limited requests',
      '# TYPE behavior_ingest_rate_limited_total counter',
      `behavior_ingest_rate_limited_total ${this.rateLimitedRequests}`,
      '# HELP behavior_ingest_overflow_events_total Events remapped by cardinality guard',
      '# TYPE behavior_ingest_overflow_events_total counter',
      `behavior_ingest_overflow_events_total ${this.overflowEventsCapped}`,
      '# HELP behavior_ingest_request_latency_ms_sum Cumulative gateway request latency in ms',
      '# TYPE behavior_ingest_request_latency_ms_sum counter',
      `behavior_ingest_request_latency_ms_sum ${this.requestLatencySumMs.toFixed(2)}`,
      '# HELP behavior_ingest_requests_total Total ingest HTTP requests handled',
      '# TYPE behavior_ingest_requests_total counter',
      `behavior_ingest_requests_total ${this.requestCount}`,
      '',
    ].join('\n');
  }
}

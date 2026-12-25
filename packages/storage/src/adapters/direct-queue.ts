import type {
  AnalyticsStore,
  ControlPlaneStore,
  IngestQueueAdapter,
  IngestQueueBatch,
} from '../interfaces.js';
import { extractErrorIssueUpsertsFromEvents } from '../stability-compute.js';
import { extractSecurityIncidentUpsertsFromEvents } from '../security-compute.js';

/**
 * Direct / Serverless Queue Adapter.
 * On Vercel Serverless + ClickHouse, writes directly via ClickHouse HTTP with `async_insert=1`,
 * letting ClickHouse buffer micro-batches server-side without requiring an external message broker.
 */
export class DirectAsyncQueueAdapter implements IngestQueueAdapter {
  readonly mode = 'direct' as const;

  constructor(
    private readonly analytics: AnalyticsStore,
    private readonly controlPlane: ControlPlaneStore,
    private readonly useClickHouseAsyncInsert = true
  ) {}

  async enqueue(batch: IngestQueueBatch): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    if (batch.events.length > 0) {
      tasks.push(
        this.analytics.insertEvents(batch.events, {
          asyncInsert: this.useClickHouseAsyncInsert,
        })
      );
      const issueUpserts = extractErrorIssueUpsertsFromEvents(batch.events);
      if (issueUpserts.length > 0) {
        tasks.push(
          this.controlPlane.upsertErrorIssues(issueUpserts).catch(() => {
            // Control-plane issue metadata must never fail primary event ingestion
          })
        );
      }
      const secUpserts = extractSecurityIncidentUpsertsFromEvents(batch.events);
      if (secUpserts.length > 0) {
        tasks.push(
          this.controlPlane.upsertSecurityIncidents(secUpserts).catch(() => {
            // Control-plane security incident metadata must never fail primary event ingestion
          })
        );
      }
    }
    if (batch.identities.length > 0) {
      tasks.push(this.analytics.upsertIdentityMappings(batch.identities));
    }
    if (batch.schemas.length > 0) {
      tasks.push(this.controlPlane.upsertEventSchemas(batch.schemas));
    }
    await Promise.all(tasks);
  }

  async ping(): Promise<{ ok: boolean; latency_ms: number; error?: string }> {
    return { ok: true, latency_ms: 0 };
  }

  async getQueueHealth(): Promise<{ mode: 'direct' }> {
    return { mode: 'direct' };
  }

  async close(): Promise<void> {
    // Nothing to close
  }
}

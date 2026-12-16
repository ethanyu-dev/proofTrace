import type {
  CohortCompareRequest,
  CohortCompareResult,
  EventSchemaEntry,
  FunnelRequest,
  FunnelResult,
  IdentityMapping,
  ModuleUsageReport,
  NormalizedEvent,
  OverviewMetrics,
  ProjectConfig,
  ProjectSemanticCatalog,
  ReadonlyQueryResult,
  ReplayChunkMeta,
  ReplayMode,
  SessionNarrativeResult,
  SessionSummary,
  TimelineEvent,
  UserActivitySummary,
} from '@prooftrace/protocol';
import type { ModuleUsageQueryFilter, UserActivityQueryFilter } from './analytics-compute.js';

export interface SessionFilter {
  projectId: string;
  fromTsMs?: number;
  toTsMs?: number;
  eventName?: string;
  hasErrors?: boolean;
  hasReplay?: boolean;
  actorQuery?: string;
  limit?: number;
}

export interface CreateProjectInput {
  id?: string;
  name: string;
  public_api_key?: string;
  allowed_origins?: string[];
  replay_mode?: ReplayMode;
  replay_sample_rate?: number;
  rate_limit_qps?: number;
  retention_days?: number;
}

export interface AnalyticsStore {
  init(): Promise<void>;
  insertEvents(events: NormalizedEvent[], options?: { asyncInsert?: boolean }): Promise<void>;
  upsertIdentityMappings(mappings: IdentityMapping[]): Promise<void>;
  insertReplayChunkMeta(meta: ReplayChunkMeta): Promise<void>;

  getOverviewMetrics(projectId: string, fromTsMs: number, toTsMs: number): Promise<OverviewMetrics>;
  listSessions(filter: SessionFilter): Promise<SessionSummary[]>;
  getSessionTimeline(projectId: string, sessionId: string): Promise<TimelineEvent[]>;
  getActorTimeline(projectId: string, actorId: string, fromTsMs?: number): Promise<TimelineEvent[]>;
  runFunnel(req: FunnelRequest): Promise<FunnelResult>;
  listReplayChunks(projectId: string, sessionId: string, tabId?: string): Promise<ReplayChunkMeta[]>;

  // Phase 1 & Phase 3 Analytics & Agent Query Capabilities
  getUserActivitySummaries(filter: UserActivityQueryFilter): Promise<UserActivitySummary[]>;
  getModuleUsageReport(filter: ModuleUsageQueryFilter): Promise<ModuleUsageReport>;
  compareCohorts(req: CohortCompareRequest): Promise<CohortCompareResult>;
  getSessionNarrative(
    projectId: string,
    opts: {
      sessionId?: string;
      actorId?: string;
      fromTsMs?: number;
      toTsMs?: number;
      maxSteps?: number;
    }
  ): Promise<SessionNarrativeResult>;
  runReadonlySql(
    projectId: string,
    sql: string,
    options?: { limit?: number }
  ): Promise<ReadonlyQueryResult>;

  /** GDPR / PIPL Right-to-be-Forgotten deletion; returns object keys to purge from blob storage. */
  deleteActorData(projectId: string, actorId: string): Promise<{ deletedObjectKeys: string[] }>;
  close(): Promise<void>;
}

export interface ControlPlaneStore {
  init(): Promise<void>;
  getProjectByApiKey(apiKey: string): Promise<ProjectConfig | null>;
  getProjectById(projectId: string): Promise<ProjectConfig | null>;
  listProjects(): Promise<ProjectConfig[]>;
  createProject(input: CreateProjectInput): Promise<ProjectConfig>;
  upsertEventSchemas(entries: EventSchemaEntry[]): Promise<void>;
  listEventSchemas(projectId: string): Promise<EventSchemaEntry[]>;
  countDistinctEventNames(projectId: string): Promise<number>;
  getProjectSemanticCatalog(projectId: string): Promise<ProjectSemanticCatalog | null>;
  upsertProjectSemanticCatalog(
    projectId: string,
    catalog: ProjectSemanticCatalog
  ): Promise<ProjectSemanticCatalog>;
  close(): Promise<void>;
}

export interface ReplayBlobStore {
  init(): Promise<void>;
  putChunk(objectKey: string, gzipData: Uint8Array): Promise<void>;
  getChunk(objectKey: string): Promise<Uint8Array | null>;
  deleteChunks(objectKeys: string[]): Promise<void>;
}

export interface IngestQueueBatch {
  events: NormalizedEvent[];
  identities: IdentityMapping[];
  schemas: EventSchemaEntry[];
}

export interface IngestQueueAdapter {
  readonly mode: 'direct' | 'redis_stream';
  enqueue(batch: IngestQueueBatch): Promise<void>;
  close(): Promise<void>;
}

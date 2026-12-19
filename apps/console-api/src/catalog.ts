import {
  BUILTIN_METRICS_GLOSSARY,
  BUILTIN_SEMANTIC_EVENTS,
  type ProjectSemanticCatalog,
  type SemanticEventDoc,
} from '@prooftrace/protocol';
import type { StorageRuntime } from '@prooftrace/storage';

export interface MergedSemanticCatalog extends ProjectSemanticCatalog {
  sql_engine: 'clickhouse' | 'sqlite';
  sql_tables: Array<{
    table: string;
    description: string;
    key_columns: string[];
  }>;
}

const SQL_TABLES_GUIDE = [
  {
    table: 'events',
    description:
      'Primary telemetry event log (auto-scoped to current project_id). Contains $pageview, $heartbeat, $pageleave, $subview, custom ($api_action, config.*), $error, $network, $identify.',
    key_columns: [
      'event_time',
      'event_time_ms (sqlite)',
      'client_ts',
      'event_type',
      'event_name',
      'session_id',
      'tab_id',
      'anonymous_id',
      'user_id',
      'url_path',
      'release_version',
      'active_duration_ms',
      'max_scroll_pct',
      'http_status',
      'net_duration_ms',
      'trace_id',
      'error_fingerprint',
      'error_message',
      'props_str (JSON string in sqlite / Map(String,String) in clickhouse)',
      'props_num (JSON string in sqlite / Map(String,Float64) in clickhouse)',
    ],
  },
  {
    table: 'identity_mappings',
    description:
      'Zero-UPDATE anonymous_id -> canonical_user_id identity stitching table (auto-scoped to current project_id).',
    key_columns: ['anonymous_id', 'canonical_user_id', 'updated_at'],
  },
  {
    table: 'replay_chunks_meta',
    description: 'Index of rrweb compressed replay chunks per session & tab (auto-scoped to current project_id).',
    key_columns: [
      'session_id',
      'tab_id',
      'chunk_index',
      'start_client_ts',
      'end_client_ts',
      'has_full_snapshot',
      'events_count',
    ],
  },
];

export async function buildMergedSemanticCatalog(
  storage: StorageRuntime,
  projectId: string
): Promise<MergedSemanticCatalog> {
  const [stored, schemaEntries] = await Promise.all([
    storage.controlPlane.getProjectSemanticCatalog(projectId),
    storage.controlPlane.listEventSchemas(projectId),
  ]);

  const eventMap = new Map<string, SemanticEventDoc>();
  for (const ev of BUILTIN_SEMANTIC_EVENTS) {
    eventMap.set(ev.event_name, {
      ...ev,
      properties: ev.properties ? [...ev.properties] : [],
    });
  }

  for (const ev of stored?.events ?? []) {
    const existing = eventMap.get(ev.event_name);
    if (!existing) {
      eventMap.set(ev.event_name, { ...ev, properties: ev.properties ? [...ev.properties] : [] });
    } else {
      const propMap = new Map((existing.properties ?? []).map((p) => [p.key, p]));
      for (const p of ev.properties ?? []) {
        propMap.set(p.key, p);
      }
      eventMap.set(ev.event_name, {
        ...existing,
        ...ev,
        properties: Array.from(propMap.values()),
      });
    }
  }

  // Merge auto-discovered event schemas from ingested traffic
  for (const entry of schemaEntries) {
    const existing = eventMap.get(entry.event_name) ?? {
      event_name: entry.event_name,
      event_type: 'custom' as const,
      description: 'Auto-discovered custom event from ingested telemetry.',
      properties: [],
    };
    if (entry.prop_key !== '__event__') {
      const props = existing.properties ?? [];
      if (!props.some((p) => p.key === entry.prop_key)) {
        props.push({
          key: entry.prop_key,
          type: entry.value_type,
          description: 'Auto-discovered property.',
        });
      }
      existing.properties = props;
    }
    eventMap.set(entry.event_name, existing);
  }

  const glossaryMap = new Map(BUILTIN_METRICS_GLOSSARY.map((m) => [m.name, m]));
  for (const customMetric of stored?.metrics_glossary ?? []) {
    glossaryMap.set(customMetric.name, customMetric);
  }

  return {
    project_id: projectId,
    app_name: stored?.app_name,
    updated_at: stored?.updated_at || new Date().toISOString(),
    modules: stored?.modules ?? [],
    events: Array.from(eventMap.values()),
    metrics_glossary: Array.from(glossaryMap.values()),
    notes: stored?.notes,
    sql_engine: storage.storageDriver,
    sql_tables: SQL_TABLES_GUIDE,
  };
}

export function buildMetricsGuideMarkdown(projectId: string): string {
  return `# ProofTrace Agent Analysis Playbook (project: ${projectId})

## Recommended Workflow
1. Call \`get_semantic_catalog\` first to inspect registered modules, Route Specs, custom events, and metric definitions.
2. For standard questions, prefer semantic aggregation tools (fast, exact, zero SQL mistakes):
   - Platform dwell time per user -> \`get_user_activity_summary\` (use \`deduped_active_ms\` for true active time across tabs, \`wall_span_ms\` for total elapsed span).
   - Time spent per module or sub-tab -> \`get_module_usage_breakdown\` (supports \`group_by\`: \`module_key\`, \`module_group\`, \`sub_module\`, \`actor\`; includes \`avg_first_write_ms\` and write error counts).
   - Cross-brand / Wujie vs standalone / user / release comparison -> \`compare_cohorts\`.
3. For investigating *why* a user or session took unusually long or failed:
   - Call \`get_behavior_narrative\` to get a compact, heartbeat-collapsed timeline with module segments, write outcomes, AI tool latency, errors, and replay seek offsets.
4. For open-ended ad-hoc questions (e.g., cross-module sequences, custom property slicing):
   - Call \`run_readonly_sql\` with read-only \`SELECT\` / \`WITH\` queries. All table references are automatically isolated to \`project_id = '${projectId}'\`.

## Metric Interpretation Caveats
- \`deduped_active_ms\` excludes idle periods (>60s inactivity) and hidden tabs, and merges overlapping active intervals across side-by-side windows.
- \`avg_first_write_ms\` measures elapsed time from entering a module (\`$pageview\`) to the first successful write (\`$api_action\` with \`is_mutation=true\` & \`biz_success=true\`). Always note whether browsing time before opening a modal may be included.
- Never extrapolate from tiny sample sizes without stating the sample count (\`visit_count\`, \`session_count\`, \`write_action_count\`).
`;
}

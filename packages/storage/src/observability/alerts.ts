import crypto from 'node:crypto';
import type { StructuredLogger } from './logger.js';
import type { NodeRuntimeSnapshot } from './metrics.js';

export type AlertSeverity = 'warning' | 'critical';

export interface OpsAlert {
  code: string;
  fingerprint: string;
  severity: AlertSeverity;
  service: string;
  project_id?: string;
  title: string;
  message: string;
  metric_value: number | string;
  threshold: number | string;
  hint: string;
  detected_at: string;
}

export interface DependencyHealth {
  ok: boolean;
  latency_ms: number;
  error?: string;
}

export interface PgPoolStats {
  total: number;
  idle: number;
  waiting: number;
  max: number;
}

export interface QueueHealthStats {
  mode: 'direct' | 'redis_stream';
  stream_length?: number;
  consumer_group_lag?: number | null;
  pending_count?: number;
  dlq_length?: number;
  consumers?: number;
}

export interface EngineDiagnostics {
  engine: 'clickhouse' | 'sqlite';
  top_projects_24h: Array<{
    project_id: string;
    events_24h: number;
    errors_24h: number;
    replay_chunks_24h: number;
    replay_bytes_24h: number;
  }>;
  clickhouse?: {
    max_parts_per_partition: number;
    total_active_parts: number;
    unfinished_mutations: number;
    failed_mutations: number;
    identity_dict_status?: string;
    identity_dict_last_exception?: string;
    identity_dict_bytes?: number;
    identity_dict_elements?: number;
    slow_queries_1h: Array<{
      query_id: string;
      duration_ms: number;
      read_rows: number;
      memory_bytes: number;
      log_comment: string;
    }>;
  };
  sqlite?: {
    events_count: number;
    replay_chunks_count: number;
  };
}

export type RateLimitDimension = 'project' | 'session' | 'ip' | 'replay';

export interface ProjectMetricsSignal {
  project_id: string;
  /** Rate-limited requests observed within the recent sliding window */
  rate_limited_total: number;
  /** Optional breakdown of rate-limited requests by limiter dimension */
  rate_limited_by_dimension?: Partial<Record<RateLimitDimension, number>>;
  /** Cardinality overflow events observed within the recent sliding window */
  overflow_total: number;
  schema_names_count?: number;
  schema_names_limit?: number;
  /** Analytics queries truncated by row limit within the recent sliding window */
  truncated_queries_total?: number;
  /** Sliding window size in minutes used for overflow_total / rate_limited_total */
  window_minutes?: number;
  /** Sliding window size in minutes used for truncated_queries_total (defaults to window_minutes) */
  truncated_window_minutes?: number;
}

export interface AlertEvaluationInput {
  service: string;
  runtime: NodeRuntimeSnapshot;
  dependencies: Record<string, DependencyHealth>;
  pgPool?: PgPoolStats | null;
  queue?: QueueHealthStats | null;
  engine?: EngineDiagnostics | null;
  projectSignals?: ProjectMetricsSignal[];
  workerConsecutiveErrors?: number;
  workerLastTickAgeMs?: number;
  env?: Record<string, string | undefined>;
}

function parseEnvNumber(raw: string | undefined, fallback: number, min?: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return min !== undefined ? Math.max(min, parsed) : parsed;
}

const HEALTHY_CLICKHOUSE_DICT_STATUSES = new Set([
  'LOADED',
  'LOADED_AND_RELOADING',
  'LOADING',
  'NOT_LOADED',
]);

/**
 * Returns true when ClickHouse's `system.dictionaries` status represents a healthy or benign
 * transient state (`LOADED`, background `LOADED_AND_RELOADING`, initial `LOADING`, or lazy-boot
 * `NOT_LOADED`) with no `last_exception`. Any error status (`FAILED`, `FAILED_AND_RELOADING`,
 * `NOT_EXIST`, etc.) or non-empty `last_exception` returns false.
 */
export function isClickHouseDictionaryHealthy(
  status: string | undefined,
  lastException?: string
): boolean {
  if ((lastException?.trim().length ?? 0) > 0) return false;
  const normalizedStatus = status?.trim().toUpperCase() || '';
  if (!normalizedStatus) return true;
  return HEALTHY_CLICKHOUSE_DICT_STATUSES.has(normalizedStatus);
}

export function evaluateOperationalAlerts(input: AlertEvaluationInput): OpsAlert[] {
  const env = input.env ?? process.env;
  const nowIso = new Date().toISOString();
  const alerts: OpsAlert[] = [];

  const elWarnMs = parseEnvNumber(env.ALERT_EVENTLOOP_LAG_WARN_MS, 150, 1);
  const elCritMs = parseEnvNumber(env.ALERT_EVENTLOOP_LAG_CRIT_MS, 300, elWarnMs);
  const elWarmupSec = parseEnvNumber(env.ALERT_EVENTLOOP_WARMUP_SEC, 30, 0);
  const rssWarnMb = parseEnvNumber(env.ALERT_RSS_WARN_MB, 420, 1);
  const rssCritMb = parseEnvNumber(env.ALERT_RSS_CRIT_MB, 480, rssWarnMb);
  const queueLagWarn = parseEnvNumber(env.ALERT_QUEUE_LAG_WARN, 10_000, 1);
  const queueLagCrit = parseEnvNumber(env.ALERT_QUEUE_LAG_CRIT, 50_000, queueLagWarn);
  const pelWarn = parseEnvNumber(env.ALERT_PEL_WARN, 500, 1);
  const chPartsWarn = parseEnvNumber(env.ALERT_CH_PARTS_WARN, 120, 1);
  const chPartsCrit = parseEnvNumber(env.ALERT_CH_PARTS_CRIT, 220, chPartsWarn);
  const chDictWarnMb = parseEnvNumber(env.ALERT_CH_DICT_WARN_MB, 512, 1);

  // 1. Dependency failures
  for (const [dep, status] of Object.entries(input.dependencies)) {
    if (!status.ok) {
      alerts.push({
        code: 'DEPENDENCY_UNHEALTHY',
        fingerprint: `DEPENDENCY_UNHEALTHY:${dep}`,
        severity: 'critical',
        service: input.service,
        title: `依赖组件异常: ${dep}`,
        message: `${dep} 探活失败 (${status.latency_ms}ms): ${status.error || 'unreachable'}`,
        metric_value: status.latency_ms,
        threshold: 'healthy',
        hint: `检查 ${dep} 实例状态、网络连通性与连接池/鉴权配置`,
        detected_at: nowIso,
      });
    }
  }

  // 2. Node.js Event Loop Lag (skip cold-start warmup window right after boot)
  if (input.runtime.uptimeSeconds >= elWarmupSec) {
    if (input.runtime.eventLoopLagP99Ms >= elCritMs) {
      alerts.push({
        code: 'EVENT_LOOP_LAG_HIGH',
        fingerprint: `EVENT_LOOP_LAG_HIGH:${input.service}`,
        severity: 'critical',
        service: input.service,
        title: 'Node.js 主线程事件循环严重阻塞',
        message: `${input.service} Event Loop P99 延迟达到 ${input.runtime.eventLoopLagP99Ms}ms`,
        metric_value: input.runtime.eventLoopLagP99Ms,
        threshold: elCritMs,
        hint: '检查是否存在大批量 JSON 序列化/反序列化、超大分析查询或 CPU 饱和，考虑扩容副本',
        detected_at: nowIso,
      });
    } else if (input.runtime.eventLoopLagP99Ms >= elWarnMs) {
      alerts.push({
        code: 'EVENT_LOOP_LAG_HIGH',
        fingerprint: `EVENT_LOOP_LAG_HIGH:${input.service}`,
        severity: 'warning',
        service: input.service,
        title: 'Node.js 事件循环延迟偏高',
        message: `${input.service} Event Loop P99 延迟达到 ${input.runtime.eventLoopLagP99Ms}ms`,
        metric_value: input.runtime.eventLoopLagP99Ms,
        threshold: elWarnMs,
        hint: '关注当前高流量项目与慢查询指标，确认是否接近单核 CPU 瓶颈或宿主机 CPU 抢占',
        detected_at: nowIso,
      });
    }
  }

  // 3. Process RSS memory & V8 heap ratio pressure
  const rssMb = Math.round(input.runtime.rssBytes / (1024 * 1024));
  if (rssMb >= rssCritMb) {
    alerts.push({
      code: 'MEMORY_PRESSURE_HIGH',
      fingerprint: `MEMORY_PRESSURE_HIGH:${input.service}`,
      severity: 'critical',
      service: input.service,
      title: '进程内存逼近 OOM 阈值',
      message: `${input.service} RSS 内存达到 ${rssMb}MB（Heap Used: ${Math.round(input.runtime.heapUsedBytes / (1024 * 1024))}MB）`,
      metric_value: rssMb,
      threshold: rssCritMb,
      hint: '检查是否同时存在多个大时间窗分析查询或录像流拉取，考虑提升容器内存限额或缩窄查询窗口',
      detected_at: nowIso,
    });
  } else if (rssMb >= rssWarnMb) {
    alerts.push({
      code: 'MEMORY_PRESSURE_HIGH',
      fingerprint: `MEMORY_PRESSURE_HIGH:${input.service}`,
      severity: 'warning',
      service: input.service,
      title: '进程内存占用偏高',
      message: `${input.service} RSS 内存达到 ${rssMb}MB`,
      metric_value: rssMb,
      threshold: rssWarnMb,
      hint: '持续观察内存走势与 GC 回收情况',
      detected_at: nowIso,
    });
  }

  if (input.runtime.heapSizeLimitBytes && input.runtime.heapSizeLimitBytes > 0) {
    const heapRatioPct = Number(
      ((input.runtime.heapUsedBytes / input.runtime.heapSizeLimitBytes) * 100).toFixed(1)
    );
    const heapWarnPct = Number(env.ALERT_HEAP_RATIO_WARN_PCT ?? 85);
    const heapCritPct = Number(env.ALERT_HEAP_RATIO_CRIT_PCT ?? 92);
    if (heapRatioPct >= heapCritPct) {
      alerts.push({
        code: 'HEAP_PRESSURE_HIGH',
        fingerprint: `HEAP_PRESSURE_HIGH:${input.service}`,
        severity: 'critical',
        service: input.service,
        title: 'Node.js V8 堆内存使用率逼近上限',
        message: `${input.service} V8 Heap Used 达到上限的 ${heapRatioPct}%（${Math.round(input.runtime.heapUsedBytes / (1024 * 1024))}MB / ${Math.round(input.runtime.heapSizeLimitBytes / (1024 * 1024))}MB）`,
        metric_value: heapRatioPct,
        threshold: heapCritPct,
        hint: '检查内存泄漏或超大查询对象驻留，必要时调整 --max-old-space-size 或扩容副本',
        detected_at: nowIso,
      });
    } else if (heapRatioPct >= heapWarnPct) {
      alerts.push({
        code: 'HEAP_PRESSURE_HIGH',
        fingerprint: `HEAP_PRESSURE_HIGH:${input.service}`,
        severity: 'warning',
        service: input.service,
        title: 'Node.js V8 堆内存使用率偏高',
        message: `${input.service} V8 Heap Used 达到上限的 ${heapRatioPct}%`,
        metric_value: heapRatioPct,
        threshold: heapWarnPct,
        hint: '关注 GC 停顿与大查询并发情况',
        detected_at: nowIso,
      });
    }
  }

  // 4. PostgreSQL Pool saturation
  if (input.pgPool) {
    const active = Math.max(0, input.pgPool.total - input.pgPool.idle);
    const utilization = input.pgPool.max > 0 ? active / input.pgPool.max : 0;
    if (input.pgPool.waiting > 0 || utilization >= 0.85) {
      alerts.push({
        code: 'PG_POOL_SATURATED',
        fingerprint: `PG_POOL_SATURATED:${input.service}`,
        severity: input.pgPool.waiting >= 5 ? 'critical' : 'warning',
        service: input.service,
        title: 'PostgreSQL 控制面连接池饱和',
        message: `PG 连接池 active=${active}/${input.pgPool.max}, waiting=${input.pgPool.waiting}`,
        metric_value: input.pgPool.waiting > 0 ? input.pgPool.waiting : Number((utilization * 100).toFixed(1)),
        threshold: input.pgPool.waiting > 0 ? 1 : 85,
        hint: '排查是否存在无效 api_key 穿透、Schema 高频写入或长事务，适当调大 PG_POOL_MAX',
        detected_at: nowIso,
      });
    }
  }

  // 5. Redis Stream queue lag / PEL / DLQ
  if (input.queue && input.queue.mode === 'redis_stream') {
    const lag = input.queue.consumer_group_lag ?? input.queue.stream_length ?? 0;
    if (lag >= queueLagCrit) {
      alerts.push({
        code: 'REDIS_QUEUE_LAG_HIGH',
        fingerprint: 'REDIS_QUEUE_LAG_HIGH:global',
        severity: 'critical',
        service: input.service,
        title: 'Redis 采集队列严重积压',
        message: `Redis Stream 消费积压达到 ${lag} 条（stream_len=${input.queue.stream_length ?? 0}）`,
        metric_value: lag,
        threshold: queueLagCrit,
        hint: '立即检查 ingest-worker 副本数与 ClickHouse 写入延迟，防止触发 MAXLEN 淘汰丢数',
        detected_at: nowIso,
      });
    } else if (lag >= queueLagWarn) {
      alerts.push({
        code: 'REDIS_QUEUE_LAG_HIGH',
        fingerprint: 'REDIS_QUEUE_LAG_HIGH:global',
        severity: 'warning',
        service: input.service,
        title: 'Redis 采集队列出现积压',
        message: `Redis Stream 消费积压达到 ${lag} 条`,
        metric_value: lag,
        threshold: queueLagWarn,
        hint: '观察 Worker 吞吐与 ClickHouse 写入耗时，必要时扩容 ingest-worker',
        detected_at: nowIso,
      });
    }

    if ((input.queue.pending_count ?? 0) >= pelWarn) {
      alerts.push({
        code: 'REDIS_PEL_STUCK',
        fingerprint: 'REDIS_PEL_STUCK:global',
        severity: 'warning',
        service: input.service,
        title: 'Redis Pending (PEL) 未确认消息偏多',
        message: `当前有 ${input.queue.pending_count} 条消息处于 PEL 未 ACK 状态`,
        metric_value: input.queue.pending_count ?? 0,
        threshold: pelWarn,
        hint: '检查 Worker 是否频繁重试/重启或 ClickHouse/PG 写入超时',
        detected_at: nowIso,
      });
    }

    if ((input.queue.dlq_length ?? 0) > 0) {
      alerts.push({
        code: 'REDIS_DLQ_NON_EMPTY',
        fingerprint: 'REDIS_DLQ_NON_EMPTY:global',
        severity: 'warning',
        service: input.service,
        title: '采集死信队列 (DLQ) 存在异常消息',
        message: `死信队列当前存在 ${input.queue.dlq_length} 条多次写入失败或格式损坏的批次`,
        metric_value: input.queue.dlq_length ?? 0,
        threshold: 0,
        hint: '检查 Redis DLQ Stream 中的 error_reason 并定位对应项目上报数据',
        detected_at: nowIso,
      });
    }
  }

  // 6. Worker health
  if ((input.workerConsecutiveErrors ?? 0) >= 3) {
    alerts.push({
      code: 'WORKER_FLUSH_ERRORS',
      fingerprint: `WORKER_FLUSH_ERRORS:${input.service}`,
      severity: (input.workerConsecutiveErrors ?? 0) >= 10 ? 'critical' : 'warning',
      service: input.service,
      title: 'Ingest Worker 连续写库失败',
      message: `Worker 已连续 ${input.workerConsecutiveErrors} 次消费批次报错`,
      metric_value: input.workerConsecutiveErrors ?? 0,
      threshold: 3,
      hint: '查看 Worker 错误日志中的 stage (clickhouse_events / pg_schemas / redis_ack)',
      detected_at: nowIso,
    });
  }

  if ((input.workerLastTickAgeMs ?? 0) > 30_000) {
    alerts.push({
      code: 'WORKER_LOOP_STALLED',
      fingerprint: `WORKER_LOOP_STALLED:${input.service}`,
      severity: 'critical',
      service: input.service,
      title: 'Ingest Worker 消费循环疑似停摆',
      message: `距上次消费心跳已超过 ${Math.round((input.workerLastTickAgeMs ?? 0) / 1000)}s`,
      metric_value: input.workerLastTickAgeMs ?? 0,
      threshold: 30_000,
      hint: '排查 Worker 是否卡死在下游 IO 请求或被 CPU 限流',
      detected_at: nowIso,
    });
  }

  // 7. ClickHouse engine diagnostics
  if (input.engine?.clickhouse) {
    const ch = input.engine.clickhouse;
    if (ch.max_parts_per_partition >= chPartsCrit) {
      alerts.push({
        code: 'CLICKHOUSE_PARTS_HIGH',
        fingerprint: 'CLICKHOUSE_PARTS_HIGH:global',
        severity: 'critical',
        service: input.service,
        title: 'ClickHouse 单分区 Parts 数量逼近写入拒绝红线',
        message: `ClickHouse 单分区最大活跃 Parts=${ch.max_parts_per_partition}（总活跃=${ch.total_active_parts}）`,
        metric_value: ch.max_parts_per_partition,
        threshold: chPartsCrit,
        hint: '检查是否关闭了 async_insert 或批次过小导致小 part 激增，避免触发 Too many parts (300)',
        detected_at: nowIso,
      });
    } else if (ch.max_parts_per_partition >= chPartsWarn) {
      alerts.push({
        code: 'CLICKHOUSE_PARTS_HIGH',
        fingerprint: 'CLICKHOUSE_PARTS_HIGH:global',
        severity: 'warning',
        service: input.service,
        title: 'ClickHouse 分区 Parts 数量偏高',
        message: `ClickHouse 单分区最大活跃 Parts=${ch.max_parts_per_partition}`,
        metric_value: ch.max_parts_per_partition,
        threshold: chPartsWarn,
        hint: '关注 ClickHouse Merge 速度与写入批大小配置',
        detected_at: nowIso,
      });
    }

    if (ch.failed_mutations > 0 || ch.unfinished_mutations >= 5) {
      alerts.push({
        code: 'CLICKHOUSE_MUTATIONS_STUCK',
        fingerprint: 'CLICKHOUSE_MUTATIONS_STUCK:global',
        severity: ch.failed_mutations > 0 ? 'critical' : 'warning',
        service: input.service,
        title: 'ClickHouse Mutations 存在积压或失败',
        message: `unfinished=${ch.unfinished_mutations}, failed=${ch.failed_mutations}`,
        metric_value: ch.failed_mutations > 0 ? ch.failed_mutations : ch.unfinished_mutations,
        threshold: ch.failed_mutations > 0 ? 0 : 5,
        hint: '检查 system.mutations 中的 latest_fail_reason，避免频繁执行 ALTER DELETE',
        detected_at: nowIso,
      });
    }

    const dictUnhealthy =
      Boolean(ch.identity_dict_status || ch.identity_dict_last_exception?.trim()) &&
      !isClickHouseDictionaryHealthy(ch.identity_dict_status, ch.identity_dict_last_exception);
    if (dictUnhealthy) {
      const statusLabel = ch.identity_dict_status?.trim() || 'UNKNOWN';
      const lastException = ch.identity_dict_last_exception?.trim() || '';
      const excSuffix = lastException ? ` (${compactText(lastException, 140)})` : '';
      alerts.push({
        code: 'CLICKHOUSE_DICT_ERROR',
        fingerprint: 'CLICKHOUSE_DICT_ERROR:identity_dict',
        severity: 'critical',
        service: input.service,
        title: 'ClickHouse identity_dict 字典状态异常',
        message: `identity_dict 当前状态为 ${statusLabel}${excSuffix}`,
        metric_value: statusLabel,
        threshold: 'LOADED',
        hint: '检查 ClickHouse system.dictionaries last_exception，用户匿名转实名归并可能失效',
        detected_at: nowIso,
      });
    } else if (ch.identity_dict_bytes && ch.identity_dict_bytes / (1024 * 1024) >= chDictWarnMb) {
      const dictMb = Math.round(ch.identity_dict_bytes / (1024 * 1024));
      alerts.push({
        code: 'CLICKHOUSE_DICT_MEMORY_HIGH',
        fingerprint: 'CLICKHOUSE_DICT_MEMORY_HIGH:identity_dict',
        severity: 'warning',
        service: input.service,
        title: 'ClickHouse identity_dict 内存占用偏高',
        message: `identity_dict 占用 ${dictMb}MB（元素数 ${ch.identity_dict_elements ?? 0}）`,
        metric_value: dictMb,
        threshold: chDictWarnMb,
        hint: '考虑为 identity_mappings 增加 TTL 或将字典切换为 COMPLEX_KEY_CACHE',
        detected_at: nowIso,
      });
    }

    if (ch.slow_queries_1h.length >= 5) {
      alerts.push({
        code: 'CLICKHOUSE_SLOW_QUERIES',
        fingerprint: 'CLICKHOUSE_SLOW_QUERIES:global',
        severity: 'warning',
        service: input.service,
        title: 'ClickHouse 近 1 小时出现多条慢查询',
        message: `近 1 小时检测到 ${ch.slow_queries_1h.length} 条耗时 > 2s 的查询（最慢 ${ch.slow_queries_1h[0].duration_ms}ms）`,
        metric_value: ch.slow_queries_1h.length,
        threshold: 5,
        hint: '结合 log_comment 定位归属 project_id 与接口，检查是否触发大时间窗全表扫描',
        detected_at: nowIso,
      });
    }
  }

  // 8. Per-project noisy-neighbor & cardinality alerts
  for (const sig of input.projectSignals ?? []) {
    if (sig.schema_names_limit && sig.schema_names_count !== undefined) {
      const ratio = sig.schema_names_count / sig.schema_names_limit;
      if (ratio >= 0.8) {
        alerts.push({
          code: 'PROJECT_SCHEMA_CARDINALITY_HIGH',
          fingerprint: `PROJECT_SCHEMA_CARDINALITY_HIGH:${sig.project_id}`,
          severity: ratio >= 0.95 ? 'critical' : 'warning',
          service: input.service,
          project_id: sig.project_id,
          title: `项目事件名基数逼近上限: ${sig.project_id}`,
          message: `项目 ${sig.project_id} 已登记 ${sig.schema_names_count}/${sig.schema_names_limit} 个自定义事件名 (${Math.round(ratio * 100)}%)`,
          metric_value: sig.schema_names_count,
          threshold: Math.round(sig.schema_names_limit * 0.8),
          hint: '排查业务方是否把动态 ID 拼进了 event_name，超限后新事件将被折叠为 $overflow_event',
          detected_at: nowIso,
        });
      }
    }

    const windowPrefix = sig.window_minutes ? `近 ${sig.window_minutes} 分钟内` : '窗口内';

    if (sig.overflow_total > 0) {
      alerts.push({
        code: 'PROJECT_OVERFLOW_EVENTS',
        fingerprint: `PROJECT_OVERFLOW_EVENTS:${sig.project_id}`,
        severity: 'warning',
        service: input.service,
        project_id: sig.project_id,
        title: `项目触发基数溢出保护: ${sig.project_id}`,
        message: `项目 ${sig.project_id} ${windowPrefix}有 ${sig.overflow_total} 条自定义事件被重映射为 $overflow_event`,
        metric_value: sig.overflow_total,
        threshold: 0,
        hint: '联系项目负责人规范事件命名，避免动态字符串进入 event_name',
        detected_at: nowIso,
      });
    }

    if (sig.rate_limited_total >= 50) {
      const dimEntries = Object.entries(sig.rate_limited_by_dimension ?? {})
        .filter((entry): entry is [RateLimitDimension, number] =>
          typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0
        )
        .sort((a, b) => b[1] - a[1]);

      const breakdownSuffix =
        dimEntries.length > 0
          ? `（${dimEntries.map(([dim, cnt]) => `${dim}: ${cnt}`).join(', ')}）`
          : '';

      const projectDimCount = sig.rate_limited_by_dimension?.project ?? 0;
      const topDim = dimEntries[0]?.[0];

      let title = `项目频繁触发写入限流 (429): ${sig.project_id}`;
      let hint = '确认是业务正常增长（需调高 rate_limit_qps）还是前端死循环异常上报';

      if (dimEntries.length > 0) {
        if (projectDimCount > 0 && projectDimCount >= sig.rate_limited_total * 0.5) {
          title = `项目频繁触发写入限流 (429): ${sig.project_id}`;
          hint = '命中项目级配额，确认是业务正常增长（需调高 rate_limit_qps）还是异常流量突增';
        } else if (topDim === 'session') {
          title = `项目触发单会话写入限流 (429): ${sig.project_id}`;
          hint =
            '命中单会话配额（25 events/s，突发 100），调高 rate_limit_qps 无效；排查单用户多标签页离线队列集中补发或前端报错死循环';
        } else if (topDim === 'ip') {
          title = `项目触发单 IP 写入限流 (429): ${sig.project_id}`;
          hint =
            '命中单 IP 配额，调高 rate_limit_qps 无效；排查单一来源刷量、企业 NAT 出口集中上报或脚本重试风暴';
        } else if (topDim === 'replay') {
          title = `项目触发录像分片限流 (429): ${sig.project_id}`;
          hint =
            '命中录像分片限流，调高 rate_limit_qps 无效；排查前端 rrweb 录像分片频率过高、多标签页并发上传或异常重试';
        }
      }

      alerts.push({
        code: 'PROJECT_RATE_LIMITED',
        fingerprint: `PROJECT_RATE_LIMITED:${sig.project_id}`,
        severity: sig.rate_limited_total >= 500 ? 'critical' : 'warning',
        service: input.service,
        project_id: sig.project_id,
        title,
        message: `项目 ${sig.project_id} ${windowPrefix}触发 ${sig.rate_limited_total} 次限流拒收${breakdownSuffix}`,
        metric_value: sig.rate_limited_total,
        threshold: 50,
        hint,
        detected_at: nowIso,
      });
    }

    if ((sig.truncated_queries_total ?? 0) > 0) {
      const truncWindowMinutes = sig.truncated_window_minutes ?? sig.window_minutes;
      const truncWindowPrefix = truncWindowMinutes ? `近 ${truncWindowMinutes} 分钟内` : '窗口内';
      alerts.push({
        code: 'ANALYTICS_QUERY_TRUNCATED',
        fingerprint: `ANALYTICS_QUERY_TRUNCATED:${sig.project_id}`,
        severity: 'warning',
        service: input.service,
        project_id: sig.project_id,
        title: `项目分析查询触发行数截断保护: ${sig.project_id}`,
        message: `项目 ${sig.project_id} ${truncWindowPrefix}有 ${sig.truncated_queries_total} 次查询触及分析行上限`,
        metric_value: sig.truncated_queries_total ?? 0,
        threshold: 0,
        hint: '该项目的原始事件量已进入中大型体量，建议缩小默认查询窗口或使用预聚合查询',
        detected_at: nowIso,
      });
    }
  }

  return alerts;
}

const MAX_FEISHU_CARD_ITEMS = 8;

function compactText(input: string, maxLen = 220): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function formatAlertTimestampCst(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

export interface FeishuInteractiveCard {
  config: { wide_screen_mode: boolean };
  header: {
    template: 'red' | 'orange' | 'green';
    title: { tag: 'plain_text'; content: string };
  };
  elements: Array<
    | { tag: 'markdown'; content: string }
    | { tag: 'hr' }
    | { tag: 'note'; elements: Array<{ tag: 'plain_text'; content: string }> }
  >;
}

/**
 * Builds a concise Feishu interactive card keeping only actionable operational signal:
 * severity-coded header, essential symptom/hint lines, and compact service/code/time footer.
 */
export function buildFeishuAlertCard(
  firing: OpsAlert[],
  resolved: OpsAlert[],
  now: Date = new Date()
): FeishuInteractiveCard {
  const orderedFiring = [...firing].sort((a, b) => {
    if (a.severity === b.severity) return 0;
    return a.severity === 'critical' ? -1 : 1;
  });

  const hasCritical = orderedFiring.some((a) => a.severity === 'critical');
  const template: 'red' | 'orange' | 'green' = hasCritical
    ? 'red'
    : orderedFiring.length > 0
      ? 'orange'
      : 'green';

  const services = Array.from(
    new Set([...orderedFiring, ...resolved].map((a) => a.service).filter(Boolean))
  );
  const svcLabel =
    services.length === 1
      ? services[0]
      : services.length > 1
        ? services.slice(0, 2).join(',')
        : 'ops';

  let headerTitle: string;
  if (orderedFiring.length === 1 && resolved.length === 0) {
    const a = orderedFiring[0];
    const sevTag = a.severity === 'critical' ? '严重' : '警告';
    headerTitle = `ProofTrace · ${svcLabel}｜[${sevTag}] ${compactText(a.title, 48)}`;
  } else if (orderedFiring.length > 0) {
    const resolvedPart = resolved.length > 0 ? ` / ${resolved.length} 项恢复` : '';
    headerTitle = `ProofTrace · ${svcLabel}｜${orderedFiring.length} 项运维告警${resolvedPart}`;
  } else if (resolved.length === 1) {
    headerTitle = `ProofTrace · ${svcLabel}｜[已恢复] ${compactText(resolved[0].title, 48)}`;
  } else {
    headerTitle = `ProofTrace · ${svcLabel}｜${resolved.length} 项告警已恢复`;
  }

  const elements: FeishuInteractiveCard['elements'] = [];

  if (orderedFiring.length === 1 && resolved.length === 0) {
    const a = orderedFiring[0];
    const lines = [
      a.project_id ? `**项目**：\`${a.project_id}\`` : '',
      `**现象**：${compactText(a.message, 220)}`,
      a.hint ? `**建议**：${compactText(a.hint, 160)}` : '',
    ].filter(Boolean);
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  } else if (orderedFiring.length > 0) {
    const shown = orderedFiring.slice(0, MAX_FEISHU_CARD_ITEMS);
    const blocks = shown.map((a) => {
      const sevTag = a.severity === 'critical' ? '[严重]' : '[警告]';
      const scope = a.project_id ? ` · \`${a.project_id}\`` : '';
      const hintLine = a.hint ? `\n<font color='grey'>建议：${compactText(a.hint, 120)}</font>` : '';
      return `**${sevTag} ${compactText(a.title, 60)}**${scope}\n${compactText(a.message, 160)}${hintLine}`;
    });
    if (orderedFiring.length > MAX_FEISHU_CARD_ITEMS) {
      blocks.push(
        `<font color='grey'>…另有 ${orderedFiring.length - MAX_FEISHU_CARD_ITEMS} 项告警，请查看 /api/admin/ops/health</font>`
      );
    }
    elements.push({ tag: 'markdown', content: blocks.join('\n\n') });
  }

  if (resolved.length > 0) {
    if (orderedFiring.length > 0) {
      elements.push({ tag: 'hr' });
    }
    if (resolved.length === 1 && orderedFiring.length === 0) {
      const r = resolved[0];
      const lines = [
        r.project_id ? `**项目**：\`${r.project_id}\`` : '',
        '指标已恢复正常。',
      ].filter(Boolean);
      elements.push({ tag: 'markdown', content: lines.join('\n') });
    } else {
      const shownResolved = resolved.slice(0, MAX_FEISHU_CARD_ITEMS);
      const resLines = shownResolved.map((r) => {
        const scope = r.project_id ? `（\`${r.project_id}\`）` : '';
        return `• ${compactText(r.title, 60)}${scope}`;
      });
      if (resolved.length > MAX_FEISHU_CARD_ITEMS) {
        resLines.push(`• …及其他 ${resolved.length - MAX_FEISHU_CARD_ITEMS} 项`);
      }
      const prefix = orderedFiring.length > 0 ? `**已恢复 (${resolved.length})**\n` : '';
      elements.push({ tag: 'markdown', content: `${prefix}${resLines.join('\n')}` });
    }
  }

  const singleAlert =
    orderedFiring.length === 1 && resolved.length === 0
      ? orderedFiring[0]
      : orderedFiring.length === 0 && resolved.length === 1
        ? resolved[0]
        : null;
  const noteParts = [svcLabel, singleAlert?.code, formatAlertTimestampCst(now)].filter(Boolean);
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: noteParts.join(' · ') }],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: headerTitle },
    },
    elements,
  };
}

export const DEFAULT_ALERT_MIN_CONSECUTIVE_BY_CODE: Readonly<Record<string, number>> = {
  EVENT_LOOP_LAG_HIGH: 2,
  DEPENDENCY_UNHEALTHY: 2,
};

export interface AlertCooldownLock {
  /**
   * Atomically claims a cluster-wide cooldown window for a shared alert key.
   * Returns `true` if this replica won the dispatch right, or `false` if another replica
   * already dispatched the same alert within `ttlMs`.
   */
  claimAlertCooldown(key: string, ttlMs: number): Promise<boolean>;
}

/**
 * Returns true for cluster-wide infrastructure alert fingerprints that are observed by every
 * replica/service and therefore should be deduplicated across replicas via Redis when available.
 */
export function isClusterWideAlertFingerprint(fingerprint: string): boolean {
  return (
    fingerprint.endsWith(':global') ||
    fingerprint.endsWith(':identity_dict') ||
    fingerprint.startsWith('DEPENDENCY_UNHEALTHY:') ||
    fingerprint.startsWith('PROJECT_RATE_LIMITED:')
  );
}

export interface AlertDispatcherOptions {
  logger: StructuredLogger;
  feishuWebhookUrl?: string;
  feishuWebhookSecret?: string;
  cooldownMs?: number;
  /**
   * Minimum consecutive notify() evaluations a fingerprint must remain active before
   * firing (analogous to Prometheus `for:` duration). Defaults to requiring 2 consecutive
   * hits for jitter-prone `EVENT_LOOP_LAG_HIGH` and `DEPENDENCY_UNHEALTHY`.
   */
  minConsecutiveByCode?: Record<string, number>;
  /** Optional distributed lock (e.g. Redis SET PX NX) to deduplicate cluster-wide alerts across replicas */
  distributedLock?: AlertCooldownLock;
  fetcher?: typeof fetch;
  /** Optional clock override for deterministic tests */
  now?: () => number;
}

/**
 * Deduplicating alert dispatcher that always logs structured alert transitions
 * and optionally sends signed Feishu Bot webhook notifications.
 */
export class AlertDispatcher {
  private readonly logger: StructuredLogger;
  private readonly feishuWebhookUrl?: string;
  private readonly feishuWebhookSecret?: string;
  private readonly cooldownMs: number;
  private readonly minConsecutiveByCode: Record<string, number>;
  private distributedLock?: AlertCooldownLock;
  private readonly fetcher: typeof fetch;
  private readonly nowFn: () => number;
  private readonly lastSentAt = new Map<string, number>();
  private readonly lastSentSeverity = new Map<string, AlertSeverity>();
  private readonly activeFingerprints = new Map<string, OpsAlert>();
  private readonly notifiedActive = new Set<string>();
  private readonly consecutiveHits = new Map<string, number>();

  constructor(options: AlertDispatcherOptions) {
    this.logger = options.logger;
    this.feishuWebhookUrl = options.feishuWebhookUrl?.trim() || undefined;
    this.feishuWebhookSecret = options.feishuWebhookSecret?.trim() || undefined;
    this.cooldownMs =
      options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)
        ? Math.max(0, options.cooldownMs)
        : 5 * 60_000;
    this.minConsecutiveByCode = options.minConsecutiveByCode
      ? { ...options.minConsecutiveByCode }
      : { ...DEFAULT_ALERT_MIN_CONSECUTIVE_BY_CODE };
    this.distributedLock = options.distributedLock;
    this.fetcher = options.fetcher ?? fetch;
    this.nowFn = options.now ?? (() => Date.now());
  }

  setDistributedLock(lock: AlertCooldownLock | undefined): void {
    this.distributedLock = lock;
  }

  private async tryClaimDistributedDispatch(
    kind: 'fire' | 'resolve',
    fingerprint: string,
    severity?: AlertSeverity
  ): Promise<boolean> {
    if (!this.distributedLock || !isClusterWideAlertFingerprint(fingerprint)) {
      return true;
    }
    const ttlMs =
      kind === 'fire'
        ? Math.max(5_000, this.cooldownMs)
        : Math.max(5_000, Math.min(this.cooldownMs || 60_000, 60_000));
    const lockKey = kind === 'fire' ? `fire:${fingerprint}:${severity ?? 'warning'}` : `resolve:${fingerprint}`;
    try {
      return await this.distributedLock.claimAlertCooldown(lockKey, ttlMs);
    } catch {
      // Fail open on Redis errors so outages are never silently dropped
      return true;
    }
  }

  private getRequiredConsecutiveHits(alert: OpsAlert): number {
    const configured = this.minConsecutiveByCode[alert.code];
    if (configured === undefined || !Number.isFinite(configured)) return 1;
    return Math.max(1, Math.floor(configured));
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.feishuWebhookUrl);
  }

  getActiveAlerts(): OpsAlert[] {
    return Array.from(this.activeFingerprints.values());
  }

  async notify(alerts: OpsAlert[]): Promise<{ sent: number; resolved: number }> {
    const now = this.nowFn();
    const observedSet = new Set<string>();
    const confirmedSet = new Set<string>();
    const toSend: OpsAlert[] = [];

    for (const alert of alerts) {
      const fp = alert.fingerprint;
      if (observedSet.has(fp)) continue;
      observedSet.add(fp);

      const hits = (this.consecutiveHits.get(fp) ?? 0) + 1;
      this.consecutiveHits.set(fp, hits);

      const alreadyActive = this.activeFingerprints.has(fp);
      const requiredHits = this.getRequiredConsecutiveHits(alert);
      if (!alreadyActive && hits < requiredHits) {
        const pendingLogFields = {
          alert_code: alert.code,
          alert_fingerprint: fp,
          alert_severity: alert.severity,
          project_id: alert.project_id,
          metric_value: alert.metric_value,
          threshold: alert.threshold,
          consecutive_hits: hits,
          required_hits: requiredHits,
        };
        if (alert.code === 'DEPENDENCY_UNHEALTHY') {
          this.logger.warn(
            `ALERT_PENDING: ${alert.title} (${hits}/${requiredHits}) — ${alert.message}`,
            pendingLogFields
          );
        } else {
          this.logger.debug(
            `ALERT_PENDING: ${alert.title} (${hits}/${requiredHits})`,
            pendingLogFields
          );
        }
        continue;
      }

      confirmedSet.add(fp);
      const prevNotifiedSeverity = this.lastSentSeverity.get(fp);
      const hasLastSent = this.lastSentAt.has(fp);
      const lastSent = this.lastSentAt.get(fp) ?? 0;
      const severityEscalated = prevNotifiedSeverity === 'warning' && alert.severity === 'critical';
      const cooldownElapsed = !hasLastSent || now - lastSent >= this.cooldownMs;

      this.activeFingerprints.set(fp, alert);

      // Enforce cooldown even across resolve/re-fire flapping (unless severity escalates)
      if (severityEscalated || cooldownElapsed) {
        this.lastSentAt.set(fp, now);
        this.lastSentSeverity.set(fp, alert.severity);
        this.notifiedActive.add(fp);
        const wonClusterDispatch = await this.tryClaimDistributedDispatch(
          'fire',
          fp,
          alert.severity
        );
        if (!wonClusterDispatch) {
          this.logger.debug(`ALERT_DEDUPED_BY_CLUSTER: ${alert.title}`, {
            alert_code: alert.code,
            alert_fingerprint: fp,
            alert_severity: alert.severity,
          });
          continue;
        }
        toSend.push(alert);
        const logFields = {
          alert_code: alert.code,
          alert_fingerprint: fp,
          alert_severity: alert.severity,
          project_id: alert.project_id,
          metric_value: alert.metric_value,
          threshold: alert.threshold,
          hint: alert.hint,
        };
        if (alert.severity === 'critical') {
          this.logger.error(`ALERT_FIRING: ${alert.title} — ${alert.message}`, logFields);
        } else {
          this.logger.warn(`ALERT_FIRING: ${alert.title} — ${alert.message}`, logFields);
        }
      }
    }

    for (const fp of Array.from(this.consecutiveHits.keys())) {
      if (!observedSet.has(fp)) {
        this.consecutiveHits.delete(fp);
      }
    }

    const resolvedAlerts: OpsAlert[] = [];
    for (const [fp, prev] of Array.from(this.activeFingerprints.entries())) {
      if (!confirmedSet.has(fp)) {
        this.activeFingerprints.delete(fp);
        // Only send a RESOLVED notification if a matching FIRING alert was actually dispatched
        if (this.notifiedActive.delete(fp)) {
          const wonResolveDispatch = await this.tryClaimDistributedDispatch('resolve', fp);
          if (!wonResolveDispatch) continue;
          resolvedAlerts.push(prev);
          this.logger.info(`ALERT_RESOLVED: ${prev.title}`, {
            alert_code: prev.code,
            alert_fingerprint: fp,
            project_id: prev.project_id,
          });
        }
      }
    }

    if (this.feishuWebhookUrl && (toSend.length > 0 || resolvedAlerts.length > 0)) {
      await this.sendFeishuNotification(toSend, resolvedAlerts);
    }

    return { sent: toSend.length, resolved: resolvedAlerts.length };
  }

  async emitImmediate(alert: Omit<OpsAlert, 'detected_at'>): Promise<void> {
    const now = this.nowFn();
    const full: OpsAlert = { ...alert, detected_at: new Date(now).toISOString() };
    const hasLastSent = this.lastSentAt.has(full.fingerprint);
    const lastSent = this.lastSentAt.get(full.fingerprint) ?? 0;
    if (hasLastSent && now - lastSent < this.cooldownMs) return;

    this.lastSentAt.set(full.fingerprint, now);
    this.lastSentSeverity.set(full.fingerprint, full.severity);
    this.activeFingerprints.set(full.fingerprint, full);
    this.notifiedActive.add(full.fingerprint);

    const wonClusterDispatch = await this.tryClaimDistributedDispatch(
      'fire',
      full.fingerprint,
      full.severity
    );
    if (!wonClusterDispatch) {
      this.logger.debug(`ALERT_DEDUPED_BY_CLUSTER: ${full.title}`, {
        alert_code: full.code,
        alert_fingerprint: full.fingerprint,
        alert_severity: full.severity,
      });
      return;
    }

    const logFields = {
      alert_code: full.code,
      alert_fingerprint: full.fingerprint,
      alert_severity: full.severity,
      project_id: full.project_id,
      metric_value: full.metric_value,
      threshold: full.threshold,
      hint: full.hint,
    };
    if (full.severity === 'critical') {
      this.logger.error(`ALERT_FIRING: ${full.title} — ${full.message}`, logFields);
    } else {
      this.logger.warn(`ALERT_FIRING: ${full.title} — ${full.message}`, logFields);
    }

    if (this.feishuWebhookUrl) {
      await this.sendFeishuNotification([full], []);
    }
  }

  /**
   * Sends a stateless one-shot event alert (e.g. a completed AI Security Agent verdict)
   * without adding it to `activeFingerprints` / `notifiedActive`, so periodic infra health
   * sweeps calling `notify(opsAlerts)` will never emit a spurious `ALERT_RESOLVED` afterwards.
   */
  async sendOneShotAlert(
    alert: Omit<OpsAlert, 'detected_at'> & { detected_at?: string }
  ): Promise<boolean> {
    const now = this.nowFn();
    const full: OpsAlert = {
      ...alert,
      detected_at: alert.detected_at ?? new Date(now).toISOString(),
    };
    const hasLastSent = this.lastSentAt.has(full.fingerprint);
    const lastSent = this.lastSentAt.get(full.fingerprint) ?? 0;
    if (hasLastSent && now - lastSent < this.cooldownMs) return false;

    this.lastSentAt.set(full.fingerprint, now);
    this.lastSentSeverity.set(full.fingerprint, full.severity);

    const wonClusterDispatch = await this.tryClaimDistributedDispatch(
      'fire',
      full.fingerprint,
      full.severity
    );
    if (!wonClusterDispatch) {
      this.logger.debug(`ALERT_DEDUPED_BY_CLUSTER: ${full.title}`, {
        alert_code: full.code,
        alert_fingerprint: full.fingerprint,
        alert_severity: full.severity,
      });
      return false;
    }

    const logFields = {
      alert_code: full.code,
      alert_fingerprint: full.fingerprint,
      alert_severity: full.severity,
      project_id: full.project_id,
      metric_value: full.metric_value,
      threshold: full.threshold,
      hint: full.hint,
    };
    if (full.severity === 'critical') {
      this.logger.error(`ALERT_FIRING: ${full.title} — ${full.message}`, logFields);
    } else {
      this.logger.warn(`ALERT_FIRING: ${full.title} — ${full.message}`, logFields);
    }

    if (this.feishuWebhookUrl) {
      await this.sendFeishuNotification([full], []);
    }
    return true;
  }

  private buildFeishuSign(timestampSec: string): string | undefined {
    if (!this.feishuWebhookSecret) return undefined;
    const stringToSign = `${timestampSec}\n${this.feishuWebhookSecret}`;
    return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
  }

  private async sendFeishuNotification(firing: OpsAlert[], resolved: OpsAlert[]): Promise<void> {
    if (!this.feishuWebhookUrl) return;

    const timestamp = String(Math.floor(Date.now() / 1000));
    const sign = this.buildFeishuSign(timestamp);
    const body: Record<string, unknown> = {
      msg_type: 'interactive',
      card: buildFeishuAlertCard(firing, resolved),
      ...(sign ? { timestamp, sign } : {}),
    };

    try {
      const res = await this.fetcher(this.feishuWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        this.logger.warn('Feishu alert webhook returned non-2xx status', { status: res.status });
        return;
      }
      // Feishu bot webhooks often return HTTP 200 with `{ code: <non-zero>, msg: "..." }` on sign/token errors
      const rawText = await res.text().catch(() => '');
      if (rawText) {
        try {
          const parsed = JSON.parse(rawText) as {
            code?: number;
            StatusCode?: number;
            msg?: string;
            StatusMessage?: string;
          };
          const code = parsed.code ?? parsed.StatusCode ?? 0;
          if (code !== 0) {
            this.logger.warn('Feishu alert webhook rejected payload', {
              feishu_code: code,
              feishu_msg: parsed.msg ?? parsed.StatusMessage ?? 'unknown',
            });
          }
        } catch {
          // Non-JSON 200 body; ignore
        }
      }
    } catch (err) {
      this.logger.warn('Failed to send Feishu alert webhook', { err });
    }
  }
}

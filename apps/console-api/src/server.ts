import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import {
  createStorageFromEnv,
  evaluateOperationalAlerts,
  startProjectAlertScheduler,
  type ProjectAlertSchedulerHandle,
  type ProjectMetricsSignal,
} from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from './app.js';
import { parseAuthOptionsFromEnv } from './auth.js';
import {
  resolveSecurityAgentConfigFromEnv,
  SecurityInvestigationAgent,
  startSecurityAgentScheduler,
  type SecurityAgentSchedulerHandle,
} from './security-agent.js';
import { OpsAnalystAgent, resolveOpsAgentConfigFromEnv } from './ops-agent.js';
import { resolveFeishuBotConfigFromEnv } from './feishu-bot.js';

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const unifiedMode = process.env.UNIFIED_MODE !== '0';
  const enableDemoApi = process.env.ENABLE_DEMO_API === '1';

  const authOptions = parseAuthOptionsFromEnv(process.env);
  const storage = await createStorageFromEnv({
    SERVICE_NAME: unifiedMode ? 'prooftrace-unified' : 'console-api',
    ...process.env,
  });
  const logger = storage.logger.child('console-api');
  const rootApp = new Hono();

  let draining = false;
  let invalidateProjectCache: ((apiKey?: string, projectId?: string) => void) | undefined;
  let setGatewayDraining: ((val: boolean) => void) | undefined;
  let getGatewayAlertSignals: (() => ProjectMetricsSignal[]) | undefined;
  let flushGatewayWork: (() => Promise<void>) | undefined;

  if (unifiedMode) {
    const asyncReplayPersist =
      process.env.REPLAY_ASYNC_PERSIST !== '0' && process.env.DEPLOY_MODE !== 'serverless';
    const gateway = createIngestGatewayApp({
      storage,
      disableHealthRoutes: true,
      asyncReplayPersist,
    });
    invalidateProjectCache = gateway.invalidateProjectCache;
    setGatewayDraining = gateway.setDraining;
    getGatewayAlertSignals = gateway.getProjectAlertSignals;
    flushGatewayWork = gateway.flushPendingWork;
    rootApp.route('/', gateway.app);
  }
  const securityAgentConfig = resolveSecurityAgentConfigFromEnv(process.env);
  const securityAgent = new SecurityInvestigationAgent(storage, securityAgentConfig);
  const opsAgentConfig = resolveOpsAgentConfigFromEnv(process.env);
  const opsAgent = new OpsAnalystAgent(storage, opsAgentConfig);
  const feishuBotConfig = resolveFeishuBotConfigFromEnv(process.env);

  const consoleApp = createConsoleApiApp({
    storage,
    enableDemoApi,
    auth: authOptions,
    onProjectMutated: invalidateProjectCache,
    getGatewayAlertSignals,
    isDraining: () => draining,
    disableMetricsRoute: unifiedMode,
    securityAgent,
    opsAgent,
    feishuBotConfig,
  });
  rootApp.route('/', consoleApp);

  // Optional proactive background alert monitor (enabled automatically when Feishu webhook or ALERT_MONITOR_ENABLED=1 is set)
  let alertTimer: ReturnType<typeof setInterval> | null = null;
  const monitorEnabled =
    process.env.ALERT_MONITOR_ENABLED === '1' || storage.alerts.isWebhookConfigured();
  if (monitorEnabled) {
    const parsedAlertInterval = Number(process.env.ALERT_CHECK_INTERVAL_MS ?? 60_000);
    const intervalMs = Number.isFinite(parsedAlertInterval)
      ? Math.max(15_000, parsedAlertInterval)
      : 60_000;
    alertTimer = setInterval(() => {
      void (async () => {
        try {
          const queueHealthPromise = storage.redisQueue
            ? storage.redisQueue.getQueueHealth().catch(() => null)
            : storage.queue.getQueueHealth
              ? storage.queue.getQueueHealth().catch(() => null)
              : Promise.resolve(null);
          const [depHealth, queueHealth, engineDiag] = await Promise.all([
            storage.checkHealth(),
            queueHealthPromise,
            storage.analytics.getEngineDiagnostics
              ? storage.analytics.getEngineDiagnostics().catch(() => null)
              : Promise.resolve(null),
          ]);
          const sigMap = new Map<string, ProjectMetricsSignal>();
          for (const s of getGatewayAlertSignals?.() ?? []) {
            sigMap.set(s.project_id, { ...s });
          }
          const truncWindow = storage.metrics.windowedCounter('analytics_truncated', 15 * 60_000, 60_000);
          for (const [pid, count] of truncWindow.entries()) {
            if (!pid || count <= 0) continue;
            const prev = sigMap.get(pid) ?? {
              project_id: pid,
              rate_limited_total: 0,
              overflow_total: 0,
            };
            prev.truncated_queries_total = (prev.truncated_queries_total ?? 0) + count;
            prev.truncated_window_minutes = 15;
            sigMap.set(pid, prev);
          }
          const alerts = evaluateOperationalAlerts({
            service: unifiedMode ? 'prooftrace-unified' : 'console-api',
            runtime: storage.metrics.getNodeRuntimeSnapshot(),
            dependencies: depHealth.dependencies,
            pgPool: storage.controlPlane.getPoolStats ? storage.controlPlane.getPoolStats() : null,
            queue: queueHealth,
            engine: engineDiag,
            projectSignals: Array.from(sigMap.values()),
          });
          await storage.alerts.notify(alerts);
        } catch (err) {
          logger.warn('Background alert evaluation cycle failed', { err });
        }
      })();
    }, intervalMs);
    alertTimer.unref();
  }

  // Proactive background project stability alert scheduler (enabled by default in long-running server mode)
  let projectAlertScheduler: ProjectAlertSchedulerHandle | null = null;
  const projectAlertSchedulerEnabled =
    process.env.PROJECT_ALERT_SCHEDULER_ENABLED !== '0' &&
    process.env.DEPLOY_MODE !== 'serverless';
  if (projectAlertSchedulerEnabled) {
    const parsedInterval = Number(process.env.PROJECT_ALERT_CHECK_INTERVAL_MS ?? 60_000);
    const projectIntervalMs = Number.isFinite(parsedInterval)
      ? Math.max(15_000, parsedInterval)
      : 60_000;
    projectAlertScheduler = startProjectAlertScheduler({
      analytics: storage.analytics,
      controlPlane: storage.controlPlane,
      intervalMs: projectIntervalMs,
      publicConsoleUrl: authOptions.publicUrl,
      logger: logger.child('project-alerts'),
      metrics: storage.metrics,
    });
  }

  let securityAgentScheduler: SecurityAgentSchedulerHandle | null = null;
  const securityAgentSchedulerEnabled =
    securityAgentConfig.autoInvestigateEnabled && process.env.DEPLOY_MODE !== 'serverless';
  if (securityAgentSchedulerEnabled) {
    securityAgentScheduler = startSecurityAgentScheduler({
      storage,
      agent: securityAgent,
    });
  }

  const hostname = process.env.HOST ?? '::';
  const server = serve({ fetch: rootApp.fetch, port, hostname }, (info) => {
    logger.info('console-api started', {
      hostname,
      port: info.port,
      unified: unifiedMode,
      demo_api: enableDemoApi,
      queue_mode: storage.queue.mode,
      alert_monitor: monitorEnabled,
      project_alert_scheduler: projectAlertSchedulerEnabled,
      security_agent_provider: securityAgentConfig.provider,
      security_agent_model: securityAgentConfig.model || undefined,
      security_agent_scheduler: securityAgentSchedulerEnabled,
      ops_agent_provider: opsAgentConfig.provider,
      ops_agent_model: opsAgentConfig.model || undefined,
      feishu_dm_bot_enabled: feishuBotConfig.enabled,
    });
  });

  let shuttingDown = false;
  const drainDelayMs = Number(
    process.env.SHUTDOWN_DRAIN_DELAY_MS ??
      (process.env.NODE_ENV === 'production' && process.env.DEPLOY_MODE !== 'serverless' ? 3_000 : 0)
  );
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    draining = true;
    setGatewayDraining?.(true);
    if (alertTimer) {
      clearInterval(alertTimer);
      alertTimer = null;
    }
    if (projectAlertScheduler) {
      projectAlertScheduler.stop();
      projectAlertScheduler = null;
    }
    if (securityAgentScheduler) {
      securityAgentScheduler.stop();
      securityAgentScheduler = null;
    }
    logger.info('console-api shutting down gracefully', {
      signal,
      drain_delay_ms: drainDelayMs,
    });

    const forceTimer = setTimeout(() => {
      logger.error('console-api forced shutdown after timeout');
      process.exit(1);
    }, Math.max(10_000, drainDelayMs + 10_000));
    forceTimer.unref();

    if (drainDelayMs > 0) {
      await new Promise((r) => setTimeout(r, drainDelayMs));
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await flushGatewayWork?.();
    await storage.close();
    clearTimeout(forceTimer);
    logger.info('console-api stopped cleanly');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[console-api] fatal startup error:', err);
  process.exit(1);
});

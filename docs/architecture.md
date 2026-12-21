# ProofTrace 系统架构设计

本文档全面阐述 ProofTrace 的总体分层架构、Monorepo 模块边界、存储与数据模型、安全鉴权、稳定性与告警闭环、MCP AI Agent 接口以及多形态生产部署设计。

- 采集协议、限流防御与消费管道细节请参阅 [数据采集与上报链路设计](./collection-design.md)
- 浏览器 SDK、微前端录屏、React/Next.js 适配与 SourceMap CLI 设计请参阅 [SDK 与构建期工具链设计](./sdk-design.md)
- 转化漏斗与用户旅程指标口径请参阅 [漏斗与用户旅程](./behavior-analysis.md)

---

## 1. 设计目标与架构原则

ProofTrace 面向 **百万～千万级日事件**、**秒级准实时可见** 的用户行为分析、前端稳定性治理与视觉级会话回放场景，核心遵循以下五项架构原则：

1. **一套代码，三态部署**：通过环境驱动的存储与队列工厂（`createStorageFromEnv`），同一份代码可在 **本地零依赖（SQLite + LocalFS）**、**Serverless（Vercel + ClickHouse `async_insert` + PostgreSQL + S3/R2）** 与 **高吞吐容器/Kubernetes（ClickHouse + PostgreSQL + Redis Streams + S3/MinIO）** 之间无缝切换。
2. **读写分离与冷热分层**：
   - **高并发时序分析面（ClickHouse）**：承载结构化埋点、错误、网络、性能与回放切片元数据，配合实时物化视图实现亚秒级聚合。
   - **强一致控制面（PostgreSQL）**：承载多用户 SSO 会话、RBAC 权限、项目管理、动态 Schema 注册表、语义目录、Error Issues 分诊状态、SourceMap 索引与告警规则。
   - **冷数据对象面（S3 / Cloudflare R2 / MinIO）**：承载高压缩比的 `rrweb` 录屏 Gzip 切片与隐藏 SourceMap 文件，避免二进制大对象膨胀数据库。
3. **无 Schema 扩展 + 零 UPDATE 身份缝合**：自定义事件通过 `props_str` / `props_num` Typed Map 免迁移扩展；匿名转实名通过 `identity_mappings` + ClickHouse 内存字典 `identity_dict` 查询期动态归并，彻底规避 OLAP 昂贵的 `ALTER UPDATE`。
4. **读时按需重计算，写时极致轻量化**：采集热路径（`/v1/e`、`/v1/r`）不做重 CPU 的 SourceMap VLQ 解析或复杂聚合；SourceMap 符号化在控制台/MCP 查看异常详情时按需触发，并配合两级缓存（进程内 `TraceMap` LRU + DB 帧缓存）复用结果。
5. **多租户纵深防御**：从采集入口的 API Key 前置鉴权、Origin 白名单、三维分布式限流、事件基数防溢出，到查询侧的企业飞书 SSO、项目级 RBAC、Personal API Token Scope 控制及词法级 SQL 沙箱，形成全链路安全边界。

---

## 2. 总体分层架构

```mermaid
flowchart TB
  subgraph Client["端侧采集与构建期工具链"]
    SDK["@prooftrace/sdk-web / sdk-react / sdk-nextjs"]
    CLI["@prooftrace/cli & Vite 插件 (Hidden SourceMaps)"]
  end

  subgraph Ingest["采集接入与异步消费层"]
    GW["ingest-gateway (Hono 5)\n/v1/e · /v1/r · /v1/config"]
    RL["HybridRateLimiter\n(Redis Lua 分布式令牌桶 / 本地降级)"]
    Q["队列抽象层\nRedis Streams (容器/K8s) 或 DirectAsync (Serverless/本地)"]
    WK["ingest-worker\n攒批 2000行/1.5s · 毒丸隔离 · XAUTOCLAIM · DLQ"]
  end

  subgraph Storage["冷热分层存储层 (@prooftrace/storage)"]
    CH[("ClickHouse\nevents · identity_dict · 5x MV\nreplay_chunks_meta")]
    PG[("PostgreSQL\nusers · projects · RBAC\nerror_issues · sourcemaps · alert_rules")]
    S3[("S3 / R2 / MinIO\nreplays/*.json.gz\nsourcemaps/*.map.gz")]
  end

  SQLite[("本地零依赖替代模式\nnode:sqlite + LocalFS (.data)")]

  subgraph Query["查询、治理与 AI 协议层 (console-api)"]
    API["Console REST API (/api/*)"]
    AUTH["AuthService\n飞书 OAuth · HttpOnly Session · CSRF · RBAC · PAT"]
    SYM["SourceMapSymbolicator\n读时符号化 + 24-LRU + DB 帧缓存"]
    ALERT["双层告警调度器\n运维告警 + 项目稳定性 60s 巡检"]
    MCP["MCP Server\nStreamable HTTP (/mcp) · Stdio · SafeSQL 沙箱"]
  end

  subgraph Consumer["展示与消费层"]
    UI["web-console (React 19 + Geist)\n总览 · 停留模块 · 稳定性 · 会话回放 · 漏斗旅程 · Agent 工作台"]
    AGENT["外部 AI Agent (Cursor / Claude / Antigravity)"]
    FEISHU["飞书机器人卡片 / Webhook · Prometheus"]
  end

  SDK -- "POST /v1/e (JSON/Gzip)\nPOST /v1/r (Gzip)\nGET /v1/config" --> GW
  CLI -- "POST /api/projects/:id/releases/:rel/sourcemaps" --> API
  GW --> RL
  GW -- "事件批次" --> Q
  GW -- "回放切片" --> S3
  GW -- "切片索引" --> CH
  Q -- "Redis Streams 模式" --> WK
  Q -. "Direct 模式 (async_insert=1)" .-> CH
  WK --> CH
  WK --> PG

  UI --> API
  AGENT --> MCP
  API --> AUTH
  API --> SYM
  API --> CH
  API --> PG
  API --> S3
  MCP --> CH
  MCP --> PG
  MCP --> SYM
  ALERT --> CH
  ALERT --> PG
  ALERT --> FEISHU

  Storage -. "本地开发降级" .- SQLite
```

---

## 3. Monorepo 模块划分与依赖拓扑

仓库采用 pnpm Monorepo 组织，分为基础包（`packages/`）与可部署应用（`apps/`），保持严格的单向依赖：

```mermaid
flowchart LR
  PROTO["@prooftrace/protocol\n类型 · Zod · 脱敏 · 时钟校准 · 路由归一化"]
  STORAGE["@prooftrace/storage\n存储接口 · CH/PG/SQLite/Redis/S3 · 符号化 · 告警 · SafeSQL"]
  SDK_WEB["@prooftrace/sdk-web\n微内核 · 7 大插件 · 传输 · 微前端录屏"]
  SDK_REACT["@prooftrace/sdk-react\nProvider · StrictMode 单例 · Hooks · ErrorBoundary"]
  SDK_NEXT["@prooftrace/sdk-nextjs\nwithProofTrace 反代 · App Router · Server SDK"]
  CLI["@prooftrace/cli\nSourceMap CLI & Vite 插件"]
  TOKENS["@prooftrace/design-tokens\nVercel Geist 主题与基础变量"]

  GW["apps/ingest-gateway"]
  WK["apps/ingest-worker"]
  CAPI["apps/console-api"]
  WUI["apps/web-console"]
  DEMO["apps/demo-site"]

  PROTO --> STORAGE
  PROTO --> SDK_WEB
  PROTO --> SDK_NEXT
  SDK_WEB --> SDK_REACT
  SDK_REACT --> SDK_NEXT

  PROTO --> GW
  STORAGE --> GW
  PROTO --> WK
  STORAGE --> WK
  PROTO --> CAPI
  STORAGE --> CAPI
  GW --> CAPI

  PROTO --> WUI
  TOKENS --> WUI
  SDK_WEB --> DEMO
  TOKENS --> DEMO
```

| 模块路径 | 包名 / 应用 | 核心职责 |
| --- | --- | --- |
| `packages/protocol` | `@prooftrace/protocol` | 前后端共享的 TypeScript 契约、Zod 校验 Schema、URL/属性/IP 隐私脱敏、时钟漂移校准、多 Tab 活跃区间合并、API 路由归一化与 Core Web Vitals 评级阈值 |
| `packages/storage` | `@prooftrace/storage` | 存储接口定义（`AnalyticsStore`、`ControlPlaneStore`、`ReplayBlobStore`、`IngestQueueAdapter`）、ClickHouse / PostgreSQL / SQLite / Redis Streams / S3 / LocalFS 适配器、环境工厂 `createStorageFromEnv`、按需 `SourceMapSymbolicator`、项目稳定性告警评估与调度、`safe-sql` 只读沙箱与结构化日志/Prometheus 指标 |
| `packages/sdk-web` | `@prooftrace/sdk-web` | 零框架依赖浏览器 SDK：微内核 + 7 大内置插件、离线重试传输层、`rrweb` 环形缓冲与微前端跨 Realm / Host Bridge 录屏 |
| `packages/sdk-react` | `@prooftrace/sdk-react` | React 18/19 封装：StrictMode/HMR 安全单例、强类型 Hooks 工厂、曝光去重、`data-pt-event` 声明式埋点、ErrorBoundary 与 React 19 根错误回调 |
| `packages/sdk-nextjs` | `@prooftrace/sdk-nextjs` | Next.js 全栈封装：`withProofTrace` 同源反代、不破坏 SSG/ISR 的动态路由归一化、零 DOM 服务端 `ServerTracker` 与 `instrumentation.ts` 接入 |
| `packages/cli` | `@prooftrace/cli` | Hidden SourceMap 扫描、Gzip 压缩并发上传、`.map` 清理工具与 Vite `debugId` 注入插件（`@prooftrace/cli/vite`） |
| `packages/design-tokens` | `@prooftrace/design-tokens` | 基于 Vercel Geist Design System 的明暗双主题 CSS 变量、语义状态色与控件规范 |
| `apps/ingest-gateway` | `@prooftrace/ingest-gateway` | 高并发采集网关（`/v1/e`、`/v1/r`、`/v1/config`、`/healthz`、`/readyz`、`/metrics`），支持独立部署或挂载至 Unified 进程 |
| `apps/ingest-worker` | `@prooftrace/ingest-worker` | Redis Streams 异步批量消费者，负责攒批写入 ClickHouse、同步控制面 Schema/Error Issues、PEL 故障恢复与死信队列管理 |
| `apps/console-api` | `@prooftrace/console-api` | 控制台查询与管理 API、飞书 SSO 与 RBAC 鉴权、回放流聚合、SourceMap 符号化、项目告警巡检调度器、Streamable HTTP & Stdio MCP Server |
| `apps/web-console` | `@prooftrace/web-console` | React 19 + Vite 8 控制台 SPA：支持总览、停留与模块耗时、稳定性（Error Issues / API Health / Web Vitals & 挫败信号）、会话列表与 `rrweb-player` 时间轴联动回放、转化漏斗与用户旅程、内置 Agent 工作台、项目管理与接入指南 |
| `apps/demo-site` | `@prooftrace/demo-site` | CloudShop 交互式演示应用，内置套餐选择、模拟 502 支付故障、慢接口与登录绑定流程，用于零依赖本地端到端验收 |

---

## 4. 存储与数据模型设计

### 4.1 统一存储抽象与三态组合

`packages/storage/src/factory.ts` 通过环境变量自动装配四个正交维度：

| 部署形态 | `DEPLOY_MODE` | `STORAGE_DRIVER` | `QUEUE_DRIVER` | `BLOB_DRIVER` | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| **本地零依赖（默认）** | `container` | `sqlite`（Node 内置 `node:sqlite`） | `direct` | `local`（`.data/replays`） | 本地开发、单机体验、CI 快速单测 |
| **Serverless（Vercel）** | `serverless` | `clickhouse` + `DATABASE_URL` (PG) | `direct`（开启 `async_insert=1`） | `s3`（R2 / S3） | 零运维弹性部署、中小到中大规模流量 |
| **生产容器 / Kubernetes** | `container` | `clickhouse` + `DATABASE_URL` (PG) | `redis`（Redis Streams + Worker） | `s3`（S3 / R2 / MinIO） | 百万～千万级日事件、高并发削峰填谷、多副本水平扩容 |

> **关键设计**：在 ClickHouse + Serverless 模式下，`DirectAsyncQueueAdapter` 自动开启 ClickHouse 服务端 `async_insert=1`（`asyncInsertBusyTimeoutMs=2000`），由 ClickHouse 服务端完成微批合并，免去额外维护消息队列；在容器/K8s 模式下，`RedisStreamQueueAdapter` 将网关响应与 ClickHouse 写入彻底解耦（网关 `XADD` 延迟 < 2ms），由 `ingest-worker` 以 `2000 rows / 1.5s` 同步批量写入 ClickHouse，避免小分片（Too many parts）问题。

### 4.2 分析面数据模型（ClickHouse）

定义位于 [`packages/storage/src/migrations/clickhouse.sql`](../packages/storage/src/migrations/clickhouse.sql)：

1. **核心明细表 `events`（`MergeTree`）**
   - **分区键**：`PARTITION BY toYYYYMM(event_time)`，TTL 默认 180 天。
   - **主键排序键**：`ORDER BY (project_id, event_type, event_name, toStartOfHour(event_time), session_id, client_ts, seq_id)`，兼顾多租户前缀裁剪、按事件类型/名称的漏斗与趋势分析、按小时的时间范围过滤，以及会话时间轴顺序读取。
   - **二级跳数索引**：针对高频点查字段建立 4 个 `bloom_filter(0.01)` 索引（`session_id`、`anonymous_id`、`user_id`、`trace_id`），支持按会话/用户/后端 Trace ID 毫秒级下钻。
   - **无 Schema 扩展列**：`props_str Map(String, String)` 与 `props_num Map(String, Float64)` 承载所有业务自定义属性与插件扩展属性，无需 `ALTER TABLE`。
2. **零 UPDATE 身份映射表与内存字典**
   - `identity_mappings`（`ReplacingMergeTree(updated_at)`，`ORDER BY (project_id, anonymous_id)`，TTL 365 天）。
   - `identity_dict`（`COMPLEX_KEY_HASHED()` 布局，`LIFETIME(MIN 5 MAX 30)`）：查询期通过 `coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)` 实时将登录前的匿名事件与登录后的实名事件缝合为同一 `resolved_actor_id`。
3. **回放切片索引表 `replay_chunks_meta`（`ReplacingMergeTree(created_at)`）**
   - 记录 `(project_id, session_id, tab_id, chunk_index, start_client_ts, end_client_ts, has_full_snapshot, events_count, byte_size, object_key)`，TTL 30 天。
   - 按 `tab_id` 隔离避免同一用户在多标签页同时操作导致 `rrweb` DOM 增量树错乱；`has_full_snapshot` 标记用于时间轴 Seek 时快速倒查最近关键帧。
4. **五大实时物化视图（`AggregatingMergeTree`）**
   - `sessions_agg`（`sessions_agg_mv`）：按 `(project_id, session_date, session_id)` 实时维护起止时间、首尾路径（`argMin/argMax`）、PV/自定义事件/JS 错误/API 错误计数、总活跃时长与触发事件集合（`groupUniqArray(100)`）。
   - `module_hourly_agg`（`module_hourly_agg_mv`）：按小时 × 品牌 × `module_group / module_key / sub_module` 聚合访问次数、活跃时长、写操作及失败数、AI 工具调用数与错误数。
   - `error_issues_hourly_agg`（`error_issues_hourly_agg_mv`）：按小时 × `error_fingerprint` × 版本/品牌/运行模式/模块实时聚合发生次数、受影响用户数（`uniqState` 结合 `identity_dict`）与受影响会话数。
   - `api_hourly_agg`（`api_hourly_agg_mv`）：按小时 × 维度 × `method` × `api_route` 实时聚合逆概率加权请求数（`weighted_requests`）、4xx/5xx/网络故障/HTTP 200 业务错误/慢请求计数，以及 `quantilesTDigestState(0.5, 0.9, 0.95, 0.99)` 延迟分位数草图。
   - `vitals_hourly_agg`（`vitals_hourly_agg_mv`）：按小时 × `metric_name`（LCP/INP/CLS/FCP/TTFB）× 维度聚合 Good/Needs-Improvement/Poor 占比与 `quantilesTDigestState(0.5, 0.75, 0.9, 0.95)` 分位数。

### 4.3 控制面数据模型（PostgreSQL）

定义位于 [`packages/storage/src/migrations/postgres.sql`](../packages/storage/src/migrations/postgres.sql)，划分为三个子域：

- **身份与权限**：`users`（绑定 `provider + subject + tenant_key` 唯一键）、`user_sessions`（仅存 SHA-256 摘要 + `csrf_token`）、`login_states`（OAuth 一次性 State + 浏览器绑定摘要）、`user_api_tokens`（`pt_pat_*` 摘要 + `scopes` 数组 + 过期/吊销时间）。
- **多环境项目与语义治理**：`projects`（`environment`、`visibility`、`public_api_key`、`allowed_origins`、`replay_mode`、`replay_sample_rate`、`rate_limit_qps`、`retention_days`、`trace_url_template`）、`project_members`、`project_invites`（邀请链接 Token 摘要 + 次数/过期限制）、`event_schema_registry`（动态发现的事件与属性元数据）、`project_semantic_catalogs`（JSONB 存储模块树、Route Spec 摘要与指标口径）。
- **稳定性分诊、符号化与项目告警**：`error_issues`（`open / resolved / ignored / regressed` 状态机、负责人、解决版本、忽略截止时间与备注）、`release_sourcemaps`（按 `project_id + release_version + url_path` 与 `debug_id` 建索引）、`symbolicated_frames_cache`（持久化已还原的堆栈帧与源码上下文）、`project_alert_rules` 与 `project_alert_events`（规则配置、冷却时间戳与推送审计记录）。

### 4.4 对象存储 Key 规划（S3 / R2 / MinIO / LocalFS）

- **Session Replay 切片**：`replays/{project_id}/{YYYY-MM-DD}/{session_id}/{tab_id}_{chunk_index}_{start_client_ts}.json.gz`（天然支持按桶生命周期策略自动过期清理）。
- **Hidden SourceMap 产物**：`sourcemaps/{project_id}/{release_version}/{sha256}.map.gz`（按内容 SHA-256 去重，支持删除单个 Release 时级联清理对象与帧缓存）。

---

## 5. 安全、鉴权与多租户隔离设计

### 5.1 认证模式与企业飞书 SSO

`AuthService`（[`apps/console-api/src/auth.ts`](../apps/console-api/src/auth.ts)）支持三种运行模式：

1. **本地开发免登录模式**：未配置任何鉴权变量且非生产运行时，返回 `open_local` 管理员主体，开箱即用。
2. **生产 Fail-Closed 保护**：在 `NODE_ENV=production` 或 `VERCEL=1` 环境下，若未配置飞书 SSO 或 `PROOFTRACE_LOCAL_ADMIN_TOKEN`，且未显式声明 `ALLOW_INSECURE_OPEN_AUTH=1`，进程直接拒绝启动，杜绝生产误裸奔。
3. **企业飞书 OAuth 2.0 登录流程**：
   - `/api/auth/feishu` 生成 32 字节随机 `state` 与 `browserToken`，将二者 SHA-256 摘要写入 `login_states`（5 分钟 TTL）并下发 `HttpOnly` Cookie `pt_login`。
   - 回调 `/api/auth/feishu/callback` 原子消费并删除一次性 `login_states`（校验 `state` 与 `pt_login` 配对防 CSRF/重放），换取用户信息后强制校验 `tenant_key === PROOFTRACE_FEISHU_TENANT_KEY` 锁定企业租户。
   - 签发 8 小时 `HttpOnly + SameSite=Lax`（HTTPS 自动加 `Secure`）会话 Cookie `pt_session`；数据库仅存 Token SHA-256 摘要。
   - 所有浏览器 Cookie 态的写请求（非 `GET/HEAD/OPTIONS`）强制校验 `Origin` 白名单与常量时间比对 `X-CSRF-Token` 请求头。
4. **个人 API Token（`pt_pat_*`）**：支持为 CLI SourceMap 上传与外部 AI Agent MCP 签发带有效期、可单独吊销、按 `read / write / admin` Scope 隔离的 Bearer Token；权限自动与签发者的 Project 访问权限对齐。

### 5.2 项目级 RBAC 权限矩阵

每个 Project 拥有独立的 `visibility`（默认 `private`，可设为 `team`）与显式成员列表，有效角色按 `owner > admin > editor > viewer` 计算：

| 操作 | `viewer`（含 `team` 项目默认成员） | `editor` | `owner` / 平台 `admin` |
| --- | :---: | :---: | :---: |
| 查看概览、会话、回放、漏斗、稳定性、MCP 只读工具 | ✅ | ✅ | ✅ |
| 查看完整上报 `public_api_key` | ❌（脱敏掩码展示） | ✅ | ✅ |
| 修改项目配置、回放采样、告警规则、上传 SourceMap、分诊 Issue、同步 Catalog | ❌ | ✅ | ✅ |
| 轮换上报 Key、管理成员与邀请链接、删除项目、执行 GDPR 用户数据清除 | ❌ | ❌ | ✅ |

> 当项目配置或上报 Key 发生变更时，`console-api` 通过 `onProjectMutated` 回调即时失效 Unified 模式下 `ingest-gateway` 的项目缓存；独立微服务部署下网关缓存最长 30 秒自动刷新。

### 5.3 AI Agent 只读 SQL 沙箱（`safe-sql.ts`）

`run_readonly_sql` 工具（[`packages/storage/src/safe-sql.ts`](../packages/storage/src/safe-sql.ts)）面向开放式数据分析需求，在执行前进行严格的词法与语法级改写：

1. **方言感知词法分析**：按 ClickHouse / SQLite 转义规则剥离注释（拒绝嵌套 `/*` 与多语句 `;`），防词法解析差分化绕过。
2. **强白名单与黑名单**：仅允许 `SELECT` / `WITH` 开头；拦截所有写/DDL/系统关键字（`INSERT`、`UPDATE`、`DELETE`、`SYSTEM`、`SETTINGS`、`FORMAT`、`RECURSIVE` 等）与表值/外联函数（`url`、`s3`、`remote`、`file`、`dictionary`、`dictGet*`、`sqlite_*` 等）；禁止 `schema.table` 跨库引用。
3. **词法级 CTE 作用域防 Shadowing**：追踪括号层级与 CTE 激活点，禁止 CTE 名称遮蔽物理表或系统控制面表（如 `projects`、`users`、`user_api_tokens`）。
4. **物理表强制租户重写**：仅放行白名单分析表（ClickHouse：`events`、`identity_mappings`、`replay_chunks_meta`、`sessions_agg`、`module_hourly_agg`；SQLite 前三张），并将每个物理表引用自动改写为 `(SELECT * FROM <table> WHERE project_id = '<escaped>')`，外层再包裹 `LIMIT`（最大 500 行），同时配合 ClickHouse 查询级超时（15s）、最大扫描行数（2000 万）与内存上限（2GB）兜底。

---

## 6. 稳定性治理、按需符号化与双层告警架构

### 6.1 读时按需 SourceMap 符号化（`SourceMapSymbolicator`）

为避免大型 `.map` 文件（单个可达数十 MB）拖垮采集热路径，ProofTrace 将符号化严格放在**读路径**（查看 Issue 详情或调用 `triage_error_issues` MCP 工具时）：

```mermaid
flowchart LR
  Frame["压缩态堆栈帧\n(file, line, col, debugId?)"] --> Hash["SHA-256 帧哈希"]
  Hash --> L2{"查 DB\nsymbolicated_frames_cache"}
  L2 -- "命中" --> Out["返回源码路径、函数名\n行号与前后 5 行上下文"]
  L2 -- "未命中" --> Match["按 debug_id 优先\n或 (release, url_path) 匹配\nrelease_sourcemaps"]
  Match --> L1{"查进程内\nTraceMap LRU (上限 24)"}
  L1 -- "未命中" --> S3["拉取 .map.gz\n限 80MB 解压构建 TraceMap"]
  S3 --> Resolve["originalPositionFor\n(EXACT -> LEAST_UPPER_BOUND)"]
  L1 -- "命中" --> Resolve
  Resolve --> Persist["写回 DB 帧缓存"] --> Out
```

- **精准匹配优先级**：优先使用 `@prooftrace/cli/vite` 注入并由 `ErrorPlugin` 采集的 `debugId` 精确匹配，次之使用 `(project_id, release_version, normalized_url_path)` 匹配，确保即使 CDN 域名变更或相同版本号重建也能准确还原。
- **Zip-Bomb 防护**：上传阶段限制压缩包 ≤ 25 MB，解析解压阶段硬限制 ≤ 80 MB。

### 6.2 基础设施运维告警 + 项目业务稳定性告警

ProofTrace 内置两套职责清晰、互不干扰的告警体系：

| 体系 | 实现位置 | 触发对象与核心规则 | 调度与防抖机制 |
| --- | --- | --- | --- |
| **基础设施运维告警** | `packages/storage/src/observability/alerts.ts`<br>`deploy/observability/prometheus-alerts.yaml` | 面向平台运维：依赖探活失败、Node.js Event Loop P99 阻塞、进程 RSS 逼近上限、Redis Stream Lag / PEL 积压 / DLQ 非空、Worker 连续失败、ClickHouse 活跃分片过多、项目触发 2000 事件基数溢出与频繁 429 | 支持 Prometheus 抓取 `/metrics` + 进程内周期巡检（`ALERT_MONITOR_ENABLED` / `PROOFTRACE_ALERT_FEISHU_WEBHOOK`），内置冷却去重 |
| **项目业务稳定性告警** | `packages/storage/src/project-alerts.ts` | 面向业务研发，按项目独立配置 4 类规则：<br>• `error_regression`（已解决错误回归）<br>• `error_spike`（窗口内活跃错误激增）<br>• `api_degradation`（接口异常率或 P95 劣化）<br>• `vitals_regression`（LCP / INP P75 或 Poor 占比退化） | 长驻服务默认开启 `startProjectAlertScheduler`（`PROJECT_ALERT_SCHEDULER_ENABLED`，默认每 60s 巡检）；通过数据库原子条件更新 `claimProjectAlertRuleTrigger` 抢占冷却窗口，**原生多副本安全不重发**；支持推送带控制台深链的飞书交互卡片或通用 JSON Webhook，并留存 `project_alert_events` 审计日志 |

---

## 7. AI Agent 与 MCP 协议架构

`apps/console-api/src/mcp.ts` 实现了完整的 JSON-RPC 2.0 MCP Server，同时提供两种接入协议：

- **Streamable HTTP（`POST /mcp`）**：面向云端/容器部署，复用 `AuthService` 鉴权（支持浏览器 Session 或个人 `pt_pat_*` Bearer Token），自动按调用者权限隔离可访问项目。
- **本地 Stdio（`pnpm run mcp` / `apps/console-api/src/mcp-stdio.ts`）**：面向本地直连 Cursor / Claude Desktop / Antigravity。

共暴露 **9 个结构化工具**，覆盖“理解语义 → 行为效率 → 稳定性排查 → 开放追问”完整闭环：

| 工具名 | 能力域 | 核心用途 |
| --- | --- | --- |
| `get_semantic_catalog` | 语义底座 | 获取项目模块树、Route Spec 摘要、指标公式/口径说明、动态事件 Schema 与可查 SQL 表结构 |
| `get_user_activity_summary` | 用户活跃 | 查询单人或 Top 活跃用户的多 Tab 去重活跃时长、总跨度、按天趋势、写操作与 Top 模块 |
| `get_module_usage_breakdown` | 模块耗时 | 按 `module_group / module_key / sub_module / actor` 统计停留 P50/P90、首写耗时、写错误与 AI 工具耗时 |
| `compare_cohorts` | 队列对比 | 按 `brand / runtime_mode / actor_id / release_version / time_window` 对比两群组效率与错误率差值 |
| `get_behavior_narrative` | 紧凑叙事 | 将单会话或单用户的海量原始事件折叠心跳噪声，生成 Token 高效的时间线叙事与 Replay 跳转偏移量 |
| `triage_error_issues` | 异常分诊 | 按状态/品牌/版本/模块列出错误聚类，或按指纹下钻查看已符号化堆栈、面包屑与回放定位 |
| `get_api_health_report` | API 健康 | 统计归一化路由的加权错误率（4xx/5xx/网络/HTTP 200 业务错）与 P50/P90/P95/P99，支持单接口下钻与 `trace_id` 采样 |
| `get_web_vitals_report` | 体验性能 | 汇总 Core Web Vitals（LCP/INP/CLS/FCP/TTFB）、SPA/Wujie 软路由耗时、LoAF 长任务脚本与连点/死点挫败热点 |
| `run_readonly_sql` | 开放查询 | 在 `safe-sql` 租户隔离沙箱内执行任意只读 `SELECT / WITH` 分析查询 |

---

## 8. 多平台部署拓扑与可观测性

### 8.1 Unified 模式 vs 微服务拆分模式

- **Unified 模式（默认 `UNIFIED_MODE=1`）**：`apps/console-api/src/server.ts`（以及 Vercel 入口 `api/index.ts`）将 `ingest-gateway` 与 `console-api` 挂载在同一个 Hono 应用实例中，共享连接池与进程内项目缓存，路由隔离清晰（`/v1/*` 走采集 CORS，`/api/*` 走严格同源/认证校验）。
- **微服务拆分模式（`UNIFIED_MODE=0`，Docker Compose & Kubernetes Helm Chart 默认）**：
  - `ingest-gateway`（端口 `4001`，K8s HPA 2～12 副本）：专职抗突发上报流量，独立扩缩容。
  - `ingest-worker`（指标端口 `4002`，K8s HPA 2～8 副本）：专职消费 Redis Streams 并攒批入 ClickHouse。
  - `console-api`（端口 `4000`，K8s HPA 2～8 副本）：专职服务控制台查询、MCP 与后台 60s 告警巡检。
  - `web-console`（端口 `8080`）：轻量静态托管容器（`deploy/docker/static-server.mjs`），反向代理 `/api/*` 与 `/v1/*`。

### 8.2 优雅停机与可观测性

- **探活与优雅摘流**：所有服务暴露 `/healthz`（存活）与 `/readyz`（就绪，校验存储/队列依赖连通性）。收到 `SIGTERM` / `SIGINT` 后立即置位 `draining=true` 使 `/readyz` 返回 `503`，等待 `SHUTDOWN_DRAIN_DELAY_MS`（生产容器默认 3 秒）让 Ingress/LB 完成摘流后再关闭 HTTP Server 与底层连接池；`ingest-worker` 在退出前主动执行最终一次 `flushPending('shutdown')` 将内存中已积攒的批次落盘并 ACK。
- **全链路请求关联与指标**：网关与 API 自动提取或生成 `X-Request-Id` 与 W3C `traceparent` 注入异步上下文（`AsyncLocalStorage`），输出结构化 JSON 日志，并在 `/metrics`（支持 `METRICS_BEARER_TOKEN` 保护）暴露分阶段耗时直方图（`auth`、`gunzip`、`validate`、`enqueue`、`s3_put`、`ch_replay_meta`、`worker_flush`、`e2e_ingest_lag`）、各维度限流计数、Redis Stream Lag/PEL/DLQ 长度与 Node.js Event Loop P99 延迟。

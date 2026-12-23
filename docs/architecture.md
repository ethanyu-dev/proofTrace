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
   - **高并发时序分析面（ClickHouse）**：承载结构化埋点、错误、网络、性能与回放切片元数据，配合实时**物化视图**（Materialized View，写入数据时自动预计算并持久化的统计表）实现亚秒级聚合。
   - **强一致控制面（PostgreSQL）**：**控制面**（Control Plane，源自云原生架构术语，区别于承载高频埋点流量的分析数据面）负责承载多用户 SSO 会话、RBAC（基于角色的权限控制）、项目管理、动态 Schema 注册表、语义目录、Error Issues 分诊状态、SourceMap 索引与告警规则。
   - **冷数据对象面（S3 / Cloudflare R2 / MinIO）**：承载高压缩比的 `rrweb` 录屏 Gzip 切片与隐藏 SourceMap 文件，避免二进制大对象膨胀数据库。
3. **无 Schema 扩展 + 零 UPDATE 身份缝合**：自定义事件通过 `props_str` / `props_num` Typed Map 免表结构迁移扩展；**身份缝合**（Identity Stitching，将用户登录前的匿名行为与登录后的实名账号归并为同一用户）通过 `identity_mappings` + ClickHouse 内存字典 `identity_dict` 在查询期动态关联，彻底规避 **OLAP**（联机分析处理列式数据库，擅长大批量追加写入但单行修改开销极高）昂贵的 `ALTER UPDATE`。
4. **读时按需重计算，写时极致轻量化**：采集热路径（`/v1/e`、`/v1/r`）不做重 CPU 的 SourceMap VLQ 编码解析或复杂聚合；**SourceMap 符号化**（Symbolication，将线上压缩混淆后的报错堆栈还原为真实源码文件、函数名与行号）仅在控制台/MCP 查看异常详情时按需触发，并配合两级缓存（进程内 `TraceMap` **LRU** 最近最少使用淘汰缓存 + DB 帧缓存）复用结果。
5. **多租户纵深防御**：从采集入口的 API Key 前置鉴权、Origin 白名单、三维分布式限流、事件**基数**防溢出（Cardinality，限制唯一自定义事件名的种类上限以防撑爆索引），到查询侧的企业飞书 SSO、项目级 RBAC、Personal API Token Scope 控制及词法级 SQL 沙箱，形成全链路安全边界。

---

## 2. 总体分层架构

![ProofTrace 总体分层架构](./images/architecture-layers.png)

---

## 3. Monorepo 模块划分与依赖拓扑

仓库采用 pnpm Monorepo 组织，分为基础包（`packages/`）与可部署应用（`apps/`），保持严格的单向依赖：

![ProofTrace Monorepo 模块依赖拓扑](./images/monorepo-dependencies.png)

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
| `apps/ingest-worker` | `@prooftrace/ingest-worker` | Redis Streams 异步批量消费者，负责批处理写入 ClickHouse、同步控制面 Schema/Error Issues、PEL（待确认消息列表）故障恢复与死信队列（DLQ）管理 |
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

> **关键设计**：在 ClickHouse + Serverless 模式下，`DirectAsyncQueueAdapter` 自动开启 ClickHouse 服务端 `async_insert=1`（`asyncInsertBusyTimeoutMs=2000`），由 ClickHouse 服务端完成微批合并（Micro-batching），免去额外维护消息队列；在容器/K8s 模式下，`RedisStreamQueueAdapter` 将网关响应与 ClickHouse 写入彻底解耦（网关 `XADD` 延迟 < 2ms），由 `ingest-worker` 以 `2000 rows / 1.5s` 同步批处理写入 ClickHouse，避免高频单条插入产生过多磁盘小分片（`Too many parts`，ClickHouse 每次写入均生成新数据分片，分片过碎会导致后台合并跟不上而拒绝写入）。

### 4.2 分析面数据模型（ClickHouse）

定义位于 [`packages/storage/src/migrations/clickhouse.sql`](../packages/storage/src/migrations/clickhouse.sql)：

1. **核心明细表 `events`（`MergeTree`）**
   - **分区键**：`PARTITION BY toYYYYMM(event_time)`，TTL 默认 180 天。
   - **主键排序键**：`ORDER BY (project_id, event_type, event_name, toStartOfHour(event_time), session_id, client_ts, seq_id)`，兼顾多租户前缀裁剪、按事件类型/名称的漏斗与趋势分析、按小时的时间范围过滤，以及会话时间轴顺序读取。
   - **二级跳数索引（Data Skipping Index）**：针对高频点查字段建立 4 个 `bloom_filter(0.01)` 布隆过滤器索引（`session_id`、`anonymous_id`、`user_id`、`trace_id`，以极小空间快速判定数据块是否可能包含目标 ID 并跳过无关块），支持按会话/用户/后端 Trace ID 毫秒级下钻。
   - **无 Schema 扩展列**：`props_str Map(String, String)` 与 `props_num Map(String, Float64)` 承载所有业务自定义属性与插件扩展属性，无需 `ALTER TABLE`。
2. **零 UPDATE 身份映射表与内存字典**
   - `identity_mappings`（`ReplacingMergeTree(updated_at)`，`ORDER BY (project_id, anonymous_id)`，TTL 365 天）。
   - `identity_dict`（`COMPLEX_KEY_HASHED()` 布局，`LIFETIME(MIN 5 MAX 30)`）：查询期通过 `coalesce(nullIf(user_id, ''), nullIf(dictGetOrDefault('identity_dict', 'canonical_user_id', (project_id, anonymous_id), ''), ''), anonymous_id)` 实时将登录前的匿名事件与登录后的实名事件缝合为同一 `resolved_actor_id`。
3. **回放切片索引表 `replay_chunks_meta`（`ReplacingMergeTree(created_at)`）**
   - 记录 `(project_id, session_id, tab_id, chunk_index, start_client_ts, end_client_ts, has_full_snapshot, events_count, byte_size, object_key)`，TTL 30 天。
   - 按 `tab_id` 隔离避免同一用户在多标签页同时操作导致 `rrweb` DOM 增量树错乱；`has_full_snapshot` 标记用于时间轴 Seek 时快速倒查最近关键帧。
4. **五大实时物化视图（Materialized View，`AggregatingMergeTree`）**
   - `sessions_agg`（`sessions_agg_mv`）：按 `(project_id, session_date, session_id)` 实时维护起止时间、首尾路径（`argMin/argMax`）、PV/自定义事件/JS 错误/API 错误计数、总活跃时长与触发事件集合（`groupUniqArray(100)`）。
   - `module_hourly_agg`（`module_hourly_agg_mv`）：按小时 × 品牌 × `module_group / module_key / sub_module` 聚合访问次数、活跃时长、写操作及失败数、AI 工具调用数与错误数。
   - `error_issues_hourly_agg`（`error_issues_hourly_agg_mv`）：按小时 × `error_fingerprint` × 版本/品牌/运行模式/模块实时聚合发生次数、受影响用户数（`uniqState` 结合 `identity_dict`）与受影响会话数。
   - `api_hourly_agg`（`api_hourly_agg_mv`）：按小时 × 维度 × `method` × `api_route` 实时聚合逆概率加权请求数（`weighted_requests`）、4xx/5xx/网络故障/HTTP 200 业务错误/慢请求计数，以及 `quantilesTDigestState(0.5, 0.9, 0.95, 0.99)` 延迟分位数草图（t-Digest 为低内存流式分位数近似算法）。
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
2. **生产 Fail-Closed（故障关闭）保护**：Fail-Closed 指缺少安全前提时默认拒绝服务而非放行——在 `NODE_ENV=production` 或 `VERCEL=1` 环境下，若未配置飞书 SSO 或 `PROOFTRACE_LOCAL_ADMIN_TOKEN`，且未显式声明 `ALLOW_INSECURE_OPEN_AUTH=1`，进程直接拒绝启动，杜绝生产环境误开放未鉴权访问。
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
3. **词法级 CTE 作用域防 Shadowing（名称遮蔽）**：CTE（Common Table Expression，即 `WITH ... AS (...)` 临时命名子查询）若与真实物理表同名会遮蔽原表；沙箱严格追踪括号层级与 CTE 激活点，禁止 CTE 名称遮蔽物理分析表或系统控制面表（如 `projects`、`users`、`user_api_tokens`）。
4. **物理表强制租户重写**：仅放行白名单分析表（ClickHouse：`events`、`identity_mappings`、`replay_chunks_meta`、`sessions_agg`、`module_hourly_agg`；SQLite 前三张），并将每个物理表引用自动改写为 `(SELECT * FROM <table> WHERE project_id = '<escaped>')`，外层再包裹 `LIMIT`（最大 500 行），同时配合 ClickHouse 查询级超时（15s）、最大扫描行数（2000 万）与内存上限（2GB）兜底。

---

## 6. 稳定性治理、按需符号化与双层告警架构

### 6.1 读时按需 SourceMap 符号化（`SourceMapSymbolicator`）

为避免大型 `.map` 文件（单个可达数十 MB）拖垮采集热路径，ProofTrace 将符号化严格放在**读路径**（查看 Issue 详情或调用 `triage_error_issues` MCP 工具时）：

![读时按需 SourceMap 符号化流程](./images/sourcemap-symbolication.png)

- **精准匹配优先级**：优先使用 `@prooftrace/cli/vite` 注入并由 `ErrorPlugin` 采集的 `debugId` 精确匹配，次之使用 `(project_id, release_version, normalized_url_path)` 匹配，确保即使 CDN 域名变更或相同版本号重建也能准确还原。
- **Zip-Bomb（压缩炸弹）防护**：防止极小压缩包解压后膨胀数百倍耗尽内存——上传阶段限制压缩包 ≤ 25 MB，解析解压阶段硬限制 ≤ 80 MB。

### 6.2 基础设施运维告警 + 项目业务稳定性告警

ProofTrace 内置两套职责清晰、互不干扰的告警体系：

| 体系 | 实现位置 | 触发对象与核心规则 | 调度与防抖机制 |
| --- | --- | --- | --- |
| **基础设施运维告警** | `packages/storage/src/observability/alerts.ts`<br>`deploy/observability/prometheus-alerts.yaml` | 面向平台运维：依赖探活失败、Node.js Event Loop P99 阻塞、进程 RSS 逼近上限、Redis Stream 消费延迟 / PEL（待确认消息列表）积压 / DLQ（死信队列）非空、Worker 连续失败、ClickHouse 活跃分片过多、项目触发 2000 事件基数溢出与频繁 429 | 支持 Prometheus 抓取 `/metrics` + 进程内周期巡检（`ALERT_MONITOR_ENABLED` / `PROOFTRACE_ALERT_FEISHU_WEBHOOK`），内置冷却去重 |
| **项目业务稳定性告警** | `packages/storage/src/project-alerts.ts` | 面向业务研发，按项目独立配置 4 类规则：<br>• `error_regression`（已解决错误回归）<br>• `error_spike`（窗口内活跃错误激增）<br>• `api_degradation`（接口异常率或 P95 劣化）<br>• `vitals_regression`（LCP / INP P75 或 Poor 占比退化） | 长驻服务默认开启 `startProjectAlertScheduler`（`PROJECT_ALERT_SCHEDULER_ENABLED`，默认每 60s 巡检）；通过数据库原子条件更新 `claimProjectAlertRuleTrigger` 抢占冷却窗口，**原生多副本安全不重发**；支持推送带控制台深链的飞书交互卡片或通用 JSON Webhook，并留存 `project_alert_events` 审计日志 |

---

## 7. AI Agent 与 MCP 协议架构

`apps/console-api/src/mcp.ts` 实现了完整的 JSON-RPC 2.0 **MCP**（Model Context Protocol，AI 模型与外部数据/工具交互的开放标准协议）Server，同时提供两种接入协议：

- **Streamable HTTP（`POST /mcp`）**：面向云端/容器部署，复用 `AuthService` 鉴权（支持浏览器 Session 或个人 `pt_pat_*` Bearer Token），自动按调用者权限隔离可访问项目。
- **本地 Stdio（`pnpm run mcp` / `apps/console-api/src/mcp-stdio.ts`）**：面向本地直连 Cursor / Claude Desktop / Antigravity。

共暴露 **9 个结构化工具**，覆盖“理解语义 → 行为效率 → 稳定性排查 → 开放追问”完整闭环：

| 工具名 | 能力域 | 核心用途 |
| --- | --- | --- |
| `get_semantic_catalog` | 语义底座 | 获取项目模块树、Route Spec 摘要、指标公式/口径说明、动态事件 Schema 与可查 SQL 表结构 |
| `get_user_activity_summary` | 用户活跃 | 查询单人或 Top 活跃用户的多 Tab 去重活跃时长、总跨度、按天趋势、写操作与 Top 模块 |
| `get_module_usage_breakdown` | 模块耗时 | 按 `module_group / module_key / sub_module / actor` 统计停留 P50/P90、首写耗时、写错误与 AI 工具耗时 |
| `compare_cohorts` | 群组对比 | 按 `brand / runtime_mode / actor_id / release_version / time_window` 对比两个用户群组（Cohort，统计学中的同期群/特征分组）的效率与错误率差值 |
| `get_behavior_narrative` | 紧凑叙事 | 将单会话或单用户的海量原始事件折叠心跳噪声，生成 Token 高效的时间线叙事与 Replay 跳转偏移量 |
| `triage_error_issues` | 异常分诊 | 按状态/品牌/版本/模块列出错误聚类，或按指纹下钻查看已符号化堆栈、面包屑（报错前操作轨迹）与回放定位 |
| `get_api_health_report` | API 健康 | 统计归一化路由的加权错误率（4xx/5xx/网络/HTTP 200 业务错）与 P50/P90/P95/P99，支持单接口下钻与 `trace_id` 采样 |
| `get_web_vitals_report` | 体验性能 | 汇总 Core Web Vitals（LCP/INP/CLS/FCP/TTFB）、SPA/Wujie 软路由耗时、LoAF（长动画帧）阻塞脚本与连点/死点挫败热点 |
| `run_readonly_sql` | 开放查询 | 在 `safe-sql` 租户隔离沙箱内执行任意只读 `SELECT / WITH` 分析查询 |

---

## 8. 多平台部署拓扑与可观测性

### 8.1 Unified 模式 vs 微服务拆分模式

- **Unified 模式（默认 `UNIFIED_MODE=1`）**：`apps/console-api/src/server.ts`（以及 Vercel 入口 `api/index.ts`）将 `ingest-gateway` 与 `console-api` 挂载在同一个 Hono 应用实例中，共享连接池与进程内项目缓存，路由隔离清晰（`/v1/*` 走采集 CORS，`/api/*` 走严格同源/认证校验）。
- **微服务拆分模式（`UNIFIED_MODE=0`，Docker Compose & Kubernetes Helm Chart 默认）**：
  - `ingest-gateway`（端口 `4001`，K8s **HPA** 水平自动扩缩容 2～12 副本）：专职抗突发上报流量，独立扩缩容。
  - `ingest-worker`（指标端口 `4002`，K8s HPA 2～8 副本）：专职消费 Redis Streams 并批处理写入 ClickHouse。
  - `console-api`（端口 `4000`，K8s HPA 2～8 副本）：专职服务控制台查询、MCP 与后台 60s 告警巡检。
  - `web-console`（端口 `8080`）：轻量静态托管容器（`deploy/docker/static-server.mjs`），反向代理 `/api/*` 与 `/v1/*`。

### 8.2 优雅停机与可观测性

- **探活与优雅摘流（Graceful Draining）**：所有服务暴露 `/healthz`（存活探针）与 `/readyz`（就绪探针，校验存储/队列依赖连通性）。收到 `SIGTERM` / `SIGINT` 停机信号后立即置位 `draining=true` 使 `/readyz` 返回 `503`，等待 `SHUTDOWN_DRAIN_DELAY_MS`（生产容器默认 3 秒）让 Ingress/负载均衡器完成流量摘除（不再派发新请求）后再关闭 HTTP Server 与底层连接池；`ingest-worker` 在退出前主动执行最终一次 `flushPending('shutdown')` 将内存中待处理的批次落盘写入并 ACK。
- **全链路请求关联与指标**：网关与 API 自动提取或生成 `X-Request-Id` 与 W3C `traceparent` 注入异步上下文（`AsyncLocalStorage`），输出结构化 JSON 日志，并在 `/metrics`（支持 `METRICS_BEARER_TOKEN` 保护）暴露分阶段耗时直方图（`auth`、`gunzip`、`validate`、`enqueue`、`s3_put`、`ch_replay_meta`、`worker_flush`、`e2e_ingest_lag`）、各维度限流计数、Redis Stream Lag/PEL/DLQ 长度与 Node.js Event Loop P99 延迟。

---

## 9. 核心专有名词注释

文档涉及数据工程、前端可观测性（APM / RUM）、统计学与云原生等多个细分领域，以下为高频专有名词对照说明：

| 术语 | 英文原名 | 所属领域 | 含义与在本项目中的作用 |
| --- | --- | --- | --- |
| **批处理 / 微批处理** | Batching / Micro-batching | 数据工程 | 将高频到达的单条事件在内存中积攒满固定条数（如 `2000` 条）或时间窗口（如 `1.5s`）后一次性批量写入 ClickHouse，避免大量小分片拖垮列式存储。 |
| **脏数据隔离** | Poison-Pill Isolation | 分布式消息系统 | 批量写入因混入格式错误或异常消息失败时，自动降级为逐条重试：正常消息照常入库确认，仅将触发报错的异常消息隔离出来，防止单条坏数据阻塞整个消费队列。 |
| **死信队列（DLQ）** | Dead Letter Queue | 分布式消息系统 | 专门收容经多次重试（默认 ≥ 5 次）仍无法成功处理或 JSON 损坏的消息队列（`${streamKey}:dlq`），避免异常消息无限循环重试并保留原始现场供研发排查。 |
| **待确认消息列表（PEL）** | Pending Entries List | Redis Streams | Redis Streams 消费者组记录“已投递给 Worker、但尚未收到 `XACK` 完成确认”的消息列表；若 Worker 意外崩溃，其他副本可通过 `XAUTOCLAIM` 自动接管续传。 |
| **物化视图（MV）** | Materialized View | OLAP 数据库 | 在明细数据写入时由数据库自动触发预计算、并将聚合状态持久化落盘的统计表，使控制台查询大时间跨度趋势与分位数时达到亚秒级响应。 |
| **控制面 / 分析数据面** | Control Plane / Data Plane | 云原生架构 | **控制面**（PostgreSQL）管理低频但强一致的账号、权限、项目配置与告警状态；**分析数据面**（ClickHouse）承载高频大吞吐的埋点与监控事件流。 |
| **基数爆炸** | Cardinality Explosion | 时序与列式数据库 | 某维度字段的不同唯一值数量（基数）失控增长（例如误把订单 ID 拼进事件名），导致分组聚合内存与索引膨胀；网关通过 2000 事件名上限与路由归一化予以拦截。 |
| **写放大** | Write Amplification | 存储系统 | 一次逻辑数据写入触发底层存储远超原数据量的重复写入或锁竞争；Worker 通过批内去重与 10 分钟/60 秒内存缓存显著减少对 PostgreSQL 的重复 `UPSERT`。 |
| **负向缓存** | Negative Cache | 缓存与网关安全 | 专门缓存“查询不存在 / 无效 API Key”结果的独立缓存池，防止恶意随机 Key 扫描频繁穿透打到 PostgreSQL 或挤占合法项目的缓存空间。 |
| **读时符号化** | Read-time Symbolication | 崩溃与错误监控 | 采集报错时仅存原始压缩堆栈以保障写入性能；仅在用户或 AI Agent 查看 Issue 详情时，才按需加载隐藏 SourceMap 还原真实源码文件路径、函数名与代码上下文。 |
| **面包屑** | Breadcrumbs | 错误监控（APM） | 异常发生前按时间序记录在客户端环形内存中的最近 15 条用户点击、路由跳转、接口请求与 `console.warn/error` 轨迹，随错误一并上报以辅助复现现场。 |
| **RUM / Web Vitals / LoAF** | Real User Monitoring / Core Web Vitals / Long Animation Frames | 前端性能监控 | **RUM** 即真实终端用户体验监控；**Web Vitals** 为 Google 定义的核心加载与交互指标（`LCP/INP/CLS/FCP/TTFB`）；**LoAF** 为浏览器原生监控主线程长帧阻塞脚本的 API。 |
| **挫败信号** | Frustration Signals (`$rage_click` / `$dead_click`) | 用户体验监控 | 自动识别用户在界面上受阻的行为信号：**连点（Rage Click）**指短时间同位置愤怒连点，**死点（Dead Click）**指点击按钮等交互元素后页面无任何 DOM/网络/路由响应。 |
| **环形缓冲** | Ring Buffer / Circular Buffer | 数据结构与系统 | 固定容量与时间窗口（如 60 秒）的内存循环队列：日常录制仅在本地循环覆盖旧切片而不上传，仅当发生报错或挫败点击时才将最近 60 秒录像回溯上传。 |
| **身份缝合** | Identity Stitching | 用户行为分析（CDP） | 用户登录后，将同一设备此前以匿名 ID（`anonymous_id`）产生的历史访问与报错记录关联归并到实名账号（`user_id`）名下。 |
| **分层逆概率采样** | Stratified Inverse-Probability Sampling | 统计学 | 将接口请求分为“异常/慢请求”（100% 采集，权重 `1`）与“健康快请求”（按比例 `p` 抽样，权重 `1/p`）两层，在节省 90% 正常流量成本的同时无偏推算真实总请求量与错误率。 |
| **群组对比（Cohort）** | Cohort Comparison | 统计学与增长分析 | 按共同特征（如所属品牌、微前端/独立运行模式、发布版本或时间窗）划分用户群组（Cohort），横向对比不同群组的操作耗时与异常率差异。 |
| **跨 Realm** | Cross-Realm | ECMAScript 规范 | JS 规范中每个独立全局环境（如宿主页面与微前端 `iframe` 沙箱）称为一个 Realm，各自拥有独立的 `window` 与原型链；跨 Realm 录制需规避 `instanceof Node` 失效等问题。 |
| **Piggyback 捎带下发** | Piggybacking | 计算机网络 | 不单独建立轮询连接拉取配置，而是借客户端调用上报接口（`POST /v1/e`）返回的 HTTP `202` 响应体顺带捎回最新项目采样配置。 |
| **优雅摘流** | Graceful Draining | 微服务运维（SRE） | 容器停机前先让就绪探针返回 `503` 通知负载均衡器摘除流量（停止分发新请求），待在途请求处理完毕且内存批处理数据落盘后再安全退出。 |
| **MCP** | Model Context Protocol | AI Agent 工程 | 连接大语言模型与外部系统的标准化工具与上下文协议，使 Cursor、Claude、Antigravity 等 Agent 能按权限调用 ProofTrace 的 9 个结构化分析工具。 |

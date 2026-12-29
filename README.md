<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/logo-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/brand/logo-lockup-light.svg" />
    <img alt="ProofTrace — Behavior & Replay Infrastructure" src="./assets/brand/logo-lockup-light.svg" height="44" />
  </picture>
</p>

[![CI](https://github.com/ethanyu-dev/proofTrace/actions/workflows/ci.yml/badge.svg)](https://github.com/ethanyu-dev/proofTrace/actions/workflows/ci.yml)
[![Release Docker Images](https://github.com/ethanyu-dev/proofTrace/actions/workflows/release-images.yml/badge.svg)](https://github.com/ethanyu-dev/proofTrace/actions/workflows/release-images.yml)

一套面向 **百万 ~ 千万级日事件**、**秒级准实时可见** 的开源用户行为上报与现场回放基础设施，采用 **Vercel Geist Design System** 视觉规范，支持 **Vercel (Serverless)**、**Railway (PaaS 容器)** 与 **Kubernetes / Docker Compose** 一套代码无缝部署。

## 核心能力

- **会话行为轨迹串联**：自动采集 SPA 单页应用路由切换 (`$pageview`)、基于 Page Visibility + 60s 空闲检测的**真实活跃停留时长**与最大滚动深度 (`$pageleave`)、任意无固定表结构（Schema-less）的业务**自定义事件** (`tracker.track`)。
- **匿名转实名零 UPDATE 打通（身份缝合）**：通过 `identity_mappings` + ClickHouse `identity_dict` 内存字典（查询时动态关联映射，无需修改历史底层记录），登录后自动将历史匿名访问与报错归并到同一用户档案；登出 `tracker.reset()` 轮换 `anonymous_id` + `session_id` 防止共用设备跨账号数据混淆（防串号）。
- **异常聚类、SourceMap 还原与 API 健康度**：自动捕获 JS 异常/资源加载失败/Promise Rejection/React 19 根错误（带指纹限流、Console `warn/error` 与最近 15 条**面包屑**——即异常发生前的用户操作与日志轨迹），支持 `@prooftrace/cli`（含 Vite 插件）上传**隐藏 SourceMap**（生产环境不公开 `.map` 源码映射文件，仅存于服务端按需还原压缩代码的真实行号）；拦截 Fetch/XHR 故障、慢请求、HTTP 200 业务错误（`inspectJsonError`）与健康请求**无偏采样**（`healthSampleRate`，按抽样率逆概率加权还原真实请求总量），统计接口错误率及 P50/P95/P99 分位延迟，并支持 `trace_url_template` 一键跳转后端链路追踪。
- **RUM 性能监控（Web Vitals / LoAF / 软路由）与挫败信号**：内置 `VitalsPlugin` 实现 **RUM**（Real User Monitoring，真实用户体验监控），自动采集 Google 核心体验指标 `LCP / INP / CLS / FCP / TTFB`、主线程长动画帧阻塞（**LoAF**，Long Animation Frames）及 SPA / Wujie 软路由耗时（支持 `markRouteReady()`）；内置 `FrustrationPlugin` 自动识别用户交互受阻的**挫败信号**——连点挫败（`$rage_click`，短时间同区域反复点击）与无响应点击（`$dead_click`，点击交互控件后页面无反馈），默认触发 `on_error` 录屏回溯现场。
- **`rrweb` 视觉级会话回放与时间轴联动**：结构化事件入 ClickHouse、Gzip 压缩录像切片入 S3/R2/MinIO；支持全量/比例录制与省 85%+ 成本的 **`on_error` 60 秒环形缓冲（Ring Buffer，固定时间窗循环覆盖的内存队列）回溯录制**；点击时间轴任意事件自动跳至事故发生前 2 秒回放；支持 Wujie / qiankun 微前端 ShadowRoot 零改动宿主录制与可选 Host Bridge。
- **[AI 运营分析、飞书私聊与漏斗旅程](./docs/behavior-analysis.md)**　内置 **AI 分析工作台**（对话分析 / 团队共享已存分析 / 开发者工具）与 **企业飞书私聊 Bot** 双入口，运营可直接用自然语言追问转化漏斗、模块耗时、群组对比与报错录屏现场（分析模型 `OPS_AGENT_*` 与安全检测模型 `SECURITY_AGENT_*` 独立配置），并可将结果一键固化为确定性共享分析；漏斗引擎支持路径前缀、`props_str` 属性条件与品牌/运行模式筛选。
- **网络安全采集、分级可信风控与取证回放（v0.5.0）**：新增第 11 类事件 `$security` 与 11 个标准 `$sec_*` 信号，内置 `SecurityPlugin` 自动采集前端 CSP 违规、DOM 脚本/表单劫持（防 Magecart）、SRI 完整性失败、反向代理钓鱼域名/点击劫持、敏感路由异常外联与复制突增；支持 `client_advisory` / `edge_observed`（Cloudflare Edge HMAC 验签） / `server_verified`（`sk_*` 密钥）三层可信分级，提供 `POST /v1/risk/evaluate` 实时风控决策（撞库、单账号爆破、异地瞬移、IDOR 枚举、绕过 UI 写操作、供应链群聚确认，`dry_run` 灰度与 `enforce` 强阻断、SOAR Webhook 联动）、高危风险自动触发 `rrweb` 录屏取证，以及控制台「安全风控」四视图与 3 个带提示注入隔离的 MCP 安全工具。
- **项目级稳定性与安全告警（飞书 / Webhook）与 AI Agent MCP**：支持按项目配置稳定性（`error_regression`、`error_spike`、`api_degradation`、`vitals_regression`）与安全（`security_incident_critical`、`supply_chain_anomaly`、`auth_attack_spike`、`api_abuse_spike`）八类告警规则，内置每 60 秒自动巡检调度器（`PROJECT_ALERT_SCHEDULER_ENABLED`，基于数据库原子冷却防抖实现多副本安全）推送带深链的飞书卡片；内置 **MCP**（Model Context Protocol，AI 模型上下文工具协议）Server（Streamable HTTP `/mcp` 与 Stdio）暴露 18 个工具（含 `run_funnel`、`get_funnel_step_sessions`、`search_sessions`、`get_overview_metrics`、`triage_error_issues`、`get_api_health_report`、`get_web_vitals_report`、`get_security_posture_report`、`triage_security_incidents`、`get_actor_risk_profile`、`run_readonly_sql` 等）供 Cursor / Claude / Antigravity / 内置 AI 分析工作台排查定位。
- **企业飞书 SSO、多环境 Project 与团队协作**：支持接入企业飞书 OAuth 登录（租户隔离 + 单次 State 防重放 + HttpOnly Cookie + CSRF 校验）；任何成员均可自助创建 `dev / test / staging / prod` 多环境 Project 与上报 API Key（支持一键轮换并即时失效网关缓存）、通过成员管理或可过期飞书邀请链接协作，以及签发个人 MCP/API Bearer Token（`pt_pat_*`）供 AI Agent 安全调用。
- **Geist 控制台主题**　默认跟随设备明暗模式。右上角可手动选择浅色或深色，点显示器恢复跟随。[Design Tokens 开发指南](./packages/design-tokens/README.md)列出主题变量、状态色、字体、圆角、焦点和共用控件。

## 架构概览与设计文档

![ProofTrace 架构概览](./docs/images/overview-architecture.png)

> **架构图专有名词速览**（完整术语表见 [系统架构设计 §9](./docs/architecture.md#9-核心专有名词注释)）：
> - **批处理 · 脏数据隔离 · DLQ**：`ingest-worker` 将消息积攒成批后一次性写入 ClickHouse（**批处理**）；若整批失败则自动退化为逐条重试，仅将异常坏消息剥离出来而不阻塞正常数据（**脏数据隔离**）；多次重试仍失败的消息转入 **DLQ**（Dead Letter Queue，死信队列）留待排查。
> - **`identity_dict` · 5x MV**：ClickHouse 内存字典（查询期实时将匿名 ID 映射为实名用户 ID）与 5 张 **MV**（Materialized View，物化视图，在数据写入时自动预计算统计指标）。
> - **控制面 · RBAC**：**控制面**（Control Plane）指管理账号、权限、项目配置与告警规则的 PostgreSQL 存储层（区别于存海量埋点的分析数据面）；**RBAC** 为基于角色的权限访问控制。
> - **读时符号化 · MCP**：**读时符号化**（Read-time Symbolication）指仅在查看异常详情时按需解析 SourceMap 还原真实源码行号；**MCP**（Model Context Protocol）为供 AI Agent 安全调用分析工具的标准协议。

| 文档 | 内容说明 |
| --- | --- |
| **[系统架构设计](./docs/architecture.md)** | 分层架构、Monorepo 依赖、ClickHouse/PostgreSQL/S3 冷热存储与物化视图、飞书 SSO 与 RBAC、按需 SourceMap 符号化、双层告警、SafeSQL 沙箱、MCP 工具设计与专有名词术语表 |
| **[数据采集与上报链路设计](./docs/collection-design.md)** | 10 大事件协议契约、双 Map 无 Schema 拆分、身份与多 Tab 活跃时长算法、时钟漂移校准、异常聚类指纹、API 无偏采样、Web Vitals/挫败信号、网关高防限流与 Worker 消费可靠性 |
| **[SDK 与构建期工具链设计](./docs/sdk-design.md)** | `@prooftrace/sdk-web` 微内核与 7 大插件、离线重试传输层、`rrweb` 60s 环形缓冲与 Wujie/qiankun 微前端录制三层策略、`sdk-react`、`sdk-nextjs` 与 `@prooftrace/cli` |
| **[AI 运营分析与漏斗旅程](./docs/behavior-analysis.md)** | AI 分析工作台、飞书私聊接入、独立模型配置、已存分析固化、漏斗引擎与用户旅程指标口径 |
| **[微前端业务接入实战](./docs/admin-cloudplatform-integration.md)** | 多品牌 + Wujie 微前端零业务页面侵入接入、写操作采集、Catalog 同步与 MCP 配置示例 |
| **Package 手册** | [`@prooftrace/protocol`](./packages/protocol/README.md) · [`@prooftrace/sdk-web`](./packages/sdk-web/README.md) · [`@prooftrace/sdk-react`](./packages/sdk-react/README.md) · [`@prooftrace/sdk-nextjs`](./packages/sdk-nextjs/README.md) · [`@prooftrace/cli`](./packages/cli/README.md) · [`@prooftrace/design-tokens`](./packages/design-tokens/README.md) |

## 技术栈

- **运行时与构建**：Node.js 26 LTS · pnpm Monorepo · TypeScript 7 · Vite 8 (Rolldown) · tsup 9 · Vitest 5
- **服务端**：Hono 5 · `@hono/node-server` 2 · Zod 4 · `@clickhouse/client-web` · `pg` · `ioredis` 6 · `aws4fetch`
- **前端与回放**：React 19 · `rrweb` 2.4 · `rrweb-player` 2.4 · `fflate` · Vercel Geist Design Tokens

## 一键本地运行（零外部依赖）

默认使用内置 `node:sqlite` + 本地文件系统对象存储，无需启动 Docker 即可体验完整全链路：

```bash
pnpm install
pnpm build
pnpm dev
```

启动后访问：
- **分析回放控制台 (Web Console)**: http://localhost:5173
- **交互式演示站点 (CloudShop Demo)**: http://localhost:5174
- **采集网关 & 查询 API**: http://localhost:4000 （`/v1/e`, `/v1/r`, `/api/*`, `/health`, `/metrics`）

在演示站走一次「查看定价套餐 → 选择套餐 → 模拟支付」，回到控制台的「漏斗与用户旅程」，选择「下单与支付」运行分析。参见[操作示例、指标口径与交互优化建议](./docs/behavior-analysis.md)。

## Web SDK 与 SourceMap CLI 快速接入（v0.5.0）

- 静态 HTML / 通用前端：`@prooftrace/sdk-web`
- React 18/19 SPA：`@prooftrace/sdk-react`（内置 StrictMode/HMR 单例、`ProofTraceErrorBoundary`、React 19 `createReactErrorHandlers`）
- Next.js App Router / 全栈：`@prooftrace/sdk-nextjs`（内置 `withProofTrace` 同源反代、RSC 声明式埋点、Server Action 与 `instrumentation.ts`）
- 构建期隐藏 SourceMap 上传：`@prooftrace/cli`（含 `@prooftrace/cli/vite` 插件）

```ts
import { createTracker } from '@prooftrace/sdk-web';

const tracker = createTracker({
  apiKey: 'pk_demo_prooftrace_2026',
  // 可选，默认上报至 https://ingest.prooftrace.dev（本地开发或私有部署可覆盖）
  endpoint: 'https://ingest.prooftrace.dev',
  release: 'my-app@1.0.0',
  network: {
    enabled: true,
    slowThresholdMs: 2_000,
    healthSampleRate: 0.1, // 10% 无偏采样健康请求，点亮 API 健康度错误率与 P50/P95/P99
  },
  vitals: { enabled: true },
  frustration: { enabled: true },
  replay: {
    mode: 'on_error', // 'always' | 'sample' | 'on_error' | 'off'
    bufferWindowMs: 60_000,
    triggerEvents: ['payment_failed'],
    triggerOnFrustration: true,
    maskAllInputs: true,
  },
});

// 1. 业务自定义事件
tracker.track('submit_order', { plan: 'pro', amount: 99 });

// 2. 用户登录后打通历史匿名行为
tracker.identify('user_8848', { tier: 'pro' });

// 3. 用户登出时隔离会话
await tracker.reset();
```

在 CI 构建后上传隐藏 SourceMap（自动关联 `release` 与 `debugId` 并删除 `.map`）：

```bash
npx @prooftrace/cli sourcemaps upload \
  --dir ./dist \
  --project proj_xxx \
  --release my-app@1.0.0 \
  --api https://prooftrace.example.com \
  --token pt_pat_xxx \
  --delete-after-upload
```

## 多平台生产部署

### 1. Vercel (Serverless)
仓库根目录已内置 [vercel.json](./vercel.json) 与 [api/index.ts](./api/index.ts)（采用 Hono 5 原生 Web Standard Fetch 导出）。配置环境变量即可一键部署：
- `DEPLOY_MODE=serverless`, `STORAGE_DRIVER=clickhouse`, `QUEUE_DRIVER=direct`, `BLOB_DRIVER=s3`
- `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`（自动开启 `async_insert=1` 服务端异步批处理）
- `DATABASE_URL` (Neon / Supabase PostgreSQL)
- `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (Cloudflare R2 / AWS S3)

### 2. Railway (PaaS 容器)
使用 [deploy/railway/railway.toml](./deploy/railway/railway.toml) 部署主服务，并在 Railway 同一项目下添加 ClickHouse、PostgreSQL、Redis 与 MinIO/S3 插件即可通过内网私有地址自动互联。

### 3. Docker Compose / Kubernetes
- **Docker Compose 全栈一键拉起**（ClickHouse LTS + PostgreSQL 17 + Redis 8 + MinIO + Gateway + Worker + Console API + Web Console）：
  ```bash
  docker compose -f deploy/docker/docker-compose.yml up --build
  ```
- **Kubernetes Helm Chart**（含 Gateway HPA 自动扩缩容与 Prometheus `/metrics` 抓取注解）：
  ```bash
  helm upgrade --install prooftrace deploy/k8s/chart -f deploy/k8s/chart/values.yaml
  ```

### 4. 企业飞书登录与多用户 Project 管理

默认不配置任何鉴权环境变量时，控制台以零配置开放模式运行（方便本地 `pnpm dev`）。在生产环境配置以下环境变量后自动开启企业飞书登录门禁与按项目隔离的权限模型：

```bash
PROOFTRACE_PUBLIC_URL=https://prooftrace.dev
PROOFTRACE_FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
PROOFTRACE_FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
PROOFTRACE_FEISHU_TENANT_KEY=xxxxxxxxxxxxxxxx   # 强制锁定允许登录的企业租户
PROOFTRACE_ADMIN_OPEN_IDS=ou_xxx,ou_yyy         # 管理员 open_id / union_id（逗号分隔）
PROOFTRACE_DEFAULT_USER_ROLE=viewer             # 新用户首次登录默认角色（viewer | member，默认 viewer）
# 项目级稳定性告警后台巡检（默认开启，每 60s 巡检一次）
PROJECT_ALERT_SCHEDULER_ENABLED=true
PROJECT_ALERT_CHECK_INTERVAL_MS=60000
# 可选：本地开发应急管理员令牌
# PROOFTRACE_LOCAL_ADMIN_TOKEN=dev-secret-token
```

在飞书开放平台「安全设置 → 重定向 URL」中登记回调地址：
`https://<your-prooftrace-domain>/api/auth/feishu/callback`

登录后，基于全局三级角色（`admin` / `member` / `viewer`）隔离权限：
1. **Admin（管理员）**：可查看全部项目，访问专属「成员」Tab 调整他人权限/启用状态并签发工作区角色邀请链接（`/?ws_invite=winv_...`），并在「审计中心」查看各项目的请求来源 IP 审计、全员 MCP 令牌治理、控制面变更审计与系统运行健康；
2. **Member（成员）**：可自助创建 `dev / test / staging / prod` 多环境私有项目（自动生成 `pk_test_*` / `pk_live_*` 上报 Key），仅自己、受邀项目成员与 Admin 可见，支持直接添加同事或生成项目邀请链接（`/?invite=inv_...`）；
3. **Viewer（只读成员）**：无法创建项目，仅可访问受邀加入的项目；
4. **个人 MCP / API 令牌（`pt_pat_*`）**：支持配置 IP / CIDR 白名单、项目范围限定与自定义过期时间，供 Cursor / Claude / Antigravity 等外部 AI Agent 安全调用 `/mcp`。

## CI/CD 流水线

- **[.github/workflows/ci.yml](./.github/workflows/ci.yml)**：PR 与 `main` 分支自动执行 Monorepo 全量构建、TypeScript 7 类型检查、Vitest 5 单元与真实 ClickHouse / PostgreSQL / Redis Streams 集成测试、Helm Chart 校验，以及四大生产 Dockerfile 镜像构建验证。
- **[.github/workflows/release-images.yml](./.github/workflows/release-images.yml)**：推送 `v*.*.*` 标签或手动触发时，自动构建并推送 `linux/amd64` + `linux/arm64` 多架构生产镜像至 GitHub Container Registry (`ghcr.io/ethanyu-dev/prooftrace-*`)。
- **[.github/workflows/release-npm.yml](./.github/workflows/release-npm.yml)**：手动触发 `Release npm Packages`，按拓扑顺序对 `@prooftrace/protocol`、`@prooftrace/sdk-web`、`@prooftrace/sdk-react`、`@prooftrace/sdk-nextjs` 与 `@prooftrace/cli` 执行 lockstep 版本同步、离线解包与隔离消费者 TypeScript 验收、`dry_run` 演练、npm 发布（需在仓库配置 `NPM_TOKEN` Secret）以及 `dist.integrity` SRI 回读校验与不可变 `sdk-v<version>` GitHub Release。

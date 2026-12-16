<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/logo-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/brand/logo-lockup-light.svg" />
    <img alt="PulseTrack — Behavior & Replay Infrastructure" src="./assets/brand/logo-lockup-light.svg" height="44" />
  </picture>
</p>

[![CI](https://github.com/ethanyu-dev/behavior-infra/actions/workflows/ci.yml/badge.svg)](https://github.com/ethanyu-dev/behavior-infra/actions/workflows/ci.yml)
[![Release Docker Images](https://github.com/ethanyu-dev/behavior-infra/actions/workflows/release-images.yml/badge.svg)](https://github.com/ethanyu-dev/behavior-infra/actions/workflows/release-images.yml)

一套面向 **百万 ~ 千万级日事件**、**秒级准实时可见** 的开源用户行为上报与现场回放基础设施，采用 **Vercel Geist Design System** 视觉规范，支持 **Vercel (Serverless)**、**Railway (PaaS 容器)** 与 **Kubernetes / Docker Compose** 一套代码无缝部署。

## 核心能力

- **会话行为轨迹串联**：自动采集 SPA 路由切换 (`$pageview`)、基于 Page Visibility + 60s 空闲检测的**真实活跃停留时长**与最大滚动深度 (`$pageleave`)、任意无 Schema 业务**自定义事件** (`tracker.track`)。
- **匿名转实名零 UPDATE 打通**：通过 `identity_mappings` + ClickHouse `identity_dict` 内存字典，登录后自动将历史匿名访问与报错归并到同一用户档案；登出 `tracker.reset()` 轮换 `anonymous_id` + `session_id` 防串号。
- **异常与网络上下文自动挂载**：自动捕获 JS 异常/资源加载失败/Promise Rejection（带指纹限流与最近 10 条面包屑）、拦截 Fetch/XHR 慢请求与 4xx/5xx 故障并提取 W3C `traceparent` / `x-request-id` 打通后端链路。
- **`rrweb` 视觉级会话回放与时间轴联动**：结构化事件入 ClickHouse、Gzip 压缩录像切片入 S3/R2/MinIO；支持全量/比例录制与省 85%+ 成本的 **`on_error` 60 秒环形缓冲回溯录制**；点击时间轴任意事件自动跳至事故发生前 2 秒回放。
- **自定义转化漏斗与流失归因**：基于 ClickHouse `windowFunnel` 计算多步转化，并定位每步流失用户遭遇的报错与失败接口。
- **明暗双主题 Geist 控制台**：抽离 `@behavior-infra/design-tokens`，提供纯无彩 Dark / Light 双主题与自适应平台 Logo / Favicon。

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

## Web SDK 快速接入

```ts
import { createTracker } from '@behavior-infra/sdk-web';

const tracker = createTracker({
  apiKey: 'pk_demo_behavior_infra_2026',
  endpoint: 'http://localhost:4000',
  release: 'my-app@1.0.0',
  replay: {
    mode: 'on_error', // 'always' | 'sample' | 'on_error' | 'off'
    bufferWindowMs: 60_000,
    triggerEvents: ['payment_failed'],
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

## 多平台生产部署

### 1. Vercel (Serverless)
仓库根目录已内置 [vercel.json](./vercel.json) 与 [api/index.ts](./api/index.ts)（采用 Hono 5 原生 Web Standard Fetch 导出）。配置环境变量即可一键部署：
- `DEPLOY_MODE=serverless`, `STORAGE_DRIVER=clickhouse`, `QUEUE_DRIVER=direct`, `BLOB_DRIVER=s3`
- `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`（自动开启 `async_insert=1` 服务端攒批）
- `DATABASE_URL` (Neon / Supabase PostgreSQL)
- `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (Cloudflare R2 / AWS S3)

### 2. Railway (PaaS 容器)
使用 [deploy/railway/railway.toml](./deploy/railway/railway.toml) 部署主服务，并在 Railway 同一项目下添加 ClickHouse、PostgreSQL、Redis 与 MinIO/S3 插件即可通过内网私有地址自动互联。

### 3. Docker Compose / Kubernetes
- **Docker Compose 全栈一键拉起**（ClickHouse LTS + PostgreSQL 19 + Redis 8 + MinIO + Gateway + Worker + Console）：
  ```bash
  docker compose -f deploy/docker/docker-compose.yml up --build
  ```
- **Kubernetes Helm Chart**（含 Gateway HPA 自动扩缩容与 Prometheus `/metrics` 抓取注解）：
  ```bash
  helm upgrade --install behavior-infra deploy/k8s/chart -f deploy/k8s/chart/values.yaml
  ```

## CI/CD 流水线

- **[.github/workflows/ci.yml](./.github/workflows/ci.yml)**：PR 与 `main` 分支自动执行 Monorepo 全量构建、TypeScript 7 类型检查、Vitest 5 单元与真实 Redis 8 Streams 集成测试、Helm Chart 校验，以及三大生产 Dockerfile 镜像构建验证。
- **[.github/workflows/release-images.yml](./.github/workflows/release-images.yml)**：推送 `v*.*.*` 标签或手动触发时，自动构建并推送 `linux/amd64` + `linux/arm64` 多架构生产镜像至 GitHub Container Registry (`ghcr.io/ethanyu-dev/behavior-infra-*`)。

# ProofTrace 全球加速与亚太/中国访问优化架构

本文档总结 ProofTrace 的全球加速拓扑、P0/P1 已落地的边缘与传输优化，以及面向中国大陆大规模无代理用户的 P2 进阶扩容方案。

## 1. 线上基础拓扑

- **计算与存储源站（Railway）**：全套服务（`web-console`、`console-api`、`ingest-gateway`、`ingest-worker`、`Postgres`、`Redis`、`ClickHouse`）均运行于 **Railway 新加坡区（`asia-southeast1-eqsg3a`）**；对象存储使用全球分布式的 `t3.storageapi.dev`（S3 兼容）。
- **全球边缘层（Cloudflare）**：
  - `prooftrace.dev`（Web 控制台）、`ingest.prooftrace.dev`（采集网关与 SDK CDN）、`demo.prooftrace.dev`（演示站）全部经由 Cloudflare 代理接入。
  - Zone 开启 **Smart Tiered Cache（智能分层缓存）**、**0-RTT**、**Early Hints**、HTTP/2、Brotli。
  - `ingest.prooftrace.dev/*` 挂载 Cloudflare Edge Worker（[deploy/cloudflare/edge-ingest-worker/src/index.ts](../deploy/cloudflare/edge-ingest-worker/src/index.ts)）与 R2 桶 `prooftrace-sdk-cdn`。

## 2. 已落地的 P0 + P1 优化项

### 2.1 首屏无阻塞与字体自托管
- 通过 `@fontsource-variable/geist` 与 `@fontsource-variable/geist-mono` 将 Geist Sans/Mono `.woff2` 字体直接打包进 Vite 静态产物（带 `Cache-Control: public, max-age=31536000, immutable`），彻底移除 `fonts.googleapis.com` / `fonts.gstatic.com` 外链，消除中国大陆无代理环境 15–60s 的白屏渲染阻塞。

### 2.2 SDK 弱网抗丢数与免预检优化（`@prooftrace/sdk-web`）
- **离线队列逐条确认 + 熔断与退避重试**：[packages/sdk-web/src/transport.ts](../packages/sdk-web/src/transport.ts) 保持 `OfflineIdbQueue` 逐条成功送达后按 Key 删除、请求超时（`requestTimeoutMs`）、并发槽位上限、熔断器与指数退避重放，并保持 `POST /v1/e` 携带 `X-Api-Key` 以命中网关与边缘快速鉴权通道。
- **录像分片 `/v1/r` 有界退避重试**：非 `useBeacon` 上传遇到 5xx / 429 / 网络超时自动退避重试（普通分片最多 2 次尝试，带 `FullSnapshot` 关键帧的分片最多 3 次尝试；遇 4xx 业务拒绝或熔断立即停止），显著降低因关键帧丢失导致的回放黑屏。
- **页面卸载大包分片 `sendBeacon`**：`flush(true)` 遇到超过 60KB 的事件批时，按 UTF-8 字节大小自动拆分为多个 `<= 60KB` 的 `sendBeacon` 载荷发出，失败则回落 IndexedDB 离线队列。
- **消除 `/v1/config` CORS 预检**：`GET /v1/config` 改用 `?api_key=` 查询参数且不附带自定义 Header，使浏览器以 CORS Simple Request 直发（零 `OPTIONS` 预检往返）。

### 2.3 Cloudflare Edge Ingest Worker & 自托管 SDK CDN
- **零回源 `OPTIONS /v1/*`**：在最近的 Cloudflare PoP 直接返回 `204`，消除每日数千次跨洋 CORS 预检。
- **边缘 `/v1/config` 缓存（30s）**：按 `(sha256(api_key), origin)` 哈希缓存远程采样配置，同时保留源站 `allowed_origins` 校验语义。
- **已验证项目 Edge Fast-Ack（`POST /v1/e` & `POST /v1/r`）**：对 60s 内已通过源站鉴权的 `(api_key, origin)` 组合，在边缘完成体积上限与 Gzip 魔数校验后立刻返回 `202`，并通过 `ctx.waitUntil()` 带 3 次重试异步回源新加坡 Railway，大幅压低亚太/中国的 HTTP `499` 客户端中断率。若源站返回 `401/403`（如轮换 Key），自动驱逐边缘缓存。
- **自托管 SDK 边缘 CDN**：通过 `pnpm run build:sdk-cdn` 生成零外部依赖的浏览器 ESM 产物并上传至 R2 `prooftrace-sdk-cdn`，通过 `https://ingest.prooftrace.dev/sdk/latest/prooftrace-sdk.js` 与不可变版本 URL `https://ingest.prooftrace.dev/sdk/v<version>/prooftrace-sdk.js` 分发，替代不稳定的 `esm.sh`。

### 2.4 源站网关、回放接口与静态代理提速
- **`ingest-gateway` 容器异步落盘**：`server.ts` 默认开启 `asyncReplayPersist`（受 `REPLAY_ASYNC_MAX_INFLIGHT=64` 背压保护、3 次重试、并在 `SIGTERM/SIGINT` 优雅退出时 `flushPendingWork()` 排空），将 `/v1/r` 源站响应时间从数百毫秒压降至数毫秒；`/v1/config` 返回 `Cache-Control: public, max-age=0, s-maxage=30, stale-while-revalidate=60`。
- **`console-api` 响应压缩与不可变分片直出**：启用 `hono/compress` 压缩 `/api/*` 与 `/mcp`；历史已稳定会话（>5 分钟）回放流返回 `Cache-Control: private, max-age=300` 并支持 `maxChunks` 限幅；新增 `GET /api/replays/:sessionId/chunks/:chunkIndex` 透传 S3 原始 `.json.gz`（零服务端二次解压/重序列化）。
- **`static-server.mjs` 流式 Gzip 压缩与 `ETag`**：对静态资源开启 Gzip 压缩、强缓存（`/assets/*` 不可变）与 `ETag`/`304 Not Modified`，配合 Cloudflare 边缘 Brotli/Smart Tiered Cache 加速控制台与演示站首屏。

## 3. 发布自托管 SDK CDN 产物流程

每次发布新版 `@prooftrace/sdk-web` 后，构建并上传浏览器 ESM 产物到 R2 桶 `prooftrace-sdk-cdn`：

```bash
pnpm build
pnpm run build:sdk-cdn
# 产物位于 deploy/cloudflare/edge-ingest-worker/sdk-dist/
# 上传至 R2 key:
#   sdk/v<version>/prooftrace-sdk.mjs
#   sdk/latest/prooftrace-sdk.mjs
#   sdk/manifest.json
```

## 4. P2 已落地与进阶路线（面向中国大陆无代理终端）

### 4.1 已上线：腾讯云 EdgeOne 亚太直连采集与双线灾备（`ingest-cn.prooftrace.dev`）
- **边缘入口**：`ingest-cn.prooftrace.dev` 通过腾讯云 EdgeOne（全球可用区不含中国大陆、CNAME 灰云直连，开启 HTTP/2、Brotli 智能压缩），实测国内节点直连 Railway 新加坡源站（`x-railway-edge: sin1`），彻底规避 Cloudflare Free 绕行欧美的问题。
- **规则隔离**：通过规则引擎 `ingest-cn-nocache-v1` 对 `/v1/*` 与健康检查关闭节点缓存（确保多 Origin CORS 严格隔离），同时对 `/sdk/*` 保持 EdgeOne 边缘强缓存 + Brotli（整包 ~81.6 KB）。
- **边缘安全签名与地理透传**：在 EdgeOne 边缘函数挂载 [deploy/tencent-edgeone/edge-ingest-function/edgeone-function.js](../deploy/tencent-edgeone/edge-ingest-function/edgeone-function.js)（详见 [README](../deploy/tencent-edgeone/edge-ingest-function/README.md)），注入权威 `EO-Connecting-IP`、`x-geo-country`、`x-geo-region`、`x-pt-edge-asn` 并以共享 `EDGE_SIGNING_SECRET` 计算 HMAC-SHA256 签名，使腾讯云链路与 Cloudflare Worker 同样具备 `edge_observed` 高可信等级与真实地理位置/ASN 聚合能力。
- **SDK 选路与双活故障切换（`@prooftrace/sdk-web` / `sdk-react` / `sdk-nextjs`）**：
  - 保持默认 `region: 'global'`（`https://ingest.prooftrace.dev`）零破坏性兼容；
  - 国内业务站可直接指定 `endpoint: 'https://ingest-cn.prooftrace.dev'`（可选配 `fallbackEndpoints: ['https://ingest.prooftrace.dev']`），或使用 `region: 'cn'` / `region: 'auto'`；
  - 主端点连续出现 2 次瞬时网络错误 / 超时 / 5xx 时，在全量熔断前自动无缝切换至备用端点（遇 401/403 业务鉴权错误绝不切换）；`NetworkPlugin` 自动放行主端点与全部 `fallbackEndpoints`。

### 4.2 后续可选（有国内备案域名时）
- 国内业务方通过自有备案域名的同源反代（如 Next.js `withProofTrace({ proxyPath: '/__pt', region: 'cn' })`、Nginx、腾讯云 EdgeOne 国内节点）转发 `/__pt/v1/*`，免 CORS 预检并进一步压缩首包延迟至 50ms 以内。

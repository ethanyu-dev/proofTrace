# ProofTrace 数据采集与上报链路设计

本文档详细介绍 ProofTrace 的端到端采集链路、协议契约（`@prooftrace/protocol`）、核心统计与归因算法（身份缝合、活跃停留、时钟校准、异常指纹、API 无偏采样、Web Vitals 与挫败信号）、网关高防设计（`ingest-gateway`）、消费可靠性设计（`ingest-worker`）以及隐私合规边界。

- 系统总体架构与存储表设计请参阅 [系统架构设计](./architecture.md)
- 客户端 SDK 插件架构、传输与微前端录屏实现请参阅 [SDK 与构建期工具链设计](./sdk-design.md)

---

## 1. 端到端采集与入库全链路

ProofTrace 将采集流量严格拆分为 **结构化遥测通道（`/v1/e`）**、**视觉回放切片通道（`/v1/r`）** 与 **远程配置通道（`/v1/config`）** 三条路径，避免大体积录像阻塞高实时性的行为与异常事件。

```mermaid
sequenceDiagram
  autonumber
  participant SDK as 浏览器 SDK / Next.js Server
  participant GW as ingest-gateway
  participant RL as Redis Lua / 本地限流
  participant Q as Redis Streams / DirectAsync
  participant WK as ingest-worker
  participant CH as ClickHouse
  participant PG as PostgreSQL
  participant S3 as S3 / R2 / MinIO

  Note over SDK,GW: 1. 启动同步远程项目采样配置
  SDK->>GW: GET /v1/config (X-Api-Key)
  GW-->>SDK: 200 { project_id, config: { replay_mode, replay_sample_rate } }

  Note over SDK,CH: 2. 结构化事件批量上报 (/v1/e)
  SDK->>GW: POST /v1/e (JSON 或 Gzip, <=512KB, <=200条)
  GW->>GW: X-Api-Key 前置鉴权 + Origin 校验 + 流式大小限制 + Gunzip + Zod 校验
  GW->>RL: 三维限流 (Project QPS / Session Burst / Masked IP)
  GW->>GW: 时钟漂移校准 + URL/属性脱敏 + API路由归一化 + 2000基数防溢出
  GW->>Q: enqueue({ events, identities, schemas })
  GW-->>SDK: 202 { accepted, config } (Serverless 下经 waitUntil 立即返回)

  alt 容器 / K8s 模式 (Redis Streams)
    WK->>Q: XREADGROUP 批量拉取 + 定期 XAUTOCLAIM 恢复超时 PEL
    WK->>WK: 内存攒批 (2000行 或 1.5s) + 去重 identities / schemas / issues
    WK->>CH: insertEvents(asyncInsert=false) + upsertIdentityMappings
    WK->>PG: upsertEventSchemas (10m去重) + upsertErrorIssues (60s去重)
    WK->>Q: XACK (失败时单条毒丸隔离，超 5 次入 DLQ)
  else Serverless / 本地模式 (Direct)
    Q->>CH: insertEvents(async_insert=1) + upsertIdentityMappings
    Q->>PG: upsertEventSchemas + upsertErrorIssues
  end

  Note over SDK,S3: 3. rrweb 回放切片上报 (/v1/r)
  SDK->>GW: POST /v1/r (application/gzip <=2MB, 元数据在 X-* Headers)
  GW->>GW: 鉴权 + Origin + replay_mode 检查 + 回放三维限流 + 流式 Zip-Bomb 校验(<=15MB)
  par 并行持久化
    GW->>S3: putChunk(replays/{proj}/{date}/{sess}/{tab}_{idx}_{ts}.json.gz)
  and
    GW->>CH: insertReplayChunkMeta(...)
  end
  GW-->>SDK: 202 { accepted, object_key, byte_size, config }
```

---

## 2. 协议契约与事件模型（`@prooftrace/protocol`）

### 2.1 标准事件分类（10 大 `EventType`）

所有端侧与服务端遥测统一映射到 10 种强类型 `EventType`：

| `event_type` | 内置 `event_name` | 产生来源 | 关键结构化字段 / 扩展属性 |
| --- | --- | --- | --- |
| `$pageview` | `$pageview` | `LifecyclePlugin` / Next.js Router | `url_path`、`referrer_page`、`module_group`、`module_key`、`module_label`、`normalized_path`、`title` |
| `$pageleave` | `$pageleave` | `LifecyclePlugin`（切路由 / 隐藏 / `pagehide` / 微前端卸载） | `active_duration_ms`、`max_scroll_pct`、`leave_reason`、`active_start_ts`、`active_end_ts`、`wall_duration_ms` |
| `$heartbeat` | `$heartbeat` | `LifecyclePlugin`（30s 周期 / 60s 空闲暂停 / 子模块切换） | `active_duration_ms`、`max_scroll_pct`、`slice_reason`（`heartbeat` / `idle_pause` / `submodule_switch`）、`active_start_ts`、`active_end_ts` |
| `$subview` | `$subview` | `tracker.setSubModule()` / `useSubModule()` | `module_key`、`sub_module`、`prev_sub_module` |
| `custom` | 业务自定义事件名 / `$api_action` / `$overflow_event` | `tracker.track()` / `trackApiAction()` / `NetworkPlugin` | 无 Schema `props_str` + `props_num`；`$api_action` 携带 `method`、`api_route`、`is_mutation`、`biz_success`、`biz_error_code`、`category` |
| `$error` | `$js_error` / `$unhandled_rejection` / `$resource_error` / `$server_error` | `ErrorPlugin` / ErrorBoundary / React 19 / Next.js Server | `error_fingerprint`、`error_message`、`culprit`、`handled`、`stack`、`frames_json`、`debug_ids`、`component_stack`、`breadcrumbs` |
| `$network` | `$api_error` / `$api_biz_error` / `$api_slow` / `$api_request` | `NetworkPlugin`（Fetch / XHR 自动拦截） | `http_status`、`net_duration_ms`、`trace_id`、`api_route`、`method`、`sample_weight`、`biz_success`、`biz_error_code`、`error_body` |
| `$identify` | `$identify` | `tracker.identify()` / Server `identify()` | `identified_user_id` + 用户 traits，触发服务端写入 `identity_mappings` |
| `$vital` | `$web_vital` / `$long_task` / `$route_perf` | `VitalsPlugin` | `$web_vital`：`metric`、`value`、`rating`、`element_selector`；`$long_task`：`duration_ms`、`blocking_ms`、`script_url`；`$route_perf`：`from_module_key`、`route_change_ms`、`api_settle_ms` |
| `$frustration` | `$rage_click` / `$dead_click` | `FrustrationPlugin` | `target_selector`（无文本隐私安全选择器）、`target_tag`、`click_count` / `wait_ms`、`x`、`y` |

### 2.2 批量信封（`BatchEnvelope`）与协议硬约束

`/v1/e` 请求体遵循 `BatchEnvelopeSchema`（[`packages/protocol/src/validation.ts`](../packages/protocol/src/validation.ts)），将公共上下文提升至批次头部以减少冗余传输：

```jsonc
{
  "api_key": "pk_live_...",
  "sdk": { "name": "@prooftrace/sdk-web", "version": "0.4.0" },
  "sent_at": 1766287453000,
  "context": {
    "anonymous_id": "0194...",
    "user_id": "user_8848",
    "session_id": "0194...",
    "tab_id": "t_9a8b7c6d5e4f",
    "release": "my-app@1.4.2",
    "locale": "zh-CN",
    "timezone": "Asia/Shanghai",
    "screen": { "w": 1440, "h": 900, "dpr": 2 },
    "utm": { "source": "feishu", "campaign": "launch" }
  },
  "events": [
    {
      "event_id": "0194...",
      "seq_id": 12,
      "event_type": "custom",
      "event_name": "submit_order",
      "client_ts": 1766287451200,
      "url": "https://app.example.com/checkout",
      "path": "/checkout",
      "props": { "plan": "pro", "amount": 99 }
    }
  ]
}
```

| 防护项 | 协议上限 | 位置 |
| --- | --- | --- |
| 单批事件数 `MAX_EVENTS_PER_BATCH` | 200 条 | `validation.ts` / `EventTransport` 自动分片 |
| `/v1/e` 单请求体 `MAX_EVENT_BATCH_BYTES` | 512 KB（Gzip 解压上限 8 倍即 4 MB） | `ingest-gateway/src/app.ts` |
| 单事件属性 Key 上限 `MAX_PROPS_KEYS` | 64 个（单 Key ≤ 128 字符） | `sanitizeProperties()` |
| 单属性字符串长度 `MAX_PROP_STRING_LENGTH` | 2,048 字符（超长自动截断加 `...`） | `sanitizeProperties()` |
| `/v1/r` 回放切片压缩大小 `MAX_REPLAY_CHUNK_BYTES` | 2 MB | `ingest-gateway/src/app.ts` |
| `/v1/r` 回放切片解压大小 `MAX_REPLAY_DECOMPRESSED_BYTES` | 15 MB（流式 Zip-Bomb 拦截） | `safeGunzipStreamWithLimit()` |
| 单项目自定义事件名基数上限 | 2,000 个（超出折叠为 `$overflow_event`） | `ingest-gateway/src/app.ts` |

### 2.3 无 Schema 动态属性双 Map 拆分（`sanitizeProperties`）

为兼顾埋点灵活性与 ClickHouse 列式压缩效率，网关将 `props` 自动拆分为 `props_str` 与 `props_num`：

- **数值型（`number`，有限值）** → 写入 `props_num[key]`，支持直接聚合/分位数计算；
- **字符串（`string`）** → 截断至 2048 字符写入 `props_str[key]`；
- **布尔型（`boolean`）** → **双写**（`props_str[key] = 'true' | 'false'` 且 `props_num[key] = 1 | 0`），兼顾字符串筛选与数值求和；
- **嵌套对象/数组** → 安全 `JSON.stringify` 后截断写入 `props_str[key]`；
- **安全剔除与脱敏**：跳过 `__proto__` / `constructor` / `prototype` 防原型污染；匹配敏感 Key 正则（如 `password`、`secret`、`api_key`、`access_token`、`cookie`、`credit_card`、`cvv`、`ssn` 等）强制替换为 `[REDACTED]`。
- **动态 Schema 自动注册**：提取 `(project_id, event_name, prop_key, value_type)` 写入控制面 `event_schema_registry`（供控制台漏斗选事件用）；网关与 Worker 均维护 10 分钟 TTL 去重缓存（上限 5 万条），并在冷启动时预热已存在 Schema，避免高频重复 `UPSERT` 冲击 PostgreSQL。

---

## 3. 核心采集与分析算法设计

### 3.1 身份与会话生命周期管理

客户端 `IdentitySessionManager`（[`packages/sdk-web/src/ids.ts`](../packages/sdk-web/src/ids.ts)）维护五元组标识：

1. **`anonymous_id`（设备匿名标识）**：采用 **RFC 9562 UUIDv7**（48 位毫秒时间前缀 + 加密随机数，天然时间有序），同时持久化到 First-Party Cookie（`_pt_anon_id`，`Max-Age=365d`，`SameSite=Lax`）与 `localStorage`，支持通过 `cookieDomain` 跨子域共享。
2. **`user_id`（业务实名标识）**：调用 `tracker.identify(userId, traits)` 后写入 `localStorage` 并立即 `flush` `$identify` 事件；网关在提取 `context.user_id` 或 `$identify.props.identified_user_id` 时同步产出 `IdentityMapping`，写入 ClickHouse `identity_mappings` 供 `identity_dict` 零 UPDATE 归并历史匿名数据。
3. **`session_id`（会话标识）**：同样为 UUIDv7，写入 Cookie + `localStorage`，在满足以下任一条件时自动轮换并触发插件 `onSessionRotated()`：
   - 距离上次活跃超过 `sessionTimeoutMs`（默认 30 分钟滑动窗口）；
   - 跨自然日（年/月/日变化）；
   - 落地页 `utm_source` 发生变化；
   - 同一浏览器的其他 Tab 已经轮换会话或登出重置（每次 `touchAndNextSeq` 自动与 `localStorage` 同步 `session_id`、`anonymous_id`、`user_id`，防止 Tab A 登出后 Tab B 串号）。
4. **`tab_id`（标签页隔离标识）**：仅保存在 `sessionStorage`（`_pt_tab_id`），确保多 Tab 并行操作时 `rrweb` DOM 快照与增量 Diff 严格隔离，互不污染。
5. **`seq_id`（会话内单调递增序号）**：随每条事件递增，用于在毫秒时间戳相同的情况下保证绝对因果顺序。
6. **登出隔离（`await tracker.reset()`）**：先 `flush` 清空旧用户待发事件，再清除 `user_id`、清空面包屑，并**同时轮换 `anonymous_id` 与 `session_id`**，杜绝共用浏览器场景下的跨账号数据污染。

### 3.2 真实活跃停留时长与多 Tab 去重

传统仅靠 `pageleave - pageview` 会因用户切去其他窗口或离开电脑而严重虚高。`LifecyclePlugin`（[`packages/sdk-web/src/plugins/lifecycle.ts`](../packages/sdk-web/src/plugins/lifecycle.ts)）采用状态机精确计量活跃切片：

- **交互信号驱动**：以 500ms 节流捕获 `pointerdown`、`keydown`、`mousemove`、`wheel`、`touchstart`、`input`、`change`、`scroll`（捕获阶段监听，可穿透 Ant Design `<Content>` 等内部滚动容器，并支持配置 `interactionRoot` 监听 Wujie `ShadowRoot`）。
- **空闲与可见性双闸门**：
  - 每 5 秒检查空闲状态：若页面虽 `visible` 但超过 `idleTimeoutMs`（默认 60s）无交互，截断活跃区间至 `lastInteractionTs + idleTimeoutMs` 并立即发出 `slice_reason=idle_pause` 的 `$heartbeat`，暂停计时直到下次交互。
  - 每 30 秒（`heartbeatIntervalMs`）发出增量 `$heartbeat` 切片，携带精确区间 `[active_start_ts, active_end_ts]`，避免标签页崩溃或强杀导致长停留全部丢失。
  - 发生 SPA 路由切换（`pushState`/`replaceState`/`popstate`/`hashchange`，过滤 <100ms 瞬时重定向）、子模块切换（`setSubModule`）、`visibilitychange(hidden)`、`pagehide` 或微前端 `unmount()` 时，立即结算最后一段活跃切片发出 `$pageleave`（250ms 内防 `visibilitychange` + `pagehide` 重复发 0ms 离开事件）。
- **多 Tab 并发区间合并去重**：查询层对同一用户的全部 `[active_start_ts, active_end_ts]` 切片执行 `mergeActiveIntervals()` 区间合并算法，消除同时打开多个可见分屏/标签页造成的活跃时间翻倍，输出真实的 `deduped_active_ms`（同时保留 `raw_active_ms` 与 `wall_span_ms` 供对照）。

### 3.3 时钟漂移校准与回放时间轴同步

客户端系统时钟可能快/慢于服务器数分钟甚至数年，而 `rrweb` 录屏帧全部打在客户端时钟上。[`packages/protocol/src/clock.ts`](../packages/protocol/src/clock.ts) 通过“双时间戳”彻底解决这一矛盾：

1. **服务端分析时间校准（`calibrateEventTimestamp`）**：
   - 计算偏差 `skew = |serverRecvTs - envelope.sent_at|`；
   - 若 `skew <= 5000ms`（容差内），采用 `client_ts`；
   - 若 `skew > 5000ms`（客户端时钟漂移），用相对龄重算服务端真实 UTC 时间：`event_time = serverRecvTs - max(0, sent_at - client_ts)`；
   - 护栏兜底：不允许超过 `serverRecvTs + 1000ms`（未来时间），也不允许早于 `serverRecvTs - 7 days`（最大离线队列龄）。
2. **回放定位精准对齐（`computeReplaySeekOffsetMs`）**：
   - 入库时完整保留原始未校准的 `client_ts`；
   - 控制台点击时间轴任意事件时，直接以 `max(0, targetEvent.client_ts - replay.start_client_ts - 2000)` 计算 `rrweb-player` 跳转偏移量，**无论客户端时钟漂移多少小时，均保证精准回退至事故发生前 2 秒开始播放**。

### 3.4 异常聚类指纹与回归判定

- **跨引擎堆栈解析与标准化**（`ErrorPlugin`）：兼容 V8（Chrome/Edge）、Gecko（Firefox）与 WebKit（Safari）堆栈格式，解析前 12 帧并自动标记 `in_app`（排除 `node_modules`、浏览器插件、`@prooftrace/sdk-*` 等框架噪声帧）。
- **抗噪声聚类指纹**：
  - 对错误消息执行 `normalizeErrorMessageForFingerprint`：将 UUID → `<uuid>`、URL → 仅保留脱敏路径、Hex → `<hex>`、长哈希 → `<hash>`、多位数字 → `<id>`；
  - 对主帧文件路径执行 `normalizeFrameFileForFingerprint`：剥离域名、查询串与 Vite/Rollup/Webpack 内容哈希（如 `/assets/App-By7vQlpE.js` → `/assets/App.js`），实现**跨发布版本自动聚为同一个 Issue**；
  - 计算 `err_${fnv1aHex(eventName|errorName|normalizedMsg|fn@normalizedFile)}`（支持 `beforeFingerprint` 自定义覆写）。
- **风暴限流与面包屑现场**：每会话每指纹每分钟上限 5 条防死循环报错打爆流量；每条错误自动附带最近 15 条面包屑（含 `ConsolePlugin` 捕获的 `warn/error`、导航、网络与自定义事件，裁剪至 ≤1900 字符）以及匹配到的 `window._debugIds`。
- **已解决 Issue 回归判定**（`shouldFlipResolvedToRegressed`）：当状态为 `resolved` 的 Issue 收到新事件时，忽略发生时间早于 `resolved_at` 的离线延迟事件；若来自不同于 `resolved_in_release` 的新版本，或在解决 10 分钟（`REGRESSION_GRACE_MS`）后再次出现，自动将状态翻转为 `regressed`，触发 `error_regression` 告警。

### 3.5 API 健康度无偏采样与路由归一化

前端 API 监控如果只报错误与慢请求，就缺少健康请求分母，无法计算真实错误率与整体 P95 延迟；全量上报又会带来极高成本。`NetworkPlugin` 采用 **分层逆概率采样（Stratified Inverse-Probability Sampling）** 解决该问题：

- **100% 捕获异常与慢请求**：HTTP `status === 0` 或 `>= 400`（`$api_error`）、经 `inspectJsonError` 判定的 HTTP 200 业务错误（`$api_biz_error`）、耗时超过 `slowThresholdMs` 的慢请求（`$api_slow`）全部以 `sample_weight = 1` 上报；
- **健康快请求按比例无偏采样**：根据 `healthSampleRate`（如 `0.1`，支持通过 `/v1/config` 下发）对健康快请求（`$api_request`）采样，并写入逆概率权重 `sample_weight = 1 / rate`（如 `10`）；
- **加权聚合口径**：ClickHouse `api_hourly_agg_mv` 计算 `weighted_requests = SUM(sample_weight)`，由此推算出接近真实的综合错误率、5xx 率、业务错误率以及 `quantilesTDigest` 延迟分布；
- **路由模板防基数爆炸（`normalizeApiRoute`）**：确定性替换路径中的动态实体段——保留 `v1`/`v2.0` 版本号，将 UUID → `:uuid`、纯数字/24 位 ObjectId/带前缀实体 ID（如 `ord_982341`）→ `:id`、长十六进制 → `:hash`、长随机 Token → `:token`，并完整保留 GraphQL/RPC 操作后缀（如 `/graphql::UpdatePricingRule`）。同时自动提取 W3C `traceparent`（或 `x-trace-id` / `x-request-id`），结合项目 `trace_url_template` 直达后端 APM 链路。

### 3.6 Core Web Vitals、LoAF 与软路由性能

`VitalsPlugin`（[`packages/sdk-web/src/plugins/vitals.ts`](../packages/sdk-web/src/plugins/vitals.ts)）零外部依赖基于原生 `PerformanceObserver` 实现：

- **Google Core Web Vitals 标准口径**：
  - `TTFB`（Navigation Timing，扣除 prerender `activationStart`）与 `FCP`（忽略后台启动标签页）；
  - `LCP`（记录最大元素脱敏选择器与资源 URL，在首次 `keydown`/`pointerdown` 或页面隐藏时定稿）；
  - `CLS`（严格遵循 1 秒间隔 / 5 秒最大窗口的 Session Window 累加最大值算法，排除 `hadRecentInput`）；
  - `INP`（按 `interactionId` 归并取最大耗时，页面隐藏时按 98 百分位即每 50 次交互跳过 1 个极端离群值计算）；
  - 采样采用基于 `session_id` 的确定性 FNV-1a 哈希，保证同一会话内所有指标要么全采要么全不采。
- **主线程卡顿归因（LoAF / LongTask）**：优先监听 `long-animation-frame`（降级 `longtask`），提取耗时最高的阻塞脚本 `script_url`、`source_fn`、`invoker_type`，每分钟限流 10 条（`maxLongTasksPerMin`）上报 `$long_task`。
- **SPA / Wujie 软路由耗时（`$route_perf`）**：监听内部 `$pageview` 切换，通过双 `requestAnimationFrame` 捕获首帧绘制完成耗时 `route_change_ms`，并联动 `$network` 事件在 1.2s 网络静默窗口（最长 6s 封顶）后结算 `api_settle_ms` 及期间的 `long_task_count` / `total_blocking_ms`；业务也可在关键数据就绪时主动调用 `tracker.markRouteReady()` 提前精准定稿。

### 3.7 挫败信号检测与录屏联动

`FrustrationPlugin`（[`packages/sdk-web/src/plugins/frustration.ts`](../packages/sdk-web/src/plugins/frustration.ts)）兼容主文档与 Wujie `ShadowRoot`（通过 `composedPath()` 解析真实点击目标，且自动过滤 `range`/`checkbox`/`canvas`/`video` 与标记了 `data-pt-no-frustration` 的高频控件）：

- **连点挫败（`$rage_click`）**：在 `1000ms` 时间窗且 `30px` 欧氏距离半径内连续点击 ≥ `3` 次即触发，同一选择器 3 秒冷却防刷屏。
- **无响应点击（`$dead_click`）**：点击非禁用的可交互元素（`button`、`a[href]`、`role="button|tab|menuitem|link"`、`[data-testid]` 等）后，记录当前 DOM 变更序号（`MutationObserver`）、网络/路由序号、输入序号与 `location.href`；若 `1500ms` 后四项信号均无变化（且期间未触发 `$rage_click`），立即上报 `$dead_click`。
- **与回放联动**：在 `on_error` 录屏模式下，默认开启 `triggerOnFrustration: true`，捕获到 `$rage_click` 或 `$dead_click` 时自动将过去 60 秒环形缓冲回溯上传，让研发直接看到用户“点不动”的完整现场。

---

## 4. 采集网关（`ingest-gateway`）高可用与防御设计

[`apps/ingest-gateway/src/app.ts`](../apps/ingest-gateway/src/app.ts) 承担直接面向公网流量的接入与清洗职责，核心防御链路按代价从低到高逐层拦截：

1. **快速路径前置鉴权（Fail-Fast Auth）**：当请求携带 `X-Api-Key` Header 时，在读取 Body、Gunzip 解压和 JSON 反序列化**之前**即完成 Project 查找与 Origin 校验，彻底阻止非法 Key 洪水消耗 CPU 解压资源。
2. **双层独立项目缓存**：
   - 正向缓存 `projectCache`（TTL 30s）；
   - 独立负向缓存 `negativeKeyCache`（TTL 10s，上限 5,000 条 FIFO 淘汰），**物理隔离于正向缓存之外**，确保恶意随机 Key 扫描绝不会把合法项目逐出缓存或打穿 PostgreSQL。
3. **流式请求体限额与 Zip-Bomb 防护**：不信任可伪造的 `Content-Length`，使用 `ReadableStream` 逐块累加字节数，超过 512KB（`/v1/e`）或 2MB（`/v1/r`）立刻 `reader.cancel()` 返回 `413`；Gzip 解压统一经由 `safeGunzipStreamWithLimit` 异步流式解压并强制字节上限，防主线程阻塞与内存爆破。
4. **三维混合分布式限流（`HybridRateLimiter`）**：
   - 当配置 Redis 时，通过单次原子 Lua 脚本（`consumeRateLimit`）在多副本 K8s 网关间共享令牌桶配额；若 Redis 瞬断，自动静默降级至本地内存令牌桶 5 秒，**绝不因限流组件抖动造成采集不可用**。
   - `/v1/e` 三维配额：项目级 `project.rate_limit_qps`（突发 3x）、单会话 `25 events/s`（突发 100）、脱敏 IP `50 req/s`（突发 150）。
   - `/v1/r` 三维配额：单会话 `0.5 chunk/s`（突发 25）、项目级 `20 chunk/s`（突发 100）、脱敏 IP `5 chunk/s`（突发 30）。
   - `/v1/config` 限流：脱敏 IP `30 req/s`（突发 100）。
5. **基数爆炸保护（Cardinality Guardrail）**：单项目自定义事件名默认封顶 2,000 个；超出后将新事件折叠为 `$overflow_event`，原名称保留在 `props_str['$original_event_name']`，并立即触发 `PROJECT_OVERFLOW_EVENTS` 运维告警提示排查业务是否误将动态 ID 拼入事件名。
6. **远程配置 Piggyback 下发**：除独立 `GET /v1/config`（`Cache-Control: no-store`）外，每次 `POST /v1/e` 与 `POST /v1/r` 的 `202` 响应体均顺带返回最新 `config: { replay_mode, replay_sample_rate }`，实现在控制台修改项目采样率后无需重启业务即可热生效。
7. **Serverless 零等待返回**：在支持 `c.executionCtx.waitUntil()` 的运行时（如 Vercel / Cloudflare Workers），立即返回 `202 Accepted` 并在后台完成持久化。

---

## 5. 异步消费管道（`ingest-worker`）可靠性设计

在容器与 Kubernetes 生产部署中，[`apps/ingest-worker/src/worker.ts`](../apps/ingest-worker/src/worker.ts) 作为 Redis Streams Consumer Group 消费者保障高吞吐与不丢数据：

```mermaid
stateDiagram-v2
  [*] --> Poll: XREADGROUP (COUNT 100, BLOCK 1000ms)
  Poll --> Buffer: 入内存缓冲 + 合并去重 identities/schemas
  Buffer --> Poll: 未达阈值 (<2000条 且 <1.5s)
  Buffer --> FlushBatch: 达攒批阈值 (size / timeout / shutdown)
  FlushBatch --> Ack: ClickHouse 写入成功 + PG 最佳努力同步
  Ack --> Poll: XACK 释放 PEL
  FlushBatch --> PoisonIsolate: 整批 ClickHouse 写入失败 (messages > 1)
  PoisonIsolate --> PartialAck: 逐条重放：健康消息落盘并 XACK
  PartialAck --> PEL: 坏消息留守 PEL
  PEL --> Reclaim: 每 15s XAUTOCLAIM 空闲 > 30s 消息
  Reclaim --> Buffer: 投递次数 < 5 次，重新进入缓冲
  Reclaim --> DLQ: 投递次数 >= 5 次，写入 DLQ 死信流并 XACK + 告警
```

核心工程机制：
- **ClickHouse 友好攒批**：默认攒满 `2000` 条事件或满 `1.5s`（`BATCH_FLUSH_SIZE` / `BATCH_FLUSH_MS`）触发一次同步批量写入（`asyncInsert: false`），并在批内按 `(project_id, anonymous_id)` 去重身份映射，配合 10 分钟 Schema 缓存与 60 秒 Error Issue 缓存显著降低 PostgreSQL 写放大。
- **控制面故障不阻塞主链路**：分析事件落盘 ClickHouse 成功后，若控制面 `upsertEventSchemas` 或 `upsertErrorIssues` 临时失败，仅记录告警与错误指标，**继续执行 `XACK`**，避免重放导致 ClickHouse 事件重复。
- **毒丸隔离（Poison-Pill Isolation）**：当一批包含多条流消息的 ClickHouse 写入失败时，Worker 自动退化为逐条消息独立重放——健康的项目消息正常入库并 `XACK`，仅真正异常的毒丸消息留守 PEL，彻底杜绝“一条坏数据拖垮全集群”。
- **PEL 自动接管与死信队列（DLQ）**：每 15 秒扫描空闲超过 30 秒的未确认消息（`XAUTOCLAIM`），支持 Worker 崩溃重启后自动续传；同一消息累计投递达到 `maxDeliveries`（默认 5 次）或 JSON 损坏时，转存至 `${streamKey}:dlq`（带 `original_id`、`reason`、`deliveries`、`failed_at`）并发送飞书运维告警。
- **指数退避与优雅停机**：连续失败时按 $1\text{s} \times 2^{\min(4, \text{errors})}$（封顶 15s）退避；收到停机信号时主动 `flushPending('shutdown')` 确保零丢失。

---

## 6. 隐私脱敏与合规设计

ProofTrace 在协议层、SDK 端、网关端与控制台提供四道隐私防线，满足 GDPR / PIPL 合规要求：

1. **URL 全链路脱敏（`sanitizeUrl`）**：客户端采集与服务端入库双向执行——移除 URL 内嵌 `username:password`、对 Query 参数及 Hash 路由/OAuth Implicit Fragment（如 `#access_token=...`、`#/reset?token=...`）中命中 30+ 敏感键或包含 `token/secret/password/passwd` 的值统一替换为 `[REDACTED]`。
2. **IP 脱敏不落盘（`maskIpAddress`）**：网关仅在内存中基于脱敏后的 IPv4 `/24`（如 `1.2.3.0`）或 IPv6 `/48`（如 `2001:db8:abcd::`）执行限流，**原始 IP 地址永不写入 ClickHouse 或 PostgreSQL**；地理位置仅从边缘代理标准头（Cloudflare / Vercel Geo Headers）读取国家与地区代码。
3. **DOM 与录屏隐私保护**：
   - `buildSanitizedSelector` 生成 Web Vitals / 挫败信号选择器时**绝不读取 `textContent` 或 `input.value`**，且自动剔除 Tailwind/CSS-in-JS 随机哈希类名；
   - `rrweb` 默认 `maskAllInputs: true` 遮蔽所有表单输入，并支持 `rr-block`、`rr-mask`、`rr-ignore` 及自定义 CSS 选择器；在微前端共享 Host Bridge 下，多子应用隐私配置按**最严策略（Privacy-Strict Merge）**合并。
4. **被遗忘权数据清除**：项目 Owner 或平台管理员可调用 `DELETE /api/privacy/actor/:actorId`（或在用户旅程「数据管理」面板触发），级联删除该用户关联的全部匿名 ID、ClickHouse 历史事件、身份映射、`replay_chunks_meta` 以及 S3/R2 上的全部 `.json.gz` 录像对象。

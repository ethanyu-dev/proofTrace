# ProofTrace SDK 与构建期工具链设计

本文档全面阐述 ProofTrace 客户端 SDK 家族与构建期工具链的设计理念、分层架构、插件微内核、传输可靠性、`rrweb` 回放与微前端录制架构、React/Next.js 框架集成以及 Hidden SourceMap 自动化流水线。

- 系统总体架构与后端存储请参阅 [系统架构设计](./architecture.md)
- 上报协议、限流清洗与消费管道请参阅 [数据采集与上报链路设计](./collection-design.md)
- 多品牌微前端真实业务最小侵入示例请参阅 [admin-cloudplatform 接入指南](./admin-cloudplatform-integration.md)

---

## 1. SDK 家族分层架构

ProofTrace 客户端生态按照“协议底座 → 浏览器微内核 → 框架适配 → 构建期符号化”四层解耦，确保每个包职责单一、按需引入、无冗余体积：

```mermaid
flowchart TB
  subgraph Core["基础协议层"]
    PROTO["@prooftrace/protocol\n类型契约 · URL/属性脱敏 · 路由归一化 · Web Vitals 阈值"]
  end

  subgraph Browser["零框架浏览器微内核"]
    WEB["@prooftrace/sdk-web\nBehaviorTracker (TrackerKernel) + IdentitySessionManager + EventTransport"]
    P1["NetworkPlugin"]
    P2["ConsolePlugin"]
    P3["ErrorPlugin"]
    P4["LifecyclePlugin"]
    P5["VitalsPlugin"]
    P6["FrustrationPlugin"]
    P7["ReplayPlugin (+ MicroFrontend)"]
    WEB --> P1 & P2 & P3 & P4 & P5 & P6 & P7
  end

  subgraph Frameworks["框架一等公民适配层"]
    REACT["@prooftrace/sdk-react\nStrictMode 单例 · ProofTraceProvider · Typed Hooks\nErrorBoundary · React 19 Root Handlers · data-pt-event"]
    NEXT_C["@prooftrace/sdk-nextjs (Client)\nProofTraceNextProvider · 动态路由归一化 · SSG/ISR 友好"]
    NEXT_CFG["@prooftrace/sdk-nextjs/config\nwithProofTrace() 同源反代 /__pt/v1/* + Release SHA 注入"]
    NEXT_S["@prooftrace/sdk-nextjs/server\n零 DOM ServerTracker · Cookie 会话串联 · instrumentation.ts"]
  end

  subgraph Build["构建期符号化工具链"]
    CLI["@prooftrace/cli\nsourcemaps upload (CLI & API)"]
    VITE["@prooftrace/cli/vite\nHidden SourceMap + debugId 注入 + 自动上传清理"]
  end

  PROTO --> WEB
  PROTO --> NEXT_S
  WEB --> REACT
  REACT --> NEXT_C
```

| 包名 | 适用场景 | 体积与依赖策略 |
| --- | --- | --- |
| `@prooftrace/sdk-web` | 原生 HTML / Vue / Svelte / 微前端子应用 / 通用浏览器 | 零框架依赖，核心依赖仅 `@prooftrace/protocol`、`rrweb`、`fflate` |
| `@prooftrace/sdk-react` | React 18 / 19 SPA（Vite / Webpack / CRA） | 薄封装层，peerDependency `react >= 18` |
| `@prooftrace/sdk-nextjs` | Next.js App Router / 全栈应用 | 多入口拆分（`.` / `./config` / `./server`），其中 `./server` 与 `./config` **零 DOM、零 `rrweb` 依赖**，可安全运行于 Node.js / Edge Runtime |
| `@prooftrace/cli` | CI/CD 构建流水线与 Vite 工程 | 纯 Node.js 工具，负责构建期生成 `debugId`、Gzip 并发上传并删除生产 `.map` |

---

## 2. 核心设计哲学

1. **永不破坏宿主业务（Fail-Safe Isolation）**：
   - 所有插件回调、事件监听器、跨 Realm DOM 遍历与自定义 Hook（`routeResolver`、`beforeFingerprint`、`normalizeEndpoint`、`inspectJsonError`）均包裹独立 `try/catch`；
   - `EventTransport` 在构造函数中**先于 `NetworkPlugin` 快照原生 `window.fetch`**，且 `NetworkPlugin` 自动忽略指向自身采集端点（`/v1/e`、`/v1/r`、`/v1/config`）的请求，彻底杜绝自采集死循环；
   - `NetworkPlugin` 检查错误响应体或 HTTP 200 业务 JSON 时，始终在 `res.clone()` 上异步读取，并自动跳过 SSE / NDJSON 流式响应，**绝不阻塞业务 `await fetch()` 返回**；
   - 完整实现 `teardown()` 与 `unmount()`，还原所有 Monkey-Patch（且仅当当前引用仍为本实例的 wrapper 时才还原，避免破坏其他监控 SDK 的链式包装）。
2. **默认低成本 + 远程热控**：
   - 默认采样配置偏向生产省成本（如 `replay.mode: 'on_error'` 仅在异常/挫败/自定义事件触发时回溯上传，节省 85%+ 存储带宽）；
   - `ConsolePlugin` 仅写入内存面包屑环，**零独立事件上报开销**；
   - 支持从控制面热同步采样配置，同时允许业务代码显式覆盖。
3. **默认合规**：
   - 自动清洗 URL 敏感参数与 Hash、默认遮蔽录屏输入框、选择器永不采集元素文本。

---

## 3. `@prooftrace/sdk-web` 微内核与插件体系

### 3.1 `BehaviorTracker` 微内核（`TrackerKernel`）

[`packages/sdk-web/src/core.ts`](../packages/sdk-web/src/core.ts) 实现了高度解耦的微内核，自身只负责四件事，将具体采集能力全部委托给插件：

1. **统一上下文与事件管线（`enqueueEvent`）**：自动为每条事件生成 UUIDv7 `event_id`、单调 `seq_id`、检查并触发跨 Tab 会话轮换（`onSessionRotated`），自动合并 `globalProps` + 当前 `LifecyclePlugin` 的模块上下文（`normalized_path`、`module_group`、`module_key`、`module_label`、`sub_module`），再送入 `EventTransport` 队列。
2. **内存面包屑环（`breadcrumbs`，容量 50 条）**：统一汇聚导航、自定义事件、网络请求、Console `warn/error`、挫败交互与错误现场；异常发生时由 `ErrorPlugin` 截取最近 15 条随错误上报。
3. **内部事件总线（`onEvent`）**：事件入队后同步广播给订阅插件，实现插件间松耦合协作：
   - `VitalsPlugin` 订阅 `$pageview` 与 `$network` → 自动测量 SPA/Wujie 软路由切换与接口收敛耗时；
   - `FrustrationPlugin` 订阅 `$network` 与 `$pageview` → 作为点击产生有效响应的判断依据（消除 `$dead_click` 误报）；
   - `ReplayPlugin` 订阅 `$error`、`$network(status=0|>=400)`、`$frustration` 与自定义 `triggerEvents` → 在 `on_error` 模式下即时触发 60 秒回溯上传。
4. **插件生命周期接口（`TrackerPlugin`）**：

```ts
export interface TrackerPlugin {
  readonly name: string;
  setup(kernel: TrackerKernel): void;
  teardown?(): void;
  onReset?(): void;           // 登出 reset() 时重置限流器与缓冲
  onSessionRotated?(): void;  // 会话超时/跨日轮换时重置切片序号与缓冲
  onFlush?(useBeacon?: boolean): void | Promise<void>; // 卸载/冲刷前收敛在途数据
}
```

### 3.2 内置 7 大插件的精确注册顺序

内核按严格顺序装配内置插件，确保依赖与拦截次序无竞态：

| 顺序 | 插件 | 核心职责与设计亮点 |
| :---: | --- | --- |
| 0 | `EventTransport`（内核前置初始化） | 在任何插件前捕获未污染的原生 `window.fetch` |
| 1 | `NetworkPlugin` | 拦截 `window.fetch` 与 `XMLHttpRequest.prototype.{open,send}`；自动忽略 `AbortError`；支持 `healthSampleRate` 无偏采样、`inspectJsonError` 捕获 HTTP 200 业务错、`captureMutations` 自动记录写操作、`onFlush` 最多等待 50ms/250ms 收敛在途 `res.clone()` 解析 |
| 2 | `ConsolePlugin` | 包装 `console.warn` / `console.error`（可配置 `levels`），带防重入锁 `capturing` 并忽略 `[BehaviorTracker]`/`[ProofTrace]` 内部日志，仅写入面包屑环 |
| 3 | `ErrorPlugin` | 捕获阶段监听 `window.error`（同时捕获 JS 异常与 `<script>/<img>/<link>` 资源加载失败）与 `unhandledrejection`；跨引擎栈解析 + 去噪指纹 + 5 条/分限流 + `ignoreErrors`/`denyUrls`/`beforeFingerprint` + 收集 `window._debugIds` |
| 4 | `LifecyclePlugin` | 劫持 `history.pushState/replaceState` 与 `popstate/hashchange`；采集初始 `$pageview`、30s 活跃 `$heartbeat`、60s 空闲暂停、内部滚动容器深度、`$subview` 子模块切片及 `$pageleave` |
| 5 | `VitalsPlugin` | 零依赖 `PerformanceObserver` 采集 `TTFB/FCP/LCP/CLS/INP`、LoAF 主线程长任务与 `$route_perf` 软路由性能，提供 `markRouteReady()` |
| 6 | `FrustrationPlugin` | 兼容主文档与 `ShadowRoot` 的 `$rage_click`（时间+半径聚类）与 `$dead_click`（DOM/网络/输入/路由四信号联动判定） |
| 7 | `ReplayPlugin` | 驱动 `rrweb` 录屏、8s 切片压缩、4 种录制模式（含 `on_error` 60s 环形缓冲）与微前端三层录制策略 |

开发者亦可通过 `config.plugins` 或 `tracker.use(customPlugin)` 挂载自定义插件（如业务性能打点、Redux/Pinia 状态面包屑等）。

---

## 4. 高可靠传输层（`EventTransport`）与远程配置同步

[`packages/sdk-web/src/transport.ts`](../packages/sdk-web/src/transport.ts) 围绕“不丢数、低耗电、零预检、可离线恢复”设计了分层投递机制：

### 4.1 批量调度与通道自适应

```mermaid
flowchart TD
  EQ["事件入队 enqueue()"] --> Check{"达到 batchSize (15)\n或 3s 定时器\n或页面隐藏/卸载?"}
  Check -- "是" --> Slice["按协议上限 200条/包 切分"]
  Slice --> Mode{"useBeacon == true\n且字节 <= 60KB?"}
  Mode -- "是 (pagehide / visibilitychange)" --> Beacon["navigator.sendBeacon\n(Blob text/plain 免 CORS 预检)"]
  Beacon -- "成功" --> Done["完成"]
  Beacon -- "失败/不可用" --> Fetch
  Mode -- "否" --> Gzip{"非 Beacon 且\nUTF-8 > 1KB?"}
  Gzip -- "是" --> Comp["优先 off-thread CompressionStream('gzip')\n降级 fflate.gzipSync(level:6)"] --> Fetch
  Gzip -- "否" --> Fetch["原生 nativeFetch POST /v1/e\n(<=60KB 时开启 keepalive:true)"]
  Fetch --> Status{"HTTP 状态码"}
  Status -- "200 / 202" --> Sync["重置退避计数\n解析响应中远程 config"] --> Done
  Status -- "其他 4xx (非 429)" --> Drop["不可重试校验错误，丢弃"]
  Status -- "429 / 5xx / 网络异常" --> IDB["持久化至 IndexedDB\nprooftrace_offline_v1 (最多50批)"] --> Retry["指数退避调度重试\nmin(60s, 2s*2^n + jitter) 或 Retry-After"]
```

关键工程细节：
- **卸载时序防中断**：`BehaviorTracker.flush(true)` 在 `pagehide`/`visibilitychange(hidden)` 时，**第一时间同步触发事件队列的 `sendBeacon`**，再并发等待各插件的 `onFlush(true)`（如回放异步 Gzip 封片），防止异步压缩尚未完成前浏览器终止页面导致结构化事件丢失。
- **60KB `keepalive` 安全红线**：浏览器对 `sendBeacon` 和 `fetch({ keepalive: true })` 强制限制 64KB UTF-8（超限会直接抛 `TypeError`）。传输层统一在 `60 KB` 阈值处动态开关 `keepalive`，保证大包正常发送不报错。
- **非破坏式 IndexedDB 离线重放**：`OfflineIdbQueue` 使用 `peekAll()` 读取待补发批次，**仅在服务端返回 200/202 确认后才调用 `deleteKey(id)`**，中途遇错立即中止并安排下次退避重试，同时监听浏览器 `online` 事件瞬间恢复补发，确保第 2～N 批数据绝不会在二次断网时丢失。

### 4.2 远程配置热同步与本地覆盖锁

- 初始化时（`remoteConfig !== false`）拉取 `GET /v1/config`，并在后续每次 `/v1/e` 与 `/v1/r` 响应中自动消费服务端返回的 `config` 字段（支持热更新 `replay_mode`、`replay_sample_rate`、`network_health_sample_rate`、`vitals_sample_rate`、`replay_trigger_on_frustration`、`error_ignore_patterns`）。
- 若有效状态未变化（例如 `always` 切到已命中的 `sample`），`ReplayPlugin.setConfig` 采取**无中断原地切换**，不会重启 `rrweb` 丢帧。
- 若业务方主动调用 `tracker.setReplayMode()` / `tracker.setReplayConfig()`，内核置位 `localReplayOverride = true`，锁定本地配置不再被远端覆盖。

---

## 5. `rrweb` 会话回放与微前端录制架构

### 5.1 四种录制模式与 `on_error` 60 秒环形缓冲

[`packages/sdk-web/src/plugins/replay.ts`](../packages/sdk-web/src/plugins/replay.ts) 围绕成本与排障保真度的平衡提供 4 种模式：

| 模式 | 行为 | 成本与适用场景 |
| --- | --- | --- |
| `off` | 不启动 `rrweb` | 零开销，仅采集结构化事件 |
| `always` | 全量持续录制，每 8s 封片并 Gzip 上传 | 100% 录像覆盖，适合内测/核心后台/演示站 |
| `sample` | 按 `session_id` FNV-1a 确定性哈希与 `sampleRate` 决定整段会话是否录制 | 固定比例抽样，适合大规模 C 端产品体验洞察 |
| `on_error`（推荐默认） | 本地持续录制但不上传，维护 `60s` 环形缓冲（每 30s 自动 `checkout` 补全量快照）；一旦捕获 `$error`、HTTP 故障、挫败信号或 `triggerEvents`，立即按时间序回溯上传过去 60s 缓冲，并继续实时上传后续 `30s`（`postTriggerMs`），结束后自动回落缓冲态 | **节省 85%+ 流量与 S3 成本**，同时完整保留事故前因后果 |

**环形缓冲关键保障机制**：
- **关键帧锚点保护（`pruneRingBuffer`）**：淘汰过期切片时，只有当队列中存在更新的 `hasFullSnapshot === true` 切片时才会安全裁剪其前面的旧切片，确保缓冲队列头部**永远以可独立解码的 `Meta + FullSnapshot` 关键帧开头**；
- **防 OOM 硬上限**：缓冲队列强制封顶 `20` 个切片 / `25,000` 条 `rrweb` 事件，防止极端 DOM 高频变更撑爆浏览器标签页内存；
- **串行回溯上传链（`retroactiveFlushChain`）**：并发触发多个错误时通过 Promise 链串行上传历史切片，杜绝乱序。

### 5.2 微前端三层自适应录制策略（Wujie / qiankun / iframe）

在微前端场景（尤其是 **Wujie** 将子应用 JS 隔离在隐藏的 `0×0` 沙箱 `iframe`、而将真实渲染 DOM 挂载于宿主页面 `<wujie-app>` 的 `ShadowRoot` 中）下，直接调用原生 `rrweb.record()` 会录到一张空白的 `0×0` 页面，且跨 Realm 的 `instanceof Node` 判定会全部失效。

ProofTrace 在 `packages/sdk-web/src/replay/` 内置了完整的环境感知与三层降级架构：

```mermaid
flowchart TD
  Start["ReplayPlugin 启动\ndetectMicroFrontendEnvironment()"] --> Env{"探测运行环境"}
  Env -- "Wujie / qiankun\n且宿主已安装 Host Bridge" --> A["策略 A: host_bridge\ninstallHostReplayBridge()"]
  Env -- "Wujie (ShadowDOM 模式)\n且宿主零改动" --> B["策略 B: cross_realm_host\ncreateCrossRealmHostRecorder()"]
  Env -- "Standalone / qiankun 无桥接 /\nWujie degrade / 标准 iframe" --> C["策略 C: native\n原生 rrweb.record()"]

  A --> A1["宿主 Realm 单实例多路复用\n零订阅零开销 · 隐私配置最严合并\n新子应用加入自动补发 FullSnapshot"]
  B --> B1["跨 Realm 完整遍历宿主 DOM + ShadowRoot\n内联 ShadowRoot 样式表 & 重写相对 URL\n排除 0x0 沙箱 iframe · alive 保活隐藏自动暂停"]
  C --> C1["qiankun 共享文档单录制器互斥锁\n跨源 iframe 支持 recordCrossOriginIframes"]
```

1. **策略 A — 可选宿主多路复用桥接（`host-bridge.ts`，最佳保真度）**：
   - 宿主仅需 1 行 `installHostReplayBridge()`（或在宿主自己的 ProofTrace 上设置 `replay.exposeHostBridge: true`），在 `window.__PROOFTRACE_REPLAY_BRIDGE__` 暴露标准桥接协议；
   - **零订阅零开销**：无子应用挂载时不创建任何 Observer；最后一个子应用卸载后自动停止底层 `rrweb`；
   - **隐私最严合并**：多子应用共享同一宿主录制器时，任一子应用开启 `maskAllInputs` 或附加 `blockSelector`/`maskTextSelector`/`ignoreSelector`，桥接层自动取并集并在必要时重启底层录制器，杜绝弱配置子应用降级敏感子应用的脱敏保护；
   - **无感入组关键帧**：后加入的子应用自动触发 `takeFullSnapshot(true)` 拿到独立 `Meta + FullSnapshot` 后才开始接收增量 Diff。
2. **策略 B — 零改动宿主跨 Realm 录制器（`cross-realm-recorder.ts` + `shadow-css.ts`）**：
   - 无需修改宿主一行代码，直接定位同源宿主 `hostWindow` / `hostDocument`（兼容 Wujie 代理 Window，按 `shadowHost.ownerDocument.defaultView` → `wujieIframe.ownerDocument.defaultView` → `rawWindow.parent` 优先级解析），全程避免跨 Realm `instanceof` 陷阱（改用 `nodeType` 等跨 Realm 安全断言）；
   - 完整序列化宿主外框（顶栏、侧边栏、宿主全局弹窗）与 `<wujie-app>` 开放 `ShadowRoot` 内容，并借助 `shadow-css.ts` 读取同源 `CSSStyleSheet.cssRules`（含嵌套 `@import`）内联样式、将子应用相对资源路径重写为基于 `subAppBaseUrl` 的绝对 URL，避免回放时样式丢失或图片裂图；
   - 自动注入 `iframe[data-wujie-flag]` 排除规则过滤隐藏的 `0×0` JS 沙箱 iframe；
   - **Wujie `alive` 保活态防串屏**：通过 `isWujieShadowHostActive()` 实时监听 `<wujie-app>` 的 `isConnected` 与 `display !== 'none'`，切换去其他子应用时自动封片并暂停录制（不泄露其他子应用画面），切回时自动恢复并补录 `FullSnapshot` 关键帧（同时暴露 `pauseReplay()` / `resumeReplay()` / `takeReplaySnapshot()` 供显式调用）。
3. **策略 C — 原生录制与冲突护栏**：
   - 在 `qiankun` 共享宿主 `document` 场景下，通过 `window.__PROOFTRACE_NATIVE_RECORDER_ACTIVE__` 互斥锁防止两个子应用同时启动原生 `rrweb` 互相破坏全局原型 Patch；
   - 跨源 `<iframe>` 场景支持在宿主与子 iframe 双向开启 `recordCrossOriginIframes: true` 实现跨源画面缝合。
4. **回放环境自描述标记**：微前端录制会在首个 `FullSnapshot` 后写入一条轻量级 rrweb Custom Event（`tag: '$prooftrace_replay_env'`），供控制台 `ReplayViewer` 无需额外后端 Schema 即可直观展示运行环境与录制策略徽章。

### 5.3 播放端流式聚合与精准跳转

控制台回放通过 `GET /api/replays/:sessionId/stream`（[`apps/console-api/src/app.ts`](../apps/console-api/src/app.ts)）驱动：
- 自动发现并支持切换多 `tab_id` 录像轨；
- 传入 `fromTs` 时，自动定位包含该时间戳的切片并**向前倒查最近一个 `has_full_snapshot = true` 的关键帧切片**作为起点；
- 采用 **6 路并发（`FETCH_CONCURRENCY = 6`）** 从 S3 拉取切片并执行异步流式解压（硬限制单次最多加载 `40` 个切片 / `40 MB` 解压体积，超限返回 `truncated: true`），合并按 `timestamp` 排序后送入 `rrweb-player` 并跳转至事件前 2 秒播放。

---

## 6. `@prooftrace/sdk-react` 框架集成设计

[`packages/sdk-react`](../packages/sdk-react) 针对 React 18 / 19 的并发渲染、StrictMode 与组件树生命周期做了深度工程适配：

1. **StrictMode & HMR 安全单例注册表（`singleton.ts`）**：
   - React 18/19 StrictMode 在开发态会执行 `mount → unmount → remount`，若在 `useEffect` 清理函数里同步 `destroy()` 会导致重复上报 `$pageview`、会话重建和 `rrweb` 录屏闪断；
   - `acquireSingletonTracker(config)` 按 `apiKey::endpoint` 维护引用计数，释放归零时通过 **`setTimeout(..., 0)` 宏任务延迟卸载**——StrictMode 紧随其后的同步 remount 会自动取消待执行的卸载定时器并复用原实例，真实页面离开时则正常 `unmount('react_unmount')`。
2. **声明式身份同步与防重**：
   - `<ProofTraceProvider user={...}>` 和 `useProofTraceIdentity(user)` 自动对 `user.id` 与序列化的 `traits` 签名做变更比对，登录自动 `identify()`，从已登录变为 `null` 自动执行 `reset()` 防串号。
3. **编译期强类型自定义埋点**：
   - `createTypedProofTraceHooks<AppEvents>()` 产出绑定业务事件字典的 `useTrack`、`useTrackExposure` 与 `<TrackClick>`，在 TypeScript 编译阶段校验事件名与必填属性；
   - `useTrackExposure` 内置 `useRef` 去重键 `${eventName}::${dedupeKey}`，在 StrictMode 与高频重渲染下保证每个展示周期仅上报一次曝光；
   - `useTrack().trackAndFlush()` 专为跳转外链或卸载前埋点设计，发完即刻冲刷。
4. **零 Handler 声明式埋点（`data-pt-event`）**：
   - `ProofTraceProvider` 默认在 `document` 捕获阶段挂载 passive 点击监听，解析 `data-pt-event`、`data-pt-props`（JSON）、`data-pt-prop-*`（短横线自动转下划线）及 `data-pt-flush`，并通过 `ev.composedPath()` 原生穿透 `ShadowDOM`。
5. **完整 React 错误捕获体系**：
   - `<ProofTraceErrorBoundary>` 自动上报 `componentStack` 与自定义 `extraProps`，支持函数式 `fallback({ error, reset })`；
   - `createReactErrorHandlers()` 一键对接 React 19 `createRoot` / `hydrateRoot` 的 `onCaughtError`、`onUncaughtError`、`onRecoverableError` 三个根错误钩子。

---

## 7. `@prooftrace/sdk-nextjs` 全栈集成设计

[`packages/sdk-nextjs`](../packages/sdk-nextjs) 将配置期、浏览器客户端与服务端能力拆分为三个独立子入口，彻底避免服务端误打入 DOM/`rrweb` 代码：

1. **构建与代理配置（`@prooftrace/sdk-nextjs/config`）**：
   - `withProofTrace(nextConfig, { proxyPath: '/__pt' })` 在 `next.config` 中以最高优先级（`beforeFiles`）注入同源反代规则 `/__pt/v1/:path*` → `${ingestEndpoint}/v1/:path*`，让客户端遥测与录屏完全走业务自身域名，**规避广告拦截器并消除跨域 CORS 预检**；
   - 自动检测 `output: 'export'` 静态导出模式关闭不可用的 rewrites；
   - 自动按优先级从 `NEXT_PUBLIC_PROOFTRACE_RELEASE`、`VERCEL_GIT_COMMIT_SHA`、`RAILWAY_GIT_COMMIT_SHA`、`GITHUB_SHA` 或 `npm_package_name@version` 派生并注入 `release` 版本号。
2. **App Router 客户端 Provider（`@prooftrace/sdk-nextjs`）**：
   - 静态读取 `NEXT_PUBLIC_PROOFTRACE_*` 环境变量（确保 Webpack / Turbopack 正确内联），自动优先走同源代理路径；
   - **刻意不调用 `useSearchParams()`**，确保挂载在根 `app/layout.tsx` 时不会破坏整站的 SSG / ISR 静态优化，也无需额外包裹 `<Suspense>`；
   - 关闭底层 `autoTrackPageviews`，改为由 `<NextAppRouterRouteSync>` 在 React 正式提交 `usePathname()` 与 `useParams()` 后再调用 `tracker.trackPageview(href)`，消除 `history.pushState` 先于动态路由参数更新的竞态；
   - `normalizeNextRoutePath()` 采用从右向左匹配算法将动态段精确归一化（例如 `/blog/blog` + `{ slug: 'blog' }` → `/blog/[slug]`，catch-all `['docs', 'sdk']` → `/[...slug]`），避免动态 URL 导致模块与页面维度基数爆炸；
   - React Server Components（RSC）无需 `'use client'` 即可直接通过 `data-pt-event` 属性完成点击埋点。
3. **零 DOM 服务端 SDK（`@prooftrace/sdk-nextjs/server`）**：
   - 面向 Server Actions、Route Handlers、Webhooks 与 Next.js 15+ `instrumentation.ts`；
   - `ServerTracker` 支持从传入的 `headers` 自动解析浏览器写入的 `_pt_anon_id` 与 `_pt_session_id` Cookie 以及 W3C `traceparent` / `x-trace-id`，**将服务端业务事件与 SSR 异常无缝缝合进同一条前端用户会话时间线**；
   - `createNextRequestErrorHandler()` 可直接导出为 `instrumentation.ts` 的 `onRequestError`，捕获 SSR/Route/Action/Middleware 异常并自动过滤 Next.js 内部控制流信号（`NEXT_REDIRECT`、`NEXT_NOT_FOUND`、`NEXT_HTTP_ERROR_FALLBACK;`）。

---

## 8. `@prooftrace/cli` 与 Hidden SourceMap 流水线

为在生产环境**既不向公网暴露 `.map` 源码，又能精确还原压缩后的混淆堆栈**，[`packages/cli`](../packages/cli) 提供了独立 CLI 与 Vite 插件两种自动化集成方式：

```mermaid
sequenceDiagram
  autonumber
  participant Build as Vite / CI 构建
  participant Plugin as @prooftrace/cli (Vite 插件 / CLI)
  participant API as console-api
  participant S3 as S3 / R2 对象存储
  participant Browser as 用户浏览器 (ErrorPlugin)

  Build->>Plugin: config() 自动开启 build.sourcemap = 'hidden'
  Build->>Plugin: generateBundle() 生成 chunk.js + chunk.js.map
  Plugin->>Plugin: 生成确定性 debugId 写入 .map，并在 chunk.js 尾部追加 window._debugIds 注册代码
  Plugin->>API: closeBundle() / sourcemaps upload (Gzip 并发上传, Bearer pt_pat_*)
  API->>S3: 存储 sourcemaps/{project}/{release}/{sha256}.map.gz
  API->>API: 写入 PG release_sourcemaps 索引 (debug_id + url_path)
  Plugin->>Build: 删除本地 .map 文件并剥离 sourceMappingURL 注释

  Browser->>Browser: 发生异常 -> ErrorPlugin 从 window._debugIds 收集匹配帧的 debug_ids 上报
  Note over API,S3: 控制台查看 Issue 时由 SourceMapSymbolicator 按 debugId 优先读时还原源码上下文
```

核心设计要点：
- **不破坏原始行列号映射**：Vite 插件（`@prooftrace/cli/vite`）将 `window._debugIds[urlPath] = debugId` 的 IIFE 严格追加到每个 Chunk 的**末尾**，保证原有代码的每一行每一列映射与 `.map` 文件保持 100% 精确一致。
- **确定性 `debugId`**：若上游构建工具已生成 `debugId` 则复用，否则基于 `SHA-256(release + fileName + code)` 生成规范 UUIDv4 格式的确定性 ID，确保相同构建产物幂等可复现。
- **通用构建系统支持**：针对 Next.js、Webpack、Rollup 等非 Vite 工程，可直接通过 `npx @prooftrace/cli sourcemaps upload --dir ./dist --release ... --delete-after-upload` 递归扫描 JSON `.map` 文件、计算 SHA-256、Gzip 6 级压缩并发上传（默认 4 并发，支持 `--dry-run`），上传成功后删除本地 `.map` 并自动清理对应 `.js` 文件中的 `//# sourceMappingURL=...` 注释。

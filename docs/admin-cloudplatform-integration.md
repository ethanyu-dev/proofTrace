# `admin-cloudplatform` 最小侵入接入 ProofTrace 指南（Phase 1 + Phase 3）

本文档面向 `/Users/mac/Desktop/node/admin-cloudplatform`（多品牌 Novita/PPIO/Jiekou + PPIO Wujie 微前端 + React 19 + Ant Design + Express 5）提供**零业务页面侵入**的接入方案，覆盖：

1. **平台停留时长（多 Tab 去重活跃 + 总跨度 + 30s 心跳防丢数）**
2. **各模块与子 Tab 耗时（剥离 Wujie `/product-ops` 前缀、按 `routeConfigs` 精准归一化）**
3. **写操作与 HTTP 200 业务错误自动捕获（收敛于 `src/api/fetch.ts`）**
4. **向 ProofTrace 同步 `routeConfigs` + `specs/routes/*.md`，赋能 Agent / MCP 灵活分析**

> 所有代码示例均遵守 `admin-cloudplatform` 的安全边界（仅将公开 `endpoint` 与 `public_api_key` 注入 `getClientEnv()`，不采集表单敏感明文）。

---

## Step 1：运行时环境变量白名单注入（`config.ts` & `src/utils/appEnv.ts`）

在 `config.ts` 的 `getClientEnv()` 返回对象中追加公开字段（绝不放入私密密钥）：

```ts
// config.ts -> getClientEnv()
PROOFTRACE_ENDPOINT: process.env.PROOFTRACE_ENDPOINT?.trim() || "",
PROOFTRACE_API_KEY: process.env.PROOFTRACE_API_KEY?.trim() || "",
PROOFTRACE_REPLAY_MODE: process.env.PROOFTRACE_REPLAY_MODE?.trim() || "on_error",
```

同步在 `src/utils/appEnv.ts` 的 `AppEnv` 类型中补充以上三个字符串字段。

---

## Step 2：创建单点初始化模块（`src/telemetry/prooftrace.ts`）

基于 `src/routes/index.tsx` 的 `routeConfigs` 自动构建静态路由 → 模块映射表，解决独立访问与 Wujie `/product-ops` 路径归一化、ShadowRoot 滚动监听和全局品牌上下文注入：

```ts
import { createTracker, type BehaviorTracker } from "@prooftrace/sdk-web";
import { APP_ENV } from "@/utils/appEnv";
import {
  getActiveRouterBasename,
  isProductOpsMicroFrontend,
} from "@/config/microFrontend";
import { routeConfigs, type RouteConfig } from "@/routes";

interface RouteMeta {
  module_group: string;
  module_key: string;
  module_label: string;
}

// 递归展平 routeConfigs，得到静态 path -> (一级模块, 叶子模块 key, 稳定名称)
const ROUTE_META_MAP = new Map<string, RouteMeta>();
function indexRoutes(list: RouteConfig[], parentGroup?: string) {
  for (const r of list) {
    const group = parentGroup || r.key;
    if (r.path) {
      ROUTE_META_MAP.set(r.path, {
        module_group: group,
        module_key: r.key,
        module_label: r.label,
      });
    }
    if (r.children?.length) {
      indexRoutes(r.children, group);
    }
  }
}
indexRoutes(routeConfigs);

let trackerInstance: BehaviorTracker | null = null;

export function getProofTrace(): BehaviorTracker | null {
  return trackerInstance;
}

export function initProofTrace(): BehaviorTracker | null {
  if (trackerInstance || !APP_ENV.PROOFTRACE_ENDPOINT || !APP_ENV.PROOFTRACE_API_KEY) {
    return trackerInstance;
  }

  const isWujie = isProductOpsMicroFrontend();
  const brand = APP_ENV.isGlobal ? "novita" : APP_ENV.isJiekou ? "jiekou" : "ppio";

  trackerInstance = createTracker({
    apiKey: APP_ENV.PROOFTRACE_API_KEY,
    endpoint: APP_ENV.PROOFTRACE_ENDPOINT,
    release: `${brand}@${import.meta.env.VITE_BUILD_VERSION || "dev"}`,
    lifecycle: {
      routerBasename: getActiveRouterBasename(),
      heartbeatIntervalMs: 30_000,
      idleTimeoutMs: 60_000,
      // Wujie 模式下同时监听 ShadowRoot 内的滚动与交互事件
      interactionRoot: () => (isWujie ? window.__WUJIE?.shadowRoot ?? null : null),
      routeResolver: ({ normalizedPath }) => {
        const hit = ROUTE_META_MAP.get(normalizedPath);
        if (hit) {
          return {
            normalized_path: normalizedPath,
            ...hit,
          };
        }
        return null;
      },
    },
    network: {
      enabled: true,
      slowThresholdMs: 2_500,
      // 写操作与 HTTP 200 业务错误统一由 src/api/fetch.ts 精确上报，避免重复
      captureMutations: false,
      ignoreUrls: ["/health"],
    },
    replay: {
      // 独立模式与 Wujie 微前端嵌入均已原生支持（默认 on_error 省 85%+ 成本）：
      // - 宿主接入 installHostReplayBridge() 时自动走宿主单实例桥接（最佳保真度）；
      // - 宿主零改动时自动降级为内置跨 Realm 宿主+ShadowRoot 完整录制器，含 ShadowRoot <link> 样式内联与 URL 重写。
      enabled: APP_ENV.PROOFTRACE_REPLAY_MODE !== "off",
      mode: (APP_ENV.PROOFTRACE_REPLAY_MODE as "on_error" | "sample" | "always" | "off") || "on_error",
      maskAllInputs: true,
      triggerEvents: ["$api_action"],
      microFrontend: {
        strategy: "auto",
        inlineShadowStylesheets: true,
        excludeWujieSandboxIframe: true,
        autoPauseOnHidden: true,
      },
    },
  });

  trackerInstance.setGlobalProperties({
    brand,
    run_env: APP_ENV.RUN_ENV || "test",
    runtime_mode: isWujie ? "wujie" : "standalone",
  });

  return trackerInstance;
}

export async function unmountProofTrace(reason = "wujie_unmount"): Promise<void> {
  if (!trackerInstance) return;
  const current = trackerInstance;
  trackerInstance = null;
  await current.unmount(reason);
}
```

---

## Step 3：挂载 Wujie 生命周期（`src/main.tsx`）

在 `renderApp()` 启动时调用 `initProofTrace()`，在 `unmountApp()`（即 `window.__WUJIE_UNMOUNT`）时调用 `unmountProofTrace()`，避免切去 Duo 宿主其他子应用时丢数或计时器泄漏：

```ts
// src/main.tsx
import { initProofTrace, unmountProofTrace } from "@/telemetry/prooftrace";

function renderApp() {
  if (appRoot) return;
  initProofTrace();
  // ... 原有挂载逻辑
}

function unmountApp() {
  void unmountProofTrace("wujie_unmount");
  // ... 原有卸载逻辑
}
```

### 3.1 （可选）Wujie `alive` 保活模式 & 宿主轻量桥接

- **零改动宿主（默认生效）**：无需改动 Duo 宿主代码，子应用启用 `replay` 后会自动跨同源 Realm 录制宿主完整外框（顶栏、侧边栏、宿主全局弹层）+ `<wujie-app>` `ShadowRoot` 内容，并在切走子应用（`<wujie-app>` 隐藏/卸载）时自动暂停，切回时自动补录 `FullSnapshot` 关键帧。如果业务侧使用了 Wujie `alive` 的 `activated` / `deactivated` 钩子，也可显式调用 `getProofTrace()?.pauseReplay()` 与 `getProofTrace()?.resumeReplay()`。
- **可选宿主桥接（最佳保真度 · 推荐 Duo 宿主 2 行接入）**：若需要在宿主侧原生捕获动态 `CSSStyleSheet.insertRule`、`attachShadow` 或多个子应用共享同一份录制器，可在 Duo 宿主入口加 2 行（无子应用订阅时 0 开销）：

```ts
// Duo 宿主入口（可选）
import { installHostReplayBridge } from "@prooftrace/sdk-web";

// 返回卸载函数；若 Duo 宿主自身也初始化了 ProofTrace，可直接设置 replay.exposeHostBridge: true
installHostReplayBridge({
  maskAllInputs: true,
});
```

---

## Step 4：双套认证身份缝合与登出清理

> **身份缝合（Identity Stitching）**：登录后调用 `identify(userId)` 将该浏览器此前以匿名 ID 产生的访问与异常记录动态归并到同一实名账号下；登出时调用 `reset()` 轮换匿名 ID 与会话 ID，防止共用浏览器跨账号数据混淆。

### 4.1 独立模式（`src/views/Layout.tsx`）

- 登录成功拉取 `userInfo` 后（注意 `userInfo.id || userInfo.username || userInfo.email` 才是稳定主键，不要用 `state.user.email` 中的 `displayName`）：

```ts
const stableUserId = String(userInfo.id || userInfo.username || userInfo.email || "");
if (stableUserId) {
  getProofTrace()?.identify(stableUserId, {
    display_name: userInfo.displayName || userInfo.username || stableUserId,
  });
}
```

- 退出登录（`dispatch(logout())`）时重置会话防串号：

```ts
void getProofTrace()?.reset();
dispatch(logout());
navigate("/login");
```

### 4.2 ProductOps Wujie 模式（`src/permissions/ProductOpsPermissionBridge.tsx`）

在 `useLayoutEffect` 拿到 `session` 后调用：

```ts
const stableUserId = String(
  session.userInfo.id ||
    session.userInfo.uuid ||
    session.userInfo.username ||
    session.userInfo.email ||
    ""
);
if (stableUserId) {
  getProofTrace()?.identify(stableUserId, {
    display_name: displayName,
  });
}
```

---

## Step 5：统一写操作与 HTTP 200 业务错误采集（`src/api/fetch.ts`）

在 `request()` 封装中记录写操作（`POST/PUT/PATCH/DELETE`，排除纯查询型 `POST`）及 `/server/ai-tools/*` 耗时，自动捕获 HTTP 200 下的 `res.error` / `res.code >= 400`：

```ts
// src/api/fetch.ts -> request()
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const READONLY_POST_RE = /\/(list|search|query|preview)$/i;

const startedAt = Date.now();
const upperMethod = method.toUpperCase();
const isAiTool = restoredUrl.includes("/server/ai-tools/");
const isMutation =
  !isAiTool && MUTATION_METHODS.has(upperMethod) && !READONLY_POST_RE.test(restoredUrl);

const emitApiOutcome = (
  httpStatus: number,
  bizSuccess: boolean,
  bizErrorCode?: string | number,
  bizErrorMessage?: string
) => {
  if (!isMutation && !isAiTool && bizSuccess) return;
  getProofTrace()?.trackApiAction({
    method: upperMethod,
    apiPath: restoredUrl,
    durationMs: Date.now() - startedAt,
    httpStatus,
    bizSuccess,
    bizErrorCode,
    bizErrorMessage,
    isMutation,
    category: isAiTool ? "ai_tool" : isMutation ? "write" : "read",
  });
};
```

在响应成功返回前调用 `emitApiOutcome(response.status, true)`，在业务报错分支（`res.error` / `res.code >= 400` / `catch`）调用 `emitApiOutcome(status, false, code, errorMessage)` 即可零业务代码侵入覆盖全站写操作与 AI 工具。

### 可选：同路由 `<Tabs>` 子模块切换（如 `whitelist-config`、`llm/product`）

在需要区分页内 Tab 耗时的页面，仅需在 Ant Design `<Tabs onChange>` 加一行：

```tsx
<Tabs
  defaultActiveKey="whitelist"
  onChange={(activeKey) => getProofTrace()?.setSubModule(activeKey)}
  items={...}
/>
```

---

## Step 6：同步路由树与 `specs/routes/` 到 ProofTrace Semantic Catalog（赋能 Agent）

每次发布或 CI 构建时，可将 `admin-cloudplatform` 的路由结构与 `specs/routes/**/*.md` 摘要同步到 ProofTrace，让 Agent 真正理解每个模块的业务含义：

```ts
// scripts/sync-prooftrace-catalog.ts（示例，在 admin-cloudplatform 中按需执行）
import fs from "node:fs";
import path from "node:path";

const PROOFTRACE_URL = process.env.PROOFTRACE_URL || "http://localhost:4000";
const PROJECT_ID = process.env.PROOFTRACE_PROJECT_ID || "proj_demo";

function readSpecSummary(routePath: string): string | undefined {
  const rel = routePath.replace(/^\/+/, "");
  const specPath = path.join(process.cwd(), "specs/routes", `${rel}.md`);
  if (!fs.existsSync(specPath)) return undefined;
  return fs.readFileSync(specPath, "utf-8").slice(0, 1200);
}

// 传入从 src/routes/index.tsx 导出的展平列表
export async function syncCatalog(
  routes: Array<{ module_group: string; module_key: string; label: string; path: string }>
) {
  const modules = routes.map((r) => ({
    ...r,
    spec_summary: readSpecSummary(r.path),
  }));

  const res = await fetch(`${PROOFTRACE_URL}/api/projects/${PROJECT_ID}/catalog`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      app_name: "admin-cloudplatform",
      modules,
      notes: "Single-image multi-brand admin console (novita, ppio, jiekou). PPIO runs inside Duo Wujie micro-frontend.",
    }),
  });
  if (!res.ok) throw new Error(`Catalog sync failed: ${res.status}`);
}
```

---

## Step 7：连接 AI Agent 进行灵活分析（MCP 配置）

### 方式 A：Streamable HTTP MCP（推荐，支持 Docker / Railway / Vercel 部署）

```json
{
  "mcpServers": {
    "prooftrace": {
      "url": "http://localhost:4000/mcp"
    }
  }
}
```

### 方式 B：本地 Stdio MCP

```json
{
  "mcpServers": {
    "prooftrace": {
      "command": "pnpm",
      "args": ["--dir", "/Users/mac/Desktop/ethankit-workspace/proofTrace", "run", "mcp"],
      "env": {
        "STORAGE_DRIVER": "sqlite",
        "SQLITE_PATH": "/Users/mac/Desktop/ethankit-workspace/proofTrace/apps/console-api/.data/prooftrace.sqlite"
      }
    }
  }
}
```

### 可用 MCP 工具一览
- `get_semantic_catalog`：获取指标口径、模块树、Route Spec 摘要、事件 Schema 与表结构
- `get_user_activity_summary`：查目标用户平台去重活跃时长、会话跨度、按天趋势与 Top 模块
- `get_module_usage_breakdown`：按一级模块 / 页面 / 子 Tab / 人×模块 统计耗时、P50/P90、写操作与首写耗时
- `compare_cohorts`：群组对比（Cohort，按特征划分的用户群组），横向对比不同品牌（novita vs ppio vs jiekou）、standalone vs wujie、不同人员或发布前后的效率差异
- `get_behavior_narrative`：获取已折叠心跳的紧凑用户/会话叙事与 Replay 跳转定位
- `run_readonly_sql`：受控只读 SQL（强制 `project_id` 租户隔离、表白名单、拦截写语句与敏感表），支持任意开放性追问

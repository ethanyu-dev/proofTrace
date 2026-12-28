# AI 分析、漏斗与用户旅程

ProofTrace 的运营行为分析采用 **「AI 对话探索 + 确定性工具兜底口径 + 项目共享固化看板 + 录屏现场核验」** 的混合架构，不再依赖写死的通用业务漏斗模板，并支持 **Web 控制台** 与 **企业飞书私聊** 双入口无缝互通。

## 1. AI 分析工作台（推荐主入口）

在控制台进入任意项目的 **AI 分析**（`/projects/:projectId/agent`），包含三个视图：

1. **对话分析**：
   - 自动注入当前项目的 `Semantic Catalog`（模块路由、Route Spec 摘要、已收录自定义事件与指标口径），空态动态推荐贴合本项目的可点击提问；
   - 优先调用确定性工具（`run_funnel`、`get_funnel_step_sessions`、`get_overview_metrics`、`get_user_activity_summary`、`get_module_usage_breakdown`、`compare_cohorts`、`search_sessions`、`get_behavior_narrative`、`triage_error_issues`、`get_api_health_report`、`get_web_vitals_report`），开放性问题由受控只读 SQL 沙箱（`run_readonly_sql`）兜底；
   - 工具结果自动渲染为可交互富卡片（漏斗柱图、会话录屏列表、模块耗时表、群组对比、CSV 导出表），每条回复均附带可展开的 **口径与工具审计（Tool Trace）**；
   - 对有价值的漏斗、对比或 SQL 卡片，可一键 **「保存到项目」** 沉淀为团队共享资产，或点 **「在漏斗页微调」** 带着条件跳转。
2. **已存分析**：
   - 展示该项目在控制面数据库持久化、全员共享的漏斗、模块耗时、群组对比与 SQL 卡片；
   - 点击 **「运行最新数据」** 直接调用确定性查询接口（零 LLM 延迟与费用），支持置顶与管理。
3. **开发者工具**：
   - 保留 Streamable HTTP `/mcp` 配置 JSON 复制、只读 SQL 沙箱、行为叙事压缩预览、Semantic Catalog 浏览器与飞书回调地址参考。

## 2. 独立模型配置（运营分析 vs 安全检测隔离）

运营分析 Agent（`OPS_AGENT_*`）与安全取证 Agent（`SECURITY_AGENT_*`）完全隔离配置，互不串用，可分别指向不同的 Provider、Endpoint、API Key 与模型：

```bash
# 运营分析 Agent（Web AI 分析 & 飞书私聊问答）
OPS_AGENT_PROVIDER=openai_compatible   # gemini | openai_compatible | none
OPS_AGENT_LLM_BASE_URL=https://your-ops-endpoint/v1
OPS_AGENT_LLM_API_KEY=sk-ops-...
OPS_AGENT_LLM_MODEL=gpt-4o-mini

# 安全检测 Agent（自动化脚本聚类研判）
SECURITY_AGENT_PROVIDER=gemini         # gemini | openai_compatible | none
SECURITY_AGENT_LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta
SECURITY_AGENT_LLM_API_KEY=AIza...
SECURITY_AGENT_LLM_MODEL=gemini-helium
```

若未显式设置某一方的专属 Key，则按需回退至公共 `GEMINI_API_KEY`；如需单独关闭其中之一，将其 `*_PROVIDER` 设为 `none` 即可。

## 3. 企业飞书私聊数据分析

复用现有企业飞书自建应用（`PROOFTRACE_FEISHU_APP_ID`、`PROOFTRACE_FEISHU_APP_SECRET`、`PROOFTRACE_FEISHU_TENANT_KEY`）和项目级 RBAC 权限：

1. 在飞书开放平台为同一自建应用开启 **「机器人」** 能力；
2. 开通权限：`im:message:readonly`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`（可选 `contact:user.base:readonly` 获取姓名）；
3. 配置回调地址与验签密钥（`PROOFTRACE_FEISHU_ENCRYPT_KEY` 或 `PROOFTRACE_FEISHU_VERIFICATION_TOKEN`）：
   - **事件订阅 URL**（订阅 `im.message.receive_v1`）：`https://<your-domain>/api/integrations/feishu/events`
   - **互动卡片回调 URL**（订阅 `card.action.trigger`）：`https://<your-domain>/api/integrations/feishu/card`
4. 同事私聊机器人直接提问即可：
   - 首次私聊自动校验企业 `tenant_key` 并对齐项目权限（无权访问任何私有项目）；
   - 有多个项目时弹出项目选择卡片，选定后自动续跑原问题；
   - 分析过程通过互动卡片渐进更新进度，完成后附带 **「在 Web 查看图表与回放」** 深链（同一对话线程自动同步至 Web 端「AI 分析」）与 **「保存到项目分析」** 按钮；
   - 支持快捷命令：`/switch` 切换项目、`/new` 开启新对话、`/help` 查看当前项目推荐问法。

## 4. 转化漏斗与用户旅程（确定性微调与现场核验）

在 **漏斗与旅程**（`/projects/:projectId/behavior/funnel` 与 `/journey`）中：

- **转化漏斗**：支持加载项目共享已存漏斗、步骤精确路径或 **路径前缀匹配**（`url_path_prefix`）、步骤 **`props_str` 属性筛选**（`= / != / 含`）以及全局 `brand` / `runtime_mode` 筛选；点击任意流失步骤可查看关联 JS/API 异常，并通过 `POST /api/funnel/sessions` 下钻精准流失/转化人群会话与 `rrweb` 录屏。
- **用户旅程**：按近 30 天活跃用户或按 ID 直达跨会话归并时间线，核对匿名转实名归并、筛选业务/异常事件，一键跳至事故前 2 秒的 `rrweb` 录屏现场。

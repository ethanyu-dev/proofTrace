# ProofTrace 腾讯云 EdgeOne 边缘安全签名函数（`ingest-cn.prooftrace.dev`）

用于补齐中国大陆/亚太腾讯云 EdgeOne 加速链路上的**真实客户端 IP、地理位置（国家/省份）、ASN 与 HMAC 边缘验签**，使 `ingest-cn.prooftrace.dev` 与 Cloudflare Worker（`ingest.prooftrace.dev`）具备一致的 `edge_observed` 信任等级。

## 解决的问题

- 修复走腾讯云 EdgeOne 回源时 ClickHouse 中 `country` 全部落成 `LOCAL` 的盲区；
- 消除伪造 `X-Forwarded-For` / `x-pt-edge-*` 头的风险（优先读取 EdgeOne 原生 `request.eo.clientIp` / `EO-Connecting-IP` 并签名）；
- 透传 `request.eo.geo.asn` 与可选的 EdgeOne Bot / JA4 回源头，供 ProofTrace 实时风控引擎做 IP/网段/ASN 聚合与短信轰炸防护；
- 在 EdgeOne 边缘节点零回源响应 `OPTIONS /v1/*` CORS 预检。

## 控制台部署步骤

1. 登录腾讯云 **EdgeOne 控制台**，进入 `prooftrace.dev` 对应站点 → **边缘函数（Edge Functions）** → **新建函数**（例如命名 `prooftrace-edgeone-ingest`）。
2. 将同目录 [`edgeone-function.js`](./edgeone-function.js) 的完整内容粘贴至函数编辑器并保存。
3. 在函数的 **环境变量（加密变量）** 中配置：
   - `EDGE_SIGNING_SECRET`：填入与 Railway `ingest-gateway` 的 `PROOFTRACE_EDGE_SIGNING_SECRET` **完全一致**的密钥；
   - `ORIGIN_BASE_URL`：留空即可（自动回源 EdgeOne 站点配置的 Railway 新加坡源站）。
4. 绑定 **触发规则**：
   - `Host` 等于 `ingest-cn.prooftrace.dev` **且** `URL 路径` 前缀匹配 `/v1/`；
   - 发布函数至生产环境。
5. （可选）如果站点购买了 EdgeOne Bot 管理，可在「安全防护 → Web 安全 → 域名级安全策略 → 安全检测结果回源」勾选透传 `EO-Bot-Tag` / `EO-JA4`，函数会自动映射并参与 HMAC 签名。

## 上线验证

```bash
# 1. 验证边缘零回源 CORS 预检
curl -i -X OPTIONS "https://ingest-cn.prooftrace.dev/v1/e" \
  -H "Origin: https://ppio.com" \
  -H "Access-Control-Request-Method: POST"

# 2. 在 ClickHouse / ProofTrace MCP 核验近 10 分钟事件 country 不再是 LOCAL
# SELECT country, region, count() FROM events WHERE event_time >= now() - INTERVAL 10 MINUTE GROUP BY country, region
```

> 注意：如果业务站点（如 `ppio.com`）在浏览器和 `ingest-cn.prooftrace.dev` 之间还夹了一层自家 Next.js/Nginx 同源反代，EdgeOne 拿到的会是反代服务器 IP；推荐浏览器直连 `https://ingest-cn.prooftrace.dev`（`region: 'cn'`）。

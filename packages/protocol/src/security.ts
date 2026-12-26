import type {
  CspSuggestionResult,
  RiskThresholds,
  SecurityCategory,
  SecurityEventName,
  SecurityRiskAction,
  SecurityRiskRuleInput,
  SecuritySeverity,
  SecurityTrustTier,
} from './types.js';
import { truncateString } from './privacy.js';

export const SECURITY_SEVERITY_RANK: Record<SecuritySeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export const SECURITY_TRUST_MULTIPLIER: Record<SecurityTrustTier, number> = {
  client_advisory: 0.45,
  edge_observed: 0.85,
  server_verified: 1.0,
};

export const DEFAULT_RISK_THRESHOLDS: RiskThresholds = {
  observe: 30,
  challenge: 60,
  block: 80,
};

export function compareSecuritySeverity(a: SecuritySeverity, b: SecuritySeverity): number {
  return SECURITY_SEVERITY_RANK[a] - SECURITY_SEVERITY_RANK[b];
}

export function meetsSecuritySeverity(
  severity: SecuritySeverity,
  minSeverity: SecuritySeverity
): boolean {
  return SECURITY_SEVERITY_RANK[severity] >= SECURITY_SEVERITY_RANK[minSeverity];
}

export function isSecuritySeverity(val: unknown): val is SecuritySeverity {
  return val === 'low' || val === 'medium' || val === 'high' || val === 'critical';
}

export function isSecurityTrustTier(val: unknown): val is SecurityTrustTier {
  return val === 'client_advisory' || val === 'edge_observed' || val === 'server_verified';
}

export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Extracts and normalizes a lowercase hostname from a URL, origin, or bare host pattern.
 */
export function normalizeSecurityHost(raw?: string | null): string {
  const trimmed = (raw || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (
    trimmed === 'self' ||
    trimmed === "'self'" ||
    trimmed === 'inline' ||
    trimmed === 'eval' ||
    trimmed === 'data' ||
    trimmed === 'blob' ||
    trimmed === 'about'
  ) {
    return trimmed.replaceAll("'", '');
  }
  if (trimmed.startsWith('*.')) {
    const rest = trimmed.slice(2).split('/')[0].split(':')[0].replace(/\.+$/, '');
    return rest ? `*.${rest}` : '';
  }
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      return new URL(trimmed).hostname.toLowerCase().replace(/\.+$/, '');
    }
    if (/^(data|blob|javascript|about|chrome-extension|moz-extension):/i.test(trimmed)) {
      return trimmed.split(':')[0].toLowerCase();
    }
    const bare = trimmed.split('/')[0].split('?')[0].split('#')[0];
    // Strip optional :port for IPv4 or domain names (preserve IPv6 inside brackets)
    const hostOnly = bare.startsWith('[')
      ? bare.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
      : bare.split(':')[0];
    return hostOnly.replace(/\.+$/, '');
  } catch {
    return '';
  }
}

/**
 * Checks whether `host` matches any entry in `allowPatterns` (supports `*`, exact host, and `*.example.com`).
 */
export function isHostAllowed(rawHost: string, allowPatterns: readonly string[]): boolean {
  const host = normalizeSecurityHost(rawHost);
  if (!host) return false;
  for (const rawPattern of allowPatterns) {
    const p = (rawPattern || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '*') return true;
    const pattern = normalizeSecurityHost(p);
    if (!pattern) continue;
    if (pattern === host) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // '.example.com'
      const apex = pattern.slice(2); // 'example.com'
      if (host === apex || host.endsWith(suffix)) return true;
    }
  }
  return false;
}

/**
 * Checks whether a normalized route/path matches any sensitive route prefix or wildcard pattern.
 */
export function isRouteSensitive(rawPath: string, sensitiveRoutes: readonly string[]): boolean {
  const path = (rawPath || '').split('?')[0].split('#')[0].trim().toLowerCase();
  if (!path || sensitiveRoutes.length === 0) return false;
  for (const rawPattern of sensitiveRoutes) {
    const p = (rawPattern || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '*') return true;
    if (p.endsWith('*')) {
      const prefix = p.slice(0, -1);
      if (path.startsWith(prefix)) return true;
    } else if (path === p || path.startsWith(`${p.replace(/\/+$/, '')}/`)) {
      return true;
    }
  }
  return false;
}

export function classifySecurityCategory(eventName: string): SecurityCategory {
  switch (eventName as SecurityEventName) {
    case '$sec_csp_violation':
      return 'xss_csp';
    case '$sec_sri_failure':
    case '$sec_dom_tamper':
    case '$sec_runtime_hook':
      return 'supply_chain';
    case '$sec_phishing_host':
      return 'phishing_clickjack';
    case '$sec_exfil_suspect':
      return 'data_exfil';
    case '$sec_bot_signal':
      return 'bot_automation';
    case '$sec_auth_event':
      return 'auth_account';
    case '$sec_access_anomaly':
    case '$sec_risk_decision':
      return 'api_abuse';
    case '$sec_ingest_abuse':
      return 'ingest_abuse';
    default:
      return 'api_abuse';
  }
}

export function defaultSecuritySeverity(eventName: string): SecuritySeverity {
  switch (eventName as SecurityEventName) {
    case '$sec_sri_failure':
    case '$sec_phishing_host':
      return 'critical';
    case '$sec_dom_tamper':
    case '$sec_runtime_hook':
    case '$sec_exfil_suspect':
      return 'high';
    case '$sec_csp_violation':
    case '$sec_access_anomaly':
    case '$sec_ingest_abuse':
      return 'medium';
    case '$sec_bot_signal':
    case '$sec_auth_event':
    case '$sec_risk_decision':
    default:
      return 'low';
  }
}

export function computeSecurityFingerprint(parts: {
  eventName: string;
  category?: string;
  targetHost?: string;
  directive?: string;
  apiRoute?: string;
  anomalyKind?: string;
  urlPath?: string;
}): string {
  const key = [
    parts.eventName || '$sec_unknown',
    parts.category || classifySecurityCategory(parts.eventName),
    normalizeSecurityHost(parts.targetHost) || '',
    (parts.directive || '').trim().toLowerCase(),
    (parts.apiRoute || '').trim(),
    (parts.anomalyKind || '').trim().toLowerCase(),
    (parts.urlPath || '').split('?')[0].slice(0, 120),
  ].join('|');
  return `sec_${fnv1aHex(key)}`;
}

/**
 * Deterministic risk-action mapping respecting trust-tier safety boundaries:
 * low-trust `client_advisory` signals alone can never trigger automatic `block`
 * unless backed by `edge_observed` / `server_verified` evidence or an explicit blocklist.
 */
export function decideRiskAction(params: {
  score: number;
  thresholds?: Partial<RiskThresholds>;
  hasTrustedEvidence: boolean;
  hasExplicitBlockList?: boolean;
}): { action: SecurityRiskAction; riskLevel: SecuritySeverity } {
  const observeMin = params.thresholds?.observe ?? DEFAULT_RISK_THRESHOLDS.observe;
  const challengeMin = params.thresholds?.challenge ?? DEFAULT_RISK_THRESHOLDS.challenge;
  const blockMin = params.thresholds?.block ?? DEFAULT_RISK_THRESHOLDS.block;
  const score = Math.max(0, Math.min(100, Math.round(params.score)));

  if (params.hasExplicitBlockList) {
    return { action: 'block', riskLevel: 'critical' };
  }
  if (score >= blockMin) {
    if (params.hasTrustedEvidence) {
      return { action: 'block', riskLevel: 'critical' };
    }
    return { action: 'challenge', riskLevel: 'high' };
  }
  if (score >= challengeMin) {
    return { action: 'challenge', riskLevel: 'high' };
  }
  if (score >= observeMin) {
    return { action: 'observe', riskLevel: 'medium' };
  }
  return { action: 'allow', riskLevel: 'low' };
}

/**
 * Sanitizes untrusted telemetry strings before passing them to LLM / MCP consumers to mitigate
 * indirect prompt injection embedded in URLs, CSP blockedURIs, error messages, or user agents.
 */
export function sanitizeUntrustedTelemetryText(raw: string, maxLen = 512): string {
  if (!raw) return '';
  const cleaned = raw
    // Strip ASCII control characters (preserve \t and \n) and zero-width obfuscation characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    // Neutralize angle-bracket prompt/system delimiters
    .replace(/<\s*\/?\s*(system|assistant|user|instructions?|prompt|tool_call|function_call)\b[^>]*>/gi, '[filtered-tag]')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateString(cleaned, maxLen);
}

/**
 * Generates baseline Content-Security-Policy recommendations from configured allowlists
 * plus verified hosts observed in telemetry.
 */
export function buildCspSuggestion(params: {
  allowedScriptDomains?: string[];
  allowedConnectDomains?: string[];
  allowedFrameAncestors?: string[];
  observedSafeScriptHosts?: string[];
  observedSafeConnectHosts?: string[];
}): CspSuggestionResult {
  const uniqHosts = (items: string[]): string[] => {
    const out = new Set<string>();
    for (const item of items) {
      const norm = normalizeSecurityHost(item);
      if (
        !norm ||
        norm === 'self' ||
        norm === 'inline' ||
        norm === 'eval' ||
        norm === 'data' ||
        norm === 'blob' ||
        norm === 'about'
      ) {
        continue;
      }
      out.add(`https://${norm}`);
    }
    return Array.from(out).sort();
  };

  const scriptHosts = uniqHosts([
    ...(params.allowedScriptDomains ?? []),
    ...(params.observedSafeScriptHosts ?? []),
  ]);
  const connectHosts = uniqHosts([
    ...(params.allowedConnectDomains ?? []),
    ...(params.observedSafeConnectHosts ?? []),
  ]);
  const frameAncestors = uniqHosts(params.allowedFrameAncestors ?? []);

  const directives = [
    `default-src 'self'`,
    `script-src 'self'${scriptHosts.length ? ` ${scriptHosts.join(' ')}` : ''}`,
    `connect-src 'self'${connectHosts.length ? ` ${connectHosts.join(' ')}` : ''}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `frame-ancestors ${frameAncestors.length ? `'self' ${frameAncestors.join(' ')}` : `'self'`}`,
  ];
  const policy = directives.join('; ');
  return {
    report_only_header: `Content-Security-Policy-Report-Only: ${policy}`,
    enforced_header: `Content-Security-Policy: ${policy}`,
    script_sources: ["'self'", ...scriptHosts],
    connect_sources: ["'self'", ...connectHosts],
    frame_ancestors: frameAncestors.length ? ["'self'", ...frameAncestors] : ["'self'"],
  };
}

export interface BuiltinSecurityRuleTemplate extends SecurityRiskRuleInput {
  template_id: string;
  description: string;
}

export const BUILTIN_SECURITY_RULE_TEMPLATES: BuiltinSecurityRuleTemplate[] = [
  {
    template_id: 'credential_stuffing',
    name: '单 IP 高频撞库检测',
    description: '同一 ip_hash 在 5 分钟内登录失败 >= 15 次且涉及 >= 5 个不同账号哈希时触发人机挑战或限流',
    rule_type: 'credential_stuffing',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 300,
    threshold_count: 15,
    distinct_threshold: 5,
    score_weight: 70,
    action: 'challenge',
    cooldown_minutes: 15,
  },
  {
    template_id: 'account_brute_force',
    name: '单账号暴力破解防护',
    description: '同一目标账号在 10 分钟内连续登录或 MFA 失败 >= 8 次时要求二次验证并告警',
    rule_type: 'account_brute_force',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 600,
    threshold_count: 8,
    distinct_threshold: 1,
    score_weight: 65,
    action: 'step_up',
    cooldown_minutes: 15,
  },
  {
    template_id: 'impossible_travel',
    name: '异地瞬移 / 跨 ASN 异常登录',
    description: '同一实名账号在 30 分钟内跨国家/地区登录并伴随出口网络突变时触发二次认证',
    rule_type: 'impossible_travel',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 1800,
    threshold_count: 1,
    distinct_threshold: 2,
    score_weight: 65,
    action: 'step_up',
    cooldown_minutes: 30,
  },
  {
    template_id: 'idor_api_enumeration',
    name: 'API 越权枚举（IDOR / 401·403·404 暴涨）',
    description: '单会话或账号 5 分钟内对同一归一化接口密集触发 >= 30 次 401/403/404 响应时限流并强制录屏留证',
    rule_type: 'idor_api_enumeration',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 300,
    threshold_count: 30,
    distinct_threshold: 1,
    score_weight: 60,
    action: 'rate_limit',
    cooldown_minutes: 15,
  },
  {
    template_id: 'headless_bypass_ui',
    name: '绕过前端 UI 直接高频调接口检测',
    description: '服务端收到敏感写操作请求，但关联会话无任何前置页面访问或人类交互痕迹时触发人机验证',
    rule_type: 'headless_bypass_ui',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 300,
    threshold_count: 3,
    distinct_threshold: 1,
    score_weight: 60,
    action: 'challenge',
    cooldown_minutes: 15,
  },
  {
    template_id: 'data_exfil_burst',
    name: '敏感数据批量导出 / 外泄异常',
    description: '同一账号 15 分钟内触发批量导出或敏感页外泄可疑信号 >= 5 次时触发二次验证并强制录屏',
    rule_type: 'data_exfil_burst',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 900,
    threshold_count: 5,
    distinct_threshold: 1,
    score_weight: 75,
    action: 'step_up',
    cooldown_minutes: 20,
  },
  {
    template_id: 'supply_chain_tamper',
    name: '前端供应链脚本注入 / SRI 篡改（群聚验证）',
    description: '未知域名脚本注入、CSP 违例或 SRI 失败跨 >= 3 个独立用户/IP 同时触发（过滤本地浏览器插件误报）',
    rule_type: 'supply_chain_tamper',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 300,
    threshold_count: 3,
    distinct_threshold: 3,
    score_weight: 85,
    action: 'observe',
    cooldown_minutes: 10,
  },
  {
    template_id: 'phishing_clone_detect',
    name: '反向代理钓鱼站点（AiTM / Evilginx）发现',
    description: '检测到前端代码在非白名单域名（allowed_hosts 之外）运行时即时触发严重告警',
    rule_type: 'phishing_clone_detect',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 300,
    threshold_count: 1,
    distinct_threshold: 1,
    score_weight: 90,
    action: 'observe',
    cooldown_minutes: 10,
  },
  {
    template_id: 'sensitive_endpoint_abuse',
    name: '短信 / 敏感写接口滥用防护（含 HTTP 200）',
    description:
      '监控 POST /v1/user/sms*、OTP 发码等敏感写接口（包含 HTTP 200 成功响应）按脱敏 IP / /24 网段 / ASN 的高频调用与跨会话群刷（反呼死你 / 短信轰炸）',
    rule_type: 'sensitive_endpoint_abuse',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 600,
    threshold_count: 5,
    distinct_threshold: 2,
    score_weight: 75,
    action: 'challenge',
    cooldown_minutes: 15,
    filter_json: {
      endpoint_patterns: '/v1/user/sms*,/api/*/sms*,/v1/auth/otp*,/v1/auth/send-code*',
    },
  },
  {
    template_id: 'browser_use_automation',
    name: 'Browser-Use / 自动化脚本群体识别',
    description:
      '识别 AI browser-use 编号高亮覆盖层（SoM）、零鼠标轨迹中心点点击、无按键直接填充等自动化交互信号并触发强制录屏与人机挑战',
    rule_type: 'browser_use_automation',
    enabled: true,
    mode: 'dry_run',
    window_seconds: 600,
    threshold_count: 3,
    distinct_threshold: 2,
    score_weight: 70,
    action: 'challenge',
    cooldown_minutes: 15,
  },
];

import React, { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  BellRing,
  BookOpen,
  Check,
  CheckCircle2,
  Code2,
  Compass,
  Copy,
  FileCode2,
  Layers,
  Lock,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { NetworkIgnorePresetName, ProjectConfig, ReplayMode } from '@prooftrace/protocol';
import { HighlightedCode, type CodeLanguage } from './codeHighlight';
import { ENV_META } from './projectMeta';
import {
  buildProjectSecurityPoliciesPath,
  buildProjectSecurityPosturePath,
  buildProjectSettingsPath,
  buildProjectStabilityVitalsPath,
  ROUTES,
} from './routes';

type GuideSection =
  | 'quickstart'
  | 'html'
  | 'react'
  | 'nextjs'
  | 'custom-events'
  | 'stability'
  | 'security'
  | 'verify';
type PkgManager = 'pnpm' | 'npm' | 'yarn';
type ReactCustomDemoTab = 'checkout' | 'exposure' | 'mutation';
type NextCustomDemoTab = 'rsc' | 'client' | 'server';
type SourceMapDemoTab = 'vite' | 'cli';

interface NetworkIgnorePresetOption {
  key: NetworkIgnorePresetName;
  label: string;
  examples: string;
}

const NETWORK_IGNORE_PRESET_OPTIONS: ReadonlyArray<NetworkIgnorePresetOption> = [
  {
    key: 'google',
    label: 'Google 生态',
    examples: 'GA4 (analytics.google.com)、UA、GTM、Google Ads、DoubleClick',
  },
  {
    key: 'global_ads',
    label: '海外广告与社媒',
    examples: 'Meta/Facebook、TikTok、Clarity、Bing、LinkedIn、X、Reddit、Pinterest',
  },
  {
    key: 'cn_platforms',
    label: '国内运营与投放',
    examples: '百度统计/推广、巨量引擎/火山 DataFinder、腾讯广点通/Aegis、友盟/CNZZ、阿里 ARMS、神策、GrowingIO',
  },
  {
    key: 'product_analytics',
    label: '产品分析与平台',
    examples: 'Amplitude、Mixpanel、PostHog、Segment、Hotjar、Heap、FullStory、Vercel Analytics',
  },
  {
    key: 'marketing_crm',
    label: '营销自动化与客服',
    examples: 'Brevo/Sendinblue、HubSpot、Intercom、Crisp、Zendesk、AppsFlyer、Adjust、Braze',
  },
];

const ALL_NETWORK_IGNORE_PRESETS: ReadonlyArray<NetworkIgnorePresetName> =
  NETWORK_IGNORE_PRESET_OPTIONS.map((item) => item.key);

function parseCustomIgnoreUrlsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function escapeJsSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function formatNetworkIgnoreConfigLines(
  indent: string,
  presets: ReadonlyArray<NetworkIgnorePresetName>,
  customUrls: ReadonlyArray<string>,
  options: { includeDefaultComment?: boolean } = {}
): string {
  const lines: string[] = [];
  const allSelected = presets.length === ALL_NETWORK_IGNORE_PRESETS.length;
  if (allSelected) {
    if (options.includeDefaultComment) {
      lines.push(
        `${indent}// 默认已内置过滤 GA4/GTM、Meta/TikTok/Clarity、百度/巨量/腾讯/神策、Amplitude/Brevo/Intercom 等第三方运营平台`
      );
    }
  } else if (presets.length === 0) {
    lines.push(`${indent}ignoreDefaultAnalytics: false,`);
  } else {
    const presetList = presets.map((p) => `'${p}'`).join(', ');
    lines.push(`${indent}ignoreDefaultAnalytics: [${presetList}],`);
  }

  if (customUrls.length > 0) {
    const urlList = customUrls.map((u) => `'${escapeJsSingleQuoted(u)}'`).join(', ');
    lines.push(`${indent}ignoreUrls: [${urlList}],`);
  }

  return lines.join('\n');
}

interface IntegrationGuideViewProps {
  projects: ProjectConfig[];
  lastProjectId: string;
  authRequired: boolean;
  demoSiteUrl?: string;
}

const PLACEHOLDER_PROJECT_PARAM = 'none';

const VALID_SECTIONS: readonly GuideSection[] = [
  'quickstart',
  'html',
  'react',
  'nextjs',
  'custom-events',
  'stability',
  'security',
  'verify',
];

const NAV_ITEMS: Array<{
  key: GuideSection;
  label: string;
  shortDesc: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { key: 'quickstart', label: '接入流程总览', shortDesc: '新项目 4 步上线与 SDK 选型矩阵', icon: Compass },
  { key: 'html', label: '普通 HTML 接入', shortDesc: 'ESM CDN 零构建接入与纯 HTTP 上报', icon: FileCode2 },
  { key: 'react', label: 'React 项目接入', shortDesc: '@prooftrace/sdk-react 声明式 Provider 与 Hooks', icon: Code2 },
  { key: 'nextjs', label: 'Next.js 项目接入', shortDesc: '@prooftrace/sdk-nextjs 同源代理、RSC 与服务端上报', icon: Layers },
  { key: 'custom-events', label: '自定义事件配置', shortDesc: '类型安全 Hooks、护栏限额、漏斗与语义目录', icon: SlidersHorizontal },
  {
    key: 'stability',
    label: '稳定性与 SourceMap',
    shortDesc: 'SourceMap 源码还原、API 健康度、Web Vitals 与告警',
    icon: Activity,
  },
  {
    key: 'security',
    label: '安全采集与风控',
    shortDesc: 'SecurityPlugin、sk_* 实时决策、取证回放与 MCP',
    icon: Lock,
  },
  { key: 'verify', label: '脱敏与联调验收', shortDesc: '隐私屏蔽、白名单与上线检查清单', icon: ShieldCheck },
];

const INSTALL_CMD_REACT: Record<PkgManager, string> = {
  pnpm: 'pnpm add @prooftrace/sdk-react',
  npm: 'npm install @prooftrace/sdk-react',
  yarn: 'yarn add @prooftrace/sdk-react',
};

const INSTALL_CMD_NEXTJS: Record<PkgManager, string> = {
  pnpm: 'pnpm add @prooftrace/sdk-nextjs',
  npm: 'npm install @prooftrace/sdk-nextjs',
  yarn: 'yarn add @prooftrace/sdk-nextjs',
};

const INSTALL_CMD_CLI: Record<PkgManager, string> = {
  pnpm: 'pnpm add -D @prooftrace/cli',
  npm: 'npm install -D @prooftrace/cli',
  yarn: 'yarn add -D @prooftrace/cli',
};

const BUILTIN_EVENTS_TABLE = [
  {
    name: '$pageview / $pageleave / $heartbeat',
    trigger: '自动拦截 SPA 路由与页面可见性',
    detail: '默认每 30s 上报活跃切片，60s 无交互自动暂停计时，并采集最大滚动深度（max_scroll_pct）。',
  },
  {
    name: '$js_error / $resource_error / $unhandled_rejection',
    trigger: '全局 error 与 unhandledrejection',
    detail:
      '自动采集错误堆栈、指纹限流（同指纹默认 5 次/分）、Console warn/error 与最近 15 条操作面包屑；上传 SourceMap 后自动还原源码行号。',
  },
  {
    name: '$api_error / $api_slow / $api_request / $api_biz_error',
    trigger: '自动拦截 fetch 与 XMLHttpRequest',
    detail:
      '全量记录 4xx/5xx、断网失败、慢请求（默认 > 2000ms）及 HTTP 200 业务错误，并支持无偏采样（healthSampleRate）计算接口错误率与 P50/P95/P99，自动提取 traceparent / x-request-id。',
  },
  {
    name: '$web_vital / $route_perf / $long_task',
    trigger: '自动采集 Web Vitals、LoAF 与软路由',
    detail:
      '自动采集 LCP / INP / CLS / FCP / TTFB、主线程长任务（LoAF）及 SPA / Wujie 软路由切换耗时；业务就绪时可调用 markRouteReady() 精确打点。',
  },
  {
    name: '$rage_click / $dead_click',
    trigger: '自动检测连点挫败与无响应点击',
    detail:
      '1s 内同区域 ≥ 3 次连点，或点击可交互元素 1.5s 无 DOM/路由/网络反馈时自动上报，并默认触发 on_error 回溯录屏（支持 data-pt-no-frustration 豁免）。',
  },
  {
    name: '$sec_csp_violation / $sec_dom_tamper / $sec_sri_failure / $sec_phishing_host / $sec_exfil_suspect',
    trigger: 'SecurityPlugin 自动监控（v0.5.0）',
    detail:
      '自动采集前端 CSP 违规、脚本/表单劫持（防 Magecart）、SRI 失败、反向代理钓鱼域名/点击劫持与敏感页外联/复制突增（不读剪贴板明文），高危事件联动 on_error 录屏取证。',
  },
  {
    name: '$identify / $subview / $api_action',
    trigger: '按需调用对应 SDK 方法',
    detail: '用于匿名转实名归并、同路由页内 Tab 耗时统计，以及结构化写操作耗时与业务状态监控。',
  },
];

const GUARDRAILS_TABLE = [
  { rule: '单项目唯一自定义事件名上限', limit: '2,000 个', note: '超出将触发基数溢出保护并折叠为 $overflow_event' },
  { rule: '事件名最大长度 (event_name)', limit: '128 字符', note: '超出自动截断，建议使用稳定 snake_case 名称' },
  { rule: '单条事件最多属性键 (props)', limit: '64 个键', note: '数字写入 props_num，字符串写入 props_str，布尔双写' },
  { rule: '单属性字符串最大长度', limit: '2,048 字符', note: '超出截断；null / undefined 自动忽略' },
  { rule: '单批次事件上报上限 (/v1/e)', limit: '200 条 / 512 KB', note: 'SDK 自动按 batchSize 与 flushIntervalMs 批处理压缩发送' },
];

function slugifyReleaseName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'my-web-app';
}

const LANG_META: Record<CodeLanguage, { label: string; dotClass: string }> = {
  ts: { label: 'TypeScript', dotClass: 'g-dot-blue' },
  tsx: { label: 'TSX', dotClass: 'g-dot-blue' },
  js: { label: 'JavaScript', dotClass: 'g-dot-amber' },
  html: { label: 'HTML', dotClass: 'g-dot-amber' },
  bash: { label: 'Shell', dotClass: 'g-dot-green' },
  env: { label: 'ENV', dotClass: 'g-dot-purple' },
  json: { label: 'JSON', dotClass: 'g-dot-blue' },
};

interface CodeBlockProps {
  id: string;
  title: string;
  lang: CodeLanguage;
  code: string;
  copiedId: string;
  onCopy: (id: string, value: string) => void;
  extraAction?: React.ReactNode;
}

const CodeBlock: React.FC<CodeBlockProps> = ({
  id,
  title,
  lang,
  code,
  copiedId,
  onCopy,
  extraAction,
}) => {
  const isCopied = copiedId === id;
  const meta = LANG_META[lang];
  const lineCount = code.split('\n').length;

  return (
    <div className="v-code-block" data-testid={`code-block-${id}`}>
      <div className="v-code-head">
        <div className="v-code-meta">
          <span className={`g-dot ${meta.dotClass}`} aria-hidden="true" />
          <Terminal size={12} className="v-code-icon" />
          <span className="v-code-title geist-mono">{title}</span>
          <span className="g-badge g-badge-gray geist-mono">{meta.label}</span>
          {lineCount > 1 && (
            <span className="v-code-line-count geist-mono">{lineCount} 行</span>
          )}
        </div>
        <div className="v-code-actions">
          {extraAction}
          <button
            type="button"
            className={`g-btn g-btn-sm ${isCopied ? 'v-code-copy-done' : ''}`}
            onClick={() => onCopy(id, code)}
            data-testid={`copy-${id}`}
          >
            {isCopied ? <Check size={12} /> : <Copy size={12} />}
            {isCopied ? '已复制' : '复制'}
          </button>
        </div>
      </div>
      <HighlightedCode code={code} lang={lang} />
    </div>
  );
};

export const IntegrationGuideView: React.FC<IntegrationGuideViewProps> = ({
  projects,
  lastProjectId,
  authRequired,
  demoSiteUrl,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const [pkgManager, setPkgManager] = useState<PkgManager>('pnpm');
  const [reactCustomTab, setReactCustomTab] = useState<ReactCustomDemoTab>('checkout');
  const [nextCustomTab, setNextCustomTab] = useState<NextCustomDemoTab>('rsc');
  const [sourceMapTab, setSourceMapTab] = useState<SourceMapDemoTab>('vite');
  const [ingestRoute, setIngestRoute] = useState<'global' | 'cn' | 'auto'>('global');
  const [selectedIgnorePresets, setSelectedIgnorePresets] = useState<NetworkIgnorePresetName[]>(
    () => [...ALL_NETWORK_IGNORE_PRESETS]
  );
  const [customIgnoreInput, setCustomIgnoreInput] = useState('/health');
  const [ignoreConfigOpen, setIgnoreConfigOpen] = useState(false);
  const [copiedId, setCopiedId] = useState('');

  const customIgnoreUrls = useMemo(
    () => parseCustomIgnoreUrlsInput(customIgnoreInput),
    [customIgnoreInput]
  );

  const toggleIgnorePreset = (preset: NetworkIgnorePresetName) => {
    setSelectedIgnorePresets((prev) =>
      prev.includes(preset)
        ? prev.filter((item) => item !== preset)
        : ALL_NETWORK_IGNORE_PRESETS.filter((item) => item === preset || prev.includes(item))
    );
  };

  const rawSection = searchParams.get('section') as GuideSection | null;
  const activeSection: GuideSection =
    rawSection && VALID_SECTIONS.includes(rawSection) ? rawSection : 'quickstart';

  const urlProjectId = searchParams.get('project') || '';
  const selectedProjectId = useMemo(() => {
    if (urlProjectId === PLACEHOLDER_PROJECT_PARAM) return '';
    if (urlProjectId && projects.some((p) => p.id === urlProjectId)) return urlProjectId;
    if (lastProjectId && projects.some((p) => p.id === lastProjectId)) return lastProjectId;
    const unmasked = projects.find((p) => !p.public_api_key.includes('••••'));
    return unmasked?.id ?? projects[0]?.id ?? '';
  }, [urlProjectId, lastProjectId, projects]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  const setSection = (section: GuideSection) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (section === 'quickstart') next.delete('section');
        else next.set('section', section);
        return next;
      },
      { replace: true }
    );
  };

  const handleSelectProject = (nextId: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('project', nextId || PLACEHOLDER_PROJECT_PARAM);
        return next;
      },
      { replace: true }
    );
  };

  const copyText = (id: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? '' : prev));
    }, 1500);
  };

  const runtimeCfg = (
    window as {
      __PROOFTRACE_CONFIG__?: {
        ingestEndpoint?: string;
        consoleUrl?: string;
      };
    }
  ).__PROOFTRACE_CONFIG__;

  const defaultGlobalIngest = (runtimeCfg?.ingestEndpoint || 'https://ingest.prooftrace.dev').replace(
    /\/+$/,
    ''
  );
  const cnIngestEndpoint = 'https://ingest-cn.prooftrace.dev';
  const ingestEndpoint = ingestRoute === 'cn' ? cnIngestEndpoint : defaultGlobalIngest;
  const cleanIngestEndpoint = ingestEndpoint.replace(/\/+$/, '');
  const htmlRegionOrEndpointLines =
    ingestRoute === 'cn'
      ? `    endpoint: '${cnIngestEndpoint}',\n    fallbackEndpoints: ['${defaultGlobalIngest}'],`
      : ingestRoute === 'auto'
        ? `    // 中国大陆时区自动走 ${cnIngestEndpoint}，海外走 ${defaultGlobalIngest}，两端点互为灾备\n    region: 'auto',`
        : `    endpoint: '${defaultGlobalIngest}',`;
  const reactEndpointPropLine =
    ingestRoute === 'cn'
      ? `      endpoint={import.meta.env.VITE_PROOFTRACE_ENDPOINT || '${cnIngestEndpoint}'}\n      fallbackEndpoints={['${defaultGlobalIngest}']}`
      : ingestRoute === 'auto'
        ? `      region="auto"`
        : `      endpoint={import.meta.env.VITE_PROOFTRACE_ENDPOINT || '${defaultGlobalIngest}'}`;
  const consoleOrigin = (runtimeCfg?.consoleUrl || window.location.origin).replace(/\/+$/, '');

  const isMaskedKey = Boolean(selectedProject?.public_api_key.includes('••••'));
  const snippetApiKey =
    selectedProject && !isMaskedKey ? selectedProject.public_api_key : 'pk_live_YOUR_PROJECT_API_KEY';
  const snippetProjectId = selectedProject?.id ?? 'proj_your_project_id';
  const snippetRelease = `${slugifyReleaseName(selectedProject?.name ?? 'my-web-app')}@1.0.0`;
  const snippetReplayMode: ReplayMode = selectedProject?.replay_mode ?? 'sample';
  const snippetReplaySampleRate = selectedProject?.replay_sample_rate ?? 0.2;
  const htmlSampleRateLine =
    snippetReplayMode === 'sample' ? `\n      sampleRate: ${snippetReplaySampleRate},` : '';
  const reactSampleRateLine =
    snippetReplayMode === 'sample'
      ? `\n          sampleRate: Number(import.meta.env.VITE_PROOFTRACE_REPLAY_SAMPLE_RATE ?? ${snippetReplaySampleRate}),`
      : '';
  const reactEnvSampleLine =
    snippetReplayMode === 'sample'
      ? `\nVITE_PROOFTRACE_REPLAY_SAMPLE_RATE=${snippetReplaySampleRate}`
      : '';
  const nextEnvSampleLine =
    snippetReplayMode === 'sample'
      ? `\nNEXT_PUBLIC_PROOFTRACE_REPLAY_SAMPLE_RATE=${snippetReplaySampleRate}`
      : '';
  const htmlNetworkIgnoreBlock = formatNetworkIgnoreConfigLines(
    '      ',
    selectedIgnorePresets,
    customIgnoreUrls,
    { includeDefaultComment: true }
  );
  const reactNetworkIgnoreBlock = formatNetworkIgnoreConfigLines(
    '          ',
    selectedIgnorePresets,
    customIgnoreUrls,
    { includeDefaultComment: true }
  );
  const nextNetworkIgnoreBlock = formatNetworkIgnoreConfigLines(
    '              ',
    selectedIgnorePresets,
    customIgnoreUrls
  );
  const stabilityNetworkIgnoreBlock = formatNetworkIgnoreConfigLines(
    '    ',
    selectedIgnorePresets,
    customIgnoreUrls,
    { includeDefaultComment: true }
  );
  const nextNetworkSnippetBlock = nextNetworkIgnoreBlock
    ? `network: {\n              healthSampleRate: 0.1,\n${nextNetworkIgnoreBlock}\n            },`
    : `network: { healthSampleRate: 0.1 },`;

  // ==================== Code Snippets ====================
  const htmlEsmSnippet = `<!-- 建议放在 <head> 底部或 </body> 前；无需 Vite / Webpack 等构建工具 -->
<script type="module">
  // 推荐直接走 ProofTrace 自托管边缘 CDN（免第三方 esm.sh / jsdelivr 跨境抖动）
  // 生产环境可锁定版本：${cleanIngestEndpoint}/sdk/v0.4.4/prooftrace-sdk.js
  import { createTracker } from '${cleanIngestEndpoint}/sdk/latest/prooftrace-sdk.js';

  const tracker = createTracker({
    apiKey: '${snippetApiKey}',
${htmlRegionOrEndpointLines}
    release: '${snippetRelease}',
    lifecycle: {
      heartbeatIntervalMs: 30_000,
      idleTimeoutMs: 60_000,
    },
    network: {
      enabled: true,
      slowThresholdMs: 2_000,
      // 按 10% 无偏采样健康请求，用于 API 健康度面板精确计算错误率与 P50/P95/P99
      healthSampleRate: 0.1,${htmlNetworkIgnoreBlock ? `\n${htmlNetworkIgnoreBlock}` : ''}
    },
    // Core Web Vitals (LCP/INP/CLS/FCP/TTFB) + LoAF 长任务 + 挫败点击（v0.4.0 默认开启）
    vitals: { enabled: true },
    frustration: { enabled: true },
    replay: {
      // 默认自动从控制台「项目设置」同步最新的录屏模式与采样比例
      mode: '${snippetReplayMode}', // 'always' | 'sample' | 'on_error' | 'off'${htmlSampleRateLine}
      bufferWindowMs: 60_000,
      triggerOnFrustration: true,
      maskAllInputs: true,
    },
  });

  // 注入站点级公共属性（会自动附加到所有页面事件和自定义事件）
  tracker.setGlobalProperties({
    site: '${slugifyReleaseName(selectedProject?.name ?? 'marketing-site')}',
  });

  // 挂载到全局，方便页面其他脚本或按钮点击回调直接调用
  window.prooftrace = tracker;
</script>`;

  const htmlEventsSnippet = `<!-- 1. 声明式标记：在任意按钮 / 链接添加 data-pt-event 属性 -->
<button
  type="button"
  data-pt-event="hero_cta_click"
  data-pt-props='{"position":"top_banner","plan":"pro"}'
>
  立即预约演示
</button>

<!-- 2. 敏感区域隐私屏蔽（回放画面自动整块遮挡或文本打码） -->
<div class="rr-block">内部机密区块（不会出现在录像中）</div>
<span class="rr-mask">138-0000-8888</span>

<script type="module">
  // 统一事件委托：自动捕获所有带 data-pt-event 的点击
  document.addEventListener('click', (event) => {
    const el = event.target.closest?.('[data-pt-event]');
    if (!el || !window.prooftrace) return;

    const eventName = el.getAttribute('data-pt-event');
    let props = {};
    const rawProps = el.getAttribute('data-pt-props');
    if (rawProps) {
      try {
        props = JSON.parse(rawProps);
      } catch {
        // 忽略非法 JSON
      }
    }
    window.prooftrace.track(eventName, props);
  });

  // 登录成功后绑定业务用户 ID（自动归并登录前的匿名访问记录）
  function onUserSignedIn(user) {
    window.prooftrace?.identify(String(user.id), {
      display_name: user.name,
      tier: user.plan,
    });
  }

  // 退出登录时重置匿名 ID 与会话，防止多人共用浏览器串号
  async function onUserSignedOut() {
    await window.prooftrace?.reset();
  }
</script>`;

  const htmlHttpFallbackSnippet = `<script>
  // 零依赖纯 HTTP 上报兜底（仅上报结构化事件；如需自动停留与 rrweb 回放请使用上方 SDK）
  (function () {
    const ENDPOINT = '${ingestEndpoint.replace(/\/+$/, '')}/v1/e';
    const API_KEY = '${snippetApiKey}';
    const anonId = localStorage.getItem('pt_anon_id') || ('anon_' + crypto.randomUUID());
    localStorage.setItem('pt_anon_id', anonId);
    const sessionId = sessionStorage.getItem('pt_sess_id') || ('sess_' + crypto.randomUUID());
    sessionStorage.setItem('pt_sess_id', sessionId);
    let seq = 0;

    window.trackCustomEvent = function (eventName, props) {
      const now = Date.now();
      const payload = {
        api_key: API_KEY,
        sent_at: now,
        context: {
          anonymous_id: anonId,
          user_id: '',
          session_id: sessionId,
          tab_id: 'tab_main',
          release: '${snippetRelease}',
        },
        events: [
          {
            event_id: 'ev_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24),
            seq_id: ++seq,
            event_type: 'custom',
            event_name: eventName,
            client_ts: now,
            url: location.href,
            path: location.pathname,
            props: props || {},
          },
        ],
      };

      const body = JSON.stringify(payload);
      // 离开页面时可用 navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain;charset=UTF-8' }))
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    };
  })();
</script>`;

  const reactEnvSnippet = `# .env.production (public_api_key 为公开上报密钥，靠 allowed_origins 与限流保护)
VITE_PROOFTRACE_API_KEY=${snippetApiKey}
VITE_PROOFTRACE_ENDPOINT=${ingestEndpoint}
VITE_PROOFTRACE_REPLAY_MODE=${snippetReplayMode}${reactEnvSampleLine}`;

  const reactProviderSnippet = `// src/App.tsx — 使用 @prooftrace/sdk-react 单点包裹（内置 StrictMode/HMR 防重、登录态同步与 data-pt-event 委托）
import React from 'react';
import {
  ProofTraceProvider,
  ProofTraceErrorBoundary,
  type ReplayMode,
} from '@prooftrace/sdk-react';
import { useCurrentUser } from './auth';
import { AppRoutes } from './routes';

export function App() {
  const user = useCurrentUser();
  const replayMode =
    (import.meta.env.VITE_PROOFTRACE_REPLAY_MODE as ReplayMode) || '${snippetReplayMode}';

  return (
    <ProofTraceProvider
      apiKey={import.meta.env.VITE_PROOFTRACE_API_KEY}
${reactEndpointPropLine}
      release="${snippetRelease}"
      // 传入 user 自动 identify()；退出登录变为 null 时自动 reset()，防止共用浏览器串号
      user={
        user
          ? { id: user.id, traits: { display_name: user.name, role: user.role ?? 'member' } }
          : null
      }
      globalProperties={{ app_env: import.meta.env.MODE }}
      config={{
        lifecycle: {
          heartbeatIntervalMs: 30_000,
          idleTimeoutMs: 60_000,
          // 可选：将动态路由参数归一化为稳定模块，避免 /orders/1001 与 /orders/1002 拆散统计
          routeResolver: ({ normalizedPath }) => {
            if (/^\\/orders\\/[^/]+$/.test(normalizedPath)) {
              return {
                normalized_path: '/orders/:id',
                module_group: 'orders',
                module_key: 'order-detail',
                module_label: '订单详情',
              };
            }
            return null;
          },
        },
        network: {
          enabled: true,
          slowThresholdMs: 2_000,
          // 10% 无偏采样健康请求，点亮「稳定性与性能 → API 健康度」错误率与 P50/P95/P99
          healthSampleRate: 0.1,${reactNetworkIgnoreBlock ? `\n${reactNetworkIgnoreBlock}` : ''}
        },
        vitals: { enabled: true, sampleRate: 1 },
        frustration: { enabled: true },
        replay: {
          // SDK 默认会自动从项目设置同步最新的 replay_mode 与 sampleRate
          mode: replayMode,${reactSampleRateLine}
          bufferWindowMs: 60_000,
          postTriggerMs: 30_000,
          triggerEvents: ['payment_failed', 'submit_order_failed'],
          triggerOnFrustration: true,
          maskAllInputs: true,
        },
      }}
    >
      <ProofTraceErrorBoundary
        fallback={({ reset }) => (
          <div>
            页面渲染异常，<button type="button" onClick={reset}>点击重试</button>
          </div>
        )}
      >
        <AppRoutes />
      </ProofTraceErrorBoundary>
    </ProofTraceProvider>
  );
}`;

  const reactComponentHooksSnippet = `// src/components/CheckoutPanel.tsx — 使用内置 Hooks 与声明式组件完成业务埋点
import React, { useState } from 'react';
import {
  TrackClick,
  useSubModule,
  useTrack,
  useTrackExposure,
} from '@prooftrace/sdk-react';

export function CheckoutPanel({ planId, amount }: { planId: string; amount: number }) {
  const { track, trackAndFlush } = useTrack();
  const [activeTab, setActiveTab] = useState<'card' | 'invoice'>('card');

  // 1) 同路由页内 Tab 切换自动上报 $subview 并切分停留耗时
  useSubModule(activeTab);

  // 2) 组件曝光埋点（内置 useRef 防重，安全兼容 React 18/19 StrictMode）
  useTrackExposure('checkout_panel_viewed', { plan_id: planId, amount }, { key: planId });

  // 3) 异步提交链路：下单 -> 成功立即 flush / 失败联动回溯录屏
  const handleCheckout = async () => {
    track('submit_order', { plan_id: planId, amount, tab: activeTab });

    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId, amount }),
    });
    const data = await res.json();

    if (res.ok) {
      await trackAndFlush('payment_succeeded', { order_id: data.orderId, amount });
    } else {
      track('payment_failed', { error_code: String(data.code || res.status), amount });
    }
  };

  return (
    <section>
      <div role="tablist">
        <button type="button" onClick={() => setActiveTab('card')}>银行卡</button>
        <button type="button" onClick={() => setActiveTab('invoice')}>企业发票</button>
      </div>

      {/* 4) 声明式点击埋点组件；或直接使用原生 data-pt-event 属性 */}
      <TrackClick event="checkout_help_click" props={{ plan_id: planId }}>
        <a href="/docs/billing">计费说明</a>
      </TrackClick>

      <button type="button" onClick={() => void handleCheckout()}>
        确认下单 (\${amount})
      </button>
    </section>
  );
}`;

  const reactAdvancedSnippet = `// A. AuthProvider 在 ProofTraceProvider 内层时，用 useProofTraceIdentity 同步登录态
import { useProofTraceIdentity } from '@prooftrace/sdk-react';

export function AuthTelemetrySync({ user }: { user: { id: string; name: string; role?: string } | null }) {
  // 登录后自动 identify()，退出登录 user 变为 null 时自动 reset()
  useProofTraceIdentity(
    user ? { id: user.id, traits: { display_name: user.name, role: user.role ?? 'member' } } : null
  );
  return null;
}

// B. 在组件树外（如 axios / fetch 拦截器、Redux 中间件）获取活跃单例
import { getActiveProofTraceTracker } from '@prooftrace/sdk-react';

getActiveProofTraceTracker()?.trackApiAction({
  method: 'POST',
  apiPath: '/api/v1/orders',
  durationMs: 320,
  httpStatus: 200,
  bizSuccess: true,
  isMutation: true,
});

// C. Wujie / qiankun 微前端场景（子应用零改动宿主即可录制完整 ShadowRoot 画面）
// 1. 子应用传入 config={{ lifecycle: { routerBasename: '/product-ops' } }} 剥离微前端前缀
// 2. 子应用卸载钩子（window.__WUJIE_UNMOUNT）卸载 React Root 时，ProofTraceProvider 会自动清理
// 3. 宿主应用可选 1 行桥接以共享单一 rrweb 实例：
//    import { installHostReplayBridge } from '@prooftrace/sdk-web';
//    installHostReplayBridge({ maskAllInputs: true });

// D. React 19 createRoot / hydrateRoot 根错误回调（含组件堆栈自动关联）
import { createRoot } from 'react-dom/client';
import { createReactErrorHandlers } from '@prooftrace/sdk-react';

const root = createRoot(document.getElementById('root')!, {
  ...createReactErrorHandlers(),
});
root.render(<App />);`;

  const nextjsEnvSnippet = `# .env.production
# 浏览器端公开上报 Key（靠 allowed_origins 与限流保护）
NEXT_PUBLIC_PROOFTRACE_API_KEY=${snippetApiKey}
NEXT_PUBLIC_PROOFTRACE_REPLAY_MODE=${snippetReplayMode}${nextEnvSampleLine}

# withProofTrace 同源代理目标地址 & 服务端上报地址（无需暴露给前端或可与上面一致）
PROOFTRACE_INGEST_ENDPOINT=${ingestEndpoint}
# 若服务端需要使用独立 Key，可额外设置 PROOFTRACE_API_KEY（默认自动回退到 NEXT_PUBLIC_PROOFTRACE_API_KEY）`;

  const nextjsConfigSnippet = `// next.config.ts — 一行开启同源反代 /__pt（绕过 AdBlocker 与跨域预检）并自动注入 Git Release
import type { NextConfig } from 'next';
import { withProofTrace } from '@prooftrace/sdk-nextjs/config';

const nextConfig: NextConfig = {
  // 你原有的 Next.js 配置（含自定义 rewrites 会自动安全合并）
};

export default withProofTrace(nextConfig, {
  proxyPath: '/__pt',
  // ingestEndpoint 默认读取 process.env.PROOFTRACE_INGEST_ENDPOINT
  // release 默认自动读取 VERCEL_GIT_COMMIT_SHA / RAILWAY_GIT_COMMIT_SHA / GITHUB_SHA
});`;

  const nextjsLayoutSnippet = `// app/layout.tsx — 根布局 1 行挂载（零 'use client' 污染，保持 SSG / ISR 静态优化）
import type { ReactNode } from 'react';
import { ProofTraceNextProvider } from '@prooftrace/sdk-nextjs';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        {/* 自动读取 NEXT_PUBLIC_PROOFTRACE_*、优先走 /__pt 同源代理、自动归一化 [slug] 动态路由 */}
        <ProofTraceNextProvider
          globalProperties={{ site: '${slugifyReleaseName(selectedProject?.name ?? 'official-site')}' }}
          config={{
            ${nextNetworkSnippetBlock}
            vitals: { enabled: true },
            frustration: { enabled: true },
            replay: {
              triggerEvents: ['lead_submit_failed', 'payment_failed'],
              triggerOnFrustration: true,
            },
          }}
        >
          {children}
        </ProofTraceNextProvider>
      </body>
    </html>
  );
}`;

  const viteSourceMapSnippet = `// vite.config.ts — 构建时自动生成 hidden SourceMap、注入 window._debugIds 并在上传后删除 .map
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { prooftraceSourceMapPlugin } from '@prooftrace/cli/vite';

export default defineConfig({
  plugins: [
    react(),
    prooftraceSourceMapPlugin({
      projectId: process.env.PROOFTRACE_PROJECT_ID || '${snippetProjectId}',
      release: process.env.VITE_APP_RELEASE || '${snippetRelease}',
      apiUrl: process.env.PROOFTRACE_API_URL || '${consoleOrigin}',
      // 在 CI 中通过 Secret 注入带 write 权限的个人令牌（pt_pat_*），切勿提交到仓库
      token: process.env.PROOFTRACE_TOKEN,
      // 上传完成后自动删除 dist/**/*.map，防止源码泄露至公网 CDN
      deleteAfterUpload: true,
    }),
  ],
});`;

  const cliSourceMapSnippet = `# 在 CI 构建完成后上传隐藏 SourceMap（适用于 Webpack / Next.js / Rspack / Rollup 等任意构建工具）
# 提示：请先确保构建配置已开启 hidden sourcemap（如 productionBrowserSourceMaps: true 或 devtool: 'hidden-source-map'）
export PROOFTRACE_API_URL="${consoleOrigin}"
export PROOFTRACE_TOKEN="pt_pat_YOUR_WRITE_TOKEN"

npx @prooftrace/cli sourcemaps upload \\
  --dir ./dist \\
  --project ${snippetProjectId} \\
  --release ${snippetRelease} \\
  --delete-after-upload`;

  const stabilityNetworkSnippet = `// 在 createTracker() 或 <ProofTraceProvider config={...}> 中开启 API 健康度与业务错误识别
{
  network: {
    enabled: true,
    slowThresholdMs: 2_000,
    // 1) 对成功且快速的健康请求做 10% 无偏采样（失败/慢请求/业务错误始终 100% 采集）
    //    后端按 sample_weight 自动还原真实请求量、接口错误率与 P50/P95/P99
    healthSampleRate: 0.1,
    // 2) 第三方运营/埋点平台与自定义忽略白名单（支持路径子串、*.domain.com 通配符与 RegExp）${stabilityNetworkIgnoreBlock ? `\n${stabilityNetworkIgnoreBlock}` : ''}
    // 3) 可选：自定义路由归并（例如将 GraphQL 按 operationName 拆分统计）
    normalizeEndpoint: ({ defaultRoute, url }) => {
      if (defaultRoute === '/graphql') {
        const op = new URL(url, location.origin).searchParams.get('op');
        return op ? \`/graphql:\${op}\` : defaultRoute;
      }
      return defaultRoute;
    },
    // 4) 可选：识别 HTTP 200 但返回业务错误码的接口，归入 $api_biz_error
    inspectJsonError: (body) => {
      if (body && typeof body === 'object' && 'code' in body) {
        const res = body as { code?: number; message?: string };
        if (typeof res.code === 'number' && res.code !== 0 && res.code !== 200) {
          return { isError: true, code: res.code, message: res.message };
        }
      }
      return null;
    },
  },
}

// 后端链路追踪穿透：在「项目设置 → 常规配置与密钥」配置 trace_url_template，例如：
// https://grafana.internal/explore?query={{trace_id}}
// 点击 API 健康度样本或错误时间轴中的 trace_id 即可一键跳转后端分布式链路`;

  const stabilityVitalsFrustrationSnippet = `// 1. Web Vitals、LoAF 长任务与软路由切换耗时配置（v0.4.0 默认开启）
{
  vitals: {
    enabled: true,
    sampleRate: 1,            // 按会话确定性采样（高流量站点可设为 0.2）
    captureLongTasks: true,   // 优先采集 LoAF（Long Animation Frames），兼容降级 LongTask
    longTaskThresholdMs: 50,
    captureRoutePerf: true,   // 自动采集 SPA / Wujie 软路由切换耗时（$route_perf）
  },
  frustration: {
    enabled: true,
    rageClickCount: 3,        // 1s 内半径 30px 连点 >= 3 次触发 $rage_click
    deadClickTimeoutMs: 1500, // 点击可交互元素 1.5s 无 DOM/路由/网络反馈触发 $dead_click
    ignoreSelector: '[data-pt-no-frustration]',
  },
  replay: {
    mode: 'on_error',
    // 触发 $rage_click / $dead_click 时自动回溯上传前 60s 录屏，直击“点不动/连点报错”现场
    triggerOnFrustration: true,
  },
}

// 2. 业务页首屏数据加载完成后精确打点软路由就绪耗时（可选）
import { getActiveProofTraceTracker } from '@prooftrace/sdk-react';

useEffect(() => {
  if (!isLoading) {
    getActiveProofTraceTracker()?.markRouteReady({ module: 'order-detail' });
  }
}, [isLoading]);

// 3. 高频连续点击控件（如计数器 +/-、游戏画布）可标注 data-pt-no-frustration 豁免挫败检测
// <button type="button" data-pt-no-frustration onClick={increment}>+1</button>`;

  const stabilityMcpSnippet = `# 在 Cursor / Claude Code / 内置 Agent Workbench 中直接调用稳定性 MCP 工具：
# 1) triage_error_issues   — 聚合近期未解决异常 Issue、影响用户数、首现版本与还原后堆栈摘要
# 2) get_api_health_report — 排查高错误率或 P95 劣化接口，附带样本 trace_id 与对应会话链接
# 3) get_web_vitals_report — 输出项目及按路由拆分的 LCP / INP / CLS / FCP / TTFB P75 与挫败热榜

# 示例提问：
"帮我用 triage_error_issues 和 get_api_health_report 检查项目 ${snippetProjectId} 最近 24 小时最严重的前端报错和慢接口，并对比 ${snippetRelease} 发布后的 LCP/INP 变化。"`;

  const nextjsRscSnippet = `// app/pricing/page.tsx — 纯 React Server Component（零客户端 JS 体积，点击事件由 Provider 自动委托上报）
export default async function PricingPage() {
  return (
    <main>
      <h1>选择适合你的方案</h1>
      {/* 无需加 'use client'：Provider 已在根布局监听带 data-pt-event 的点击 */}
      <a
        href="/contact"
        data-pt-event="hero_cta_click"
        data-pt-prop-position="pricing_top"
        data-pt-prop-plan="pro"
        data-pt-prop-price="99"
      >
        预约企业演示
      </a>

      {/* 也可以直接传 JSON 格式的 data-pt-props */}
      <button
        type="button"
        data-pt-event="download_whitepaper"
        data-pt-props='{"doc":"architecture_2026","lang":"zh"}'
      >
        下载技术白皮书
      </button>
    </main>
  );
}`;

  const nextjsClientSnippet = `// src/telemetry/events.ts — 官网自定义事件契约（与 Client Component 强类型联动）
import { createTypedProofTraceHooks } from '@prooftrace/sdk-nextjs';

export interface SiteEventMap {
  hero_cta_click: { position: string; plan: string };
  demo_form_submitted: { company_size: string; source: string };
  pricing_section_viewed: { billing_cycle: 'monthly' | 'annual' };
}

export const { useTrack, useTrackExposure, TrackClick } =
  createTypedProofTraceHooks<SiteEventMap>();

// app/components/DemoForm.tsx
'use client';
import React from 'react';
import { useTrack, useTrackExposure } from '@/telemetry/events';

export function DemoForm() {
  const { trackAndFlush } = useTrack();
  useTrackExposure('pricing_section_viewed', { billing_cycle: 'annual' });

  const onSubmit = async (companySize: string) => {
    await trackAndFlush('demo_form_submitted', {
      company_size: companySize,
      source: 'landing_page',
    });
  };

  return <button type="button" onClick={() => void onSubmit('50-200')}>提交预约</button>;
}`;

  const nextjsServerSnippet = `// app/actions/lead.ts — Server Action / Route Handler 服务端埋点（零 DOM 依赖，Node & Edge 通用）
'use server';

import { headers } from 'next/headers';
import { after } from 'next/server'; // Next.js 15+ 推荐放进 after() 异步上报，零首响延迟
import { trackServerEvent } from '@prooftrace/sdk-nextjs/server';

export async function submitEnterpriseLead(input: { email: string; company: string; seats: number }) {
  const reqHeaders = await headers();
  // ... 校验并写入 CRM / 数据库

  // SDK 内置 2s 超时 + 熔断保护；使用 after() 可做到对业务响应完全零阻塞
  after(() =>
    trackServerEvent('lead_created_server', {
      path: '/contact',
      headers: reqHeaders,
      props: {
        company: input.company,
        seats: input.seats,
        channel: 'nextjs_server_action',
      },
    })
  );

  return { ok: true };
}`;

  const nextjsInstrumentationSnippet = `// instrumentation.ts（项目根目录或 src/instrumentation.ts）
// Next.js 15+ 自动捕获 SSR 渲染、Route Handler、Server Action 与 Middleware 未处理异常
import { createNextRequestErrorHandler } from '@prooftrace/sdk-nextjs/server';

export const onRequestError = createNextRequestErrorHandler({
  globalProperties: {
    site: '${slugifyReleaseName(selectedProject?.name ?? 'official-site')}',
  },
});`;

  const reactEventHookSnippet = `// src/telemetry/events.ts — 使用 SDK 内置工厂集中声明业务事件契约（编译期防拼写与动态事件名）
import { createTypedProofTraceHooks } from '@prooftrace/sdk-react';
// Next.js 项目可直接改为：from '@prooftrace/sdk-nextjs'

export interface AppEventMap {
  select_plan: { plan_id: 'starter' | 'pro' | 'enterprise'; price_usd: number; is_annual: boolean };
  apply_coupon: { coupon_code: string; plan_id: string };
  submit_order: { plan_id: string; amount: number; coupon_used: boolean };
  payment_succeeded: { order_id: string; payment_method: 'card' | 'alipay'; amount: number };
  payment_failed: { error_code: string; amount: number };
  upgrade_modal_viewed: { source: string; current_plan: string };
  pricing_rule_saved: { rule_id: string; tier_count: number };
}

export const { useTrack, useTrackExposure, TrackClick } =
  createTypedProofTraceHooks<AppEventMap>();`;

  const reactCustomCheckoutSnippet = `// src/components/PricingCheckoutCard.tsx — 点击、表单提交、异步支付结果 & 回溯录屏联动
import React, { useState } from 'react';
import { useTrack } from '@/telemetry/events';

const PLANS = [
  { id: 'starter', name: 'Starter', price: 29 },
  { id: 'pro', name: 'Pro Growth', price: 99 },
] as const;

export function PricingCheckoutCard() {
  const { track, trackAndFlush } = useTrack();
  const [plan, setPlan] = useState<(typeof PLANS)[number]>(PLANS[1]);
  const [coupon, setCoupon] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 1) 点击交互埋点：上报选中的套餐与价格（数值自动进入 props_num）
  const handleSelectPlan = (next: (typeof PLANS)[number]) => {
    setPlan(next);
    track('select_plan', {
      plan_id: next.id,
      price_usd: next.price,
      is_annual: false,
    });
  };

  // 2) 表单提交埋点：记录优惠码应用
  const handleApplyCoupon = (e: React.FormEvent) => {
    e.preventDefault();
    const code = coupon.trim().toUpperCase();
    if (!code) return;
    track('apply_coupon', { coupon_code: code, plan_id: plan.id });
  };

  // 3) 异步业务链路：提交 -> 成功（立即 flush 防跳页丢数）或失败（命中 triggerEvents 触发回溯录屏）
  const handleCheckout = async () => {
    setSubmitting(true);
    track('submit_order', {
      plan_id: plan.id,
      amount: plan.price,
      coupon_used: Boolean(coupon.trim()),
    });

    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: plan.id, coupon: coupon.trim() }),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        // 若 replay.triggerEvents 包含 'payment_failed'，将自动回溯上传事故前 60s 录像
        track('payment_failed', {
          error_code: String(data.code || res.status),
          amount: plan.price,
        });
        return;
      }

      // 动态 order_id 放进 props，绝不拼进 event_name；跳往结果页前 flush 确保落盘
      await trackAndFlush('payment_succeeded', {
        order_id: data.orderId,
        payment_method: 'card',
        amount: plan.price,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section>
      <div>
        {PLANS.map((item) => (
          <button key={item.id} type="button" onClick={() => handleSelectPlan(item)}>
            选择 {item.name} (\${item.price})
          </button>
        ))}
      </div>

      <form onSubmit={handleApplyCoupon}>
        <input value={coupon} onChange={(e) => setCoupon(e.target.value)} placeholder="输入优惠码" />
        <button type="submit">应用优惠码</button>
      </form>

      <button type="button" disabled={submitting} onClick={() => void handleCheckout()}>
        {submitting ? '支付处理中...' : '确认支付'}
      </button>
    </section>
  );
}`;

  const reactCustomExposureSnippet = `// src/components/UpgradeModal.tsx — 弹窗/模块曝光埋点（内置 StrictMode 防双发）
import React from 'react';
import { useTrack, useTrackExposure } from '@/telemetry/events';

interface UpgradeModalProps {
  open: boolean;
  source: 'quota_banner' | 'sidebar_cta';
  currentPlan: string;
  onUpgrade: () => void;
}

export function UpgradeModal({ open, source, currentPlan, onUpgrade }: UpgradeModalProps) {
  const { track } = useTrack();

  // useTrackExposure 内置 useRef 防重：每次从关闭变为打开只上报一次，安全兼容 React 18/19 StrictMode
  useTrackExposure(
    'upgrade_modal_viewed',
    { source, current_plan: currentPlan },
    { enabled: open, key: source }
  );

  if (!open) return null;

  return (
    <div role="dialog" aria-modal="true">
      <h3>升级至 Pro 套餐</h3>
      <button
        type="button"
        onClick={() => {
          track('select_plan', { plan_id: 'pro', price_usd: 99, is_annual: true });
          onUpgrade();
        }}
      >
        立即升级
      </button>
    </div>
  );
}`;

  const reactCustomMutationSnippet = `// src/hooks/useSavePricingRule.ts — React 写操作耗时 + HTTP 200 业务错误 + 成功自定义事件
import { useCallback, useState } from 'react';
import { useTrack } from '@/telemetry/events';

export function useSavePricingRule() {
  const { track, trackApiAction } = useTrack();
  const [saving, setSaving] = useState(false);

  const saveRule = useCallback(
    async (payload: { ruleId: string; tiers: Array<{ min: number; discount: number }> }) => {
      setSaving(true);
      const startedAt = Date.now();
      try {
        const res = await fetch('/api/v1/pricing/rules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => ({}));
        const bizSuccess = res.ok && !body.error && (body.code === undefined || body.code < 400);

        // 1) 上报结构化写操作 $api_action（自动驱动「停留与耗时」中的首写耗时 & 写错误率）
        trackApiAction({
          method: 'POST',
          apiPath: '/api/v1/pricing/rules',
          durationMs: Date.now() - startedAt,
          httpStatus: res.status,
          bizSuccess,
          bizErrorCode: bizSuccess ? undefined : (body.code ?? res.status),
          bizErrorMessage: bizSuccess ? undefined : (body.message || body.error),
          isMutation: true,
          category: 'write',
          entityType: 'pricing_rule',
          entityId: payload.ruleId,
          traceId: res.headers.get('x-request-id') || undefined,
        });

        // 2) 业务成功时补充高语义自定义事件，用于转化漏斗与产品功能使用统计
        if (bizSuccess) {
          track('pricing_rule_saved', {
            rule_id: payload.ruleId,
            tier_count: payload.tiers.length,
          });
        }
        return { ok: bizSuccess, data: body };
      } finally {
        setSaving(false);
      }
    },
    [track, trackApiAction]
  );

  return { saveRule, saving };
}`;

  const customEventTrackSnippet = `import { useTrack } from '@prooftrace/sdk-react'; // Next.js 可从 '@prooftrace/sdk-nextjs' 引入

const { track, trackAndFlush } = useTrack();

// 1. 业务关键转化事件（无需在控制台预建表，首次上报即自动收录到项目事件目录）
track('select_plan', {
  plan_id: 'pro',            // 字符串 -> props_str['plan_id']
  price_usd: 99,             // 数值   -> props_num['price_usd']
  is_annual: true,           // 布尔   -> props_str['is_annual']='true' 且 props_num['is_annual']=1
});

// 2. 表单提交 / 订单支付事件（可与「转化漏斗」模板或自定义漏斗直接串联）
track('submit_order', {
  plan_id: 'pro',
  coupon_used: Boolean(couponCode),
  amount: 99,
});

// 3. 页面跳转或支付完成后若马上离开当前页，调用 trackAndFlush 确保立即落盘
await trackAndFlush('payment_succeeded', {
  order_id: order.id,        // 动态 ID 放在 props，绝对不要拼进 event_name！
  payment_method: 'card',
  amount: 99,
});`;

  const customEventAdvancedSnippet = `// 1. 在 on_error 省成本模式下，指定关键业务事件自动触发回溯录屏（前 60s + 后 30s）
<ProofTraceProvider
  apiKey="${snippetApiKey}"
  endpoint="${ingestEndpoint}"
  config={{
    replay: {
      mode: 'on_error',
      bufferWindowMs: 60_000,
      postTriggerMs: 30_000,
      triggerEvents: ['payment_failed', 'checkout_blocked', 'export_timeout'],
      maskAllInputs: true,
    },
  }}
  globalProperties={{ brand: 'novita', run_env: 'prod' }}
>
  {children}
</ProofTraceProvider>

// 2. 统一在请求封装层上报写操作与 HTTP 200 业务错误（自动产出 $api_action）
import { getActiveProofTraceTracker } from '@prooftrace/sdk-react';

const startedAt = Date.now();
getActiveProofTraceTracker()?.trackApiAction({
  method: 'POST',
  apiPath: '/api/v1/pricing/rules',
  durationMs: Date.now() - startedAt,
  httpStatus: 200,
  bizSuccess: false,
  bizErrorCode: 'QUOTA_EXCEEDED',
  bizErrorMessage: 'Discount rule limit reached',
  isMutation: true,
  category: 'write', // 'write' | 'ai_tool' | 'batch' | 'read'
  entityType: 'pricing_rule',
  entityId: 'rule_42',
  traceId: response.headers.get('x-request-id') || undefined,
});`;

  const layeredPrivacySnippet = `// 公开官网 + 登录态控制台推荐：保留公开文案、导航、按钮与公开图片，
// 仅对用户信息、密钥、输入框（含 contenteditable）与终端区域严格脱敏
const SECRET_PATTERNS = [
  /\\b(?:sk|pk|rk|ptk|ghp|gho|xox[baprs])_[A-Za-z0-9_-]{8,}\\b/g,
  /\\bBearer\\s+[A-Za-z0-9._-]{12,}\\b/gi,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/gi,
];

<ProofTraceNextProvider
  config={{
    replay: {
      mode: '${snippetReplayMode}',${snippetReplayMode === 'sample' ? `\n      sampleRate: ${snippetReplaySampleRate},` : ''}
      inlineStylesheet: true,
      maskAllInputs: true,
      recordCanvas: false,
      // 1. 整块占位屏蔽：Web 终端、密钥卡片、用户私有头像/二维码（不采集子树 DOM）
      blockSelector: '[data-pt-block], [data-terminal], .xterm, [data-secret-panel]',
      // 2. 精准文本打码：用户信息、密钥文本、富文本编辑区（避免写 '*' 误伤公开文案）
      maskTextSelector: '[data-pt-mask], [data-user-pii], [data-secret-value], [contenteditable="true"]',
      // 3. 高敏输入框完全忽略输入事件
      ignoreSelector: 'input[type="password"], [data-pt-ignore]',
      // 4. 规则兜底：对命中 maskTextSelector 的文本按密钥/邮箱规则脱敏
      maskTextFn: (text) => {
        let out = text;
        for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
        return out === text ? text.replace(/\\S/g, '*') : out;
      },
    },
  }}
>
  {children}
</ProofTraceNextProvider>`;

  const semanticCatalogSnippet = `curl -X PUT '${consoleOrigin}/api/projects/${snippetProjectId}/catalog' \\
  -H 'Content-Type: application/json' \\${
    authRequired
      ? `\n  -H 'Authorization: Bearer pt_pat_YOUR_WRITE_TOKEN' \\`
      : ''
  }
  -d '{
    "app_name": "${selectedProject?.name ?? 'my-web-app'}",
    "modules": [
      {
        "module_group": "checkout",
        "module_key": "checkout-pay",
        "label": "结算收银台",
        "path": "/checkout",
        "sub_modules": ["card", "invoice"],
        "spec_summary": "用户核对套餐、使用优惠码并完成支付的核心模块"
      }
    ],
    "events": [
      {
        "event_name": "submit_order",
        "event_type": "custom",
        "description": "用户点击确认支付提交订单",
        "properties": [
          { "key": "plan_id", "type": "string", "description": "套餐 ID", "enum_values": ["starter", "pro", "enterprise"] },
          { "key": "amount", "type": "number", "description": "实付金额（USD）" },
          { "key": "coupon_used", "type": "boolean", "description": "是否使用了优惠码" }
        ]
      },
      {
        "event_name": "payment_succeeded",
        "event_type": "custom",
        "description": "支付网关回调成功完成订单"
      }
    ],
    "notes": "核心转化路径：/pricing -> select_plan -> submit_order -> payment_succeeded"
  }'`;

  const securityClientSnippet = `import { createTracker } from '@prooftrace/sdk-web';

const tracker = createTracker({
  apiKey: '${snippetApiKey}',
  endpoint: '${ingestEndpoint.replace(/\/+$/, '')}',
  release: '${snippetRelease}',
  // v0.5.0 默认内置 SecurityPlugin（未配置白名单前以低危基线发现运行，零误报录屏风暴）
  // 域名白名单也可直接在控制台「安全风控 → 策略与名单」配置，SDK 自动通过 /v1/config 同步
  security: {
    enabled: true,
    allowedHosts: ['app.example.com'],
    allowedScriptDomains: ['cdn.example.com'],
    allowedConnectDomains: ['api.example.com'],
    sensitiveRoutes: ['/checkout', '/billing', '/settings', '/admin'],
  },
  replay: {
    mode: '${snippetReplayMode}',
    triggerOnSecurity: true, // 高危安全事件或网关 force_replay 指令自动回溯录屏
    securityTriggerSeverity: 'high',
    maskAllInputs: true,
  },
});

// 订阅采集网关随 /v1/e 返回的实时风控指令（Piggyback SecurityDirective）
const offDirective = tracker.onSecurityDirective((directive) => {
  if (directive.challenge_required || directive.step_up_required) {
    // 弹出 Turnstile / 短信 / MFA 二次验证
    console.info('[ProofTrace Security Directive]', directive.action, directive.reasons);
  }
});`;

  const securityServerSnippet = `// 服务端环境变量（切勿暴露到 NEXT_PUBLIC_* 前端代码）
// PROOFTRACE_API_KEY=${snippetApiKey}
// PROOFTRACE_SECRET_KEY=sk_live_xxxxxxxxxxxxxxxx  (在「安全风控 → 策略与名单」签发)

import { headers } from 'next/headers';
import { createServerTracker } from '@prooftrace/sdk-nextjs/server';

const serverTracker = createServerTracker({
  endpoint: '${ingestEndpoint.replace(/\/+$/, '')}',
});

export async function handleLogin(email: string, passwordOk: boolean) {
  const reqHeaders = await headers();

  // 1. 实时同步风控决策（Fail-Open：超时或网关不可达默认放行 allow，不阻断主流程）
  const risk = await serverTracker.evaluateRisk({
    action_type: 'login',
    target_account: email,
    outcome: passwordOk ? 'success' : 'fail',
    api_route: '/api/auth/login',
    headers: reqHeaders,
  });

  if (risk?.action === 'block') {
    throw new Error('Blocked by ProofTrace security policy');
  }
  if (risk?.action === 'challenge' || risk?.action === 'step_up') {
    return { requireStepUp: true, reasons: risk.matched_rules.map((r) => r.reason) };
  }

  // 2. 上报 server_verified 强可信安全事件（供撞库/爆破/异地登录关联分析）
  await serverTracker.trackSecurityEvent({
    eventName: '$sec_auth_event',
    severity: passwordOk ? 'low' : 'medium',
    outcome: passwordOk ? 'success' : 'fail',
    apiRoute: '/api/auth/login',
    headers: reqHeaders,
  });
}`;

  const securityHttpEvaluateSnippet = `# 非 JS 后端（Go / Python / Java / Rust）可直接带 X-Secret-Key 调用实时风控接口
curl -X POST '${ingestEndpoint.replace(/\/+$/, '')}/v1/risk/evaluate' \\
  -H 'Content-Type: application/json' \\
  -H 'X-Secret-Key: sk_live_YOUR_PROJECT_SECRET_KEY' \\
  -d '{
    "action_type": "login",
    "actor_id": "user_8848",
    "target_account": "alice@example.com",
    "outcome": "fail",
    "api_route": "/api/v1/auth/login",
    "ip": "203.0.113.42",
    "country": "US"
  }'`;

  const currentIdx = NAV_ITEMS.findIndex((item) => item.key === activeSection);
  const prevNav = currentIdx > 0 ? NAV_ITEMS[currentIdx - 1] : null;
  const nextNav = currentIdx >= 0 && currentIdx < NAV_ITEMS.length - 1 ? NAV_ITEMS[currentIdx + 1] : null;

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">接入说明</h1>
          <p className="v-page-subtitle">
            后续新项目接入 ProofTrace 的完整指引，涵盖普通 HTML、React、Next.js 官网与全栈应用、自定义事件配置与上线联调验收
          </p>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {demoSiteUrl && (
            <a href={demoSiteUrl} target="_blank" rel="noreferrer" className="g-btn">
              Demo 演示站 <ArrowUpRight size={13} />
            </a>
          )}
          <Link to={`${ROUTES.projects}?create=1`} className="g-btn g-btn-primary">
            <Plus size={14} /> 新建项目
          </Link>
        </div>
      </div>

      {/* Interactive Project Context Selector */}
      <section className="g-card v-guide-context-bar" data-testid="guide-project-context">
        <div className="v-guide-context-main">
          <div className="v-guide-context-picker">
            <label htmlFor="guide-project-select" className="v-guide-context-label">
              代码片段自动填充项目
            </label>
            <select
              id="guide-project-select"
              className="g-select v-guide-project-select"
              value={selectedProjectId}
              onChange={(e) => handleSelectProject(e.target.value)}
            >
              {projects.length === 0 ? (
                <option value="">暂无项目 · 使用通用占位符示例</option>
              ) : (
                <>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({ENV_META[p.environment].label})
                    </option>
                  ))}
                  <option value="">使用通用占位符示例</option>
                </>
              )}
            </select>
          </div>

          <div className="v-guide-context-chips">
            <div className="v-guide-kv">
              <span className="v-guide-kv-label">采集线路</span>
              <div className="g-segmented" role="group" aria-label="采集线路选择">
                <button
                  type="button"
                  data-testid="guide-route-global"
                  className={ingestRoute === 'global' ? 'active' : ''}
                  onClick={() => setIngestRoute('global')}
                >
                  全球默认
                </button>
                <button
                  type="button"
                  data-testid="guide-route-cn"
                  className={ingestRoute === 'cn' ? 'active' : ''}
                  onClick={() => setIngestRoute('cn')}
                >
                  中国大陆加速
                </button>
                <button
                  type="button"
                  data-testid="guide-route-auto"
                  className={ingestRoute === 'auto' ? 'active' : ''}
                  onClick={() => setIngestRoute('auto')}
                >
                  智能双线
                </button>
              </div>
            </div>

            <div className="v-guide-kv">
              <span className="v-guide-kv-label">Endpoint</span>
              <button
                type="button"
                className="v-project-key-chip v-project-key-copy geist-mono"
                onClick={() => copyText('ctx-endpoint', ingestEndpoint)}
                title="点击复制上报地址"
              >
                <span>{ingestEndpoint}</span>
                {copiedId === 'ctx-endpoint' ? <Check size={11} /> : <Copy size={11} />}
              </button>
            </div>

            <div className="v-guide-kv">
              <span className="v-guide-kv-label">API Key</span>
              {selectedProject && isMaskedKey ? (
                <span
                  className="v-project-key-chip geist-mono"
                  title="当前为只读权限，代码片段已使用占位符，请联系项目所有者获取完整密钥"
                >
                  <Lock size={11} />
                  <span>{selectedProject.public_api_key}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="v-project-key-chip v-project-key-copy geist-mono"
                  onClick={() => copyText('ctx-key', snippetApiKey)}
                  title="点击复制当前代码片段使用的 API Key"
                >
                  <span>
                    {snippetApiKey.length > 28
                      ? `${snippetApiKey.slice(0, 26)}...`
                      : snippetApiKey}
                  </span>
                  {copiedId === 'ctx-key' ? <Check size={11} /> : <Copy size={11} />}
                </button>
              )}
            </div>

            <button
              type="button"
              data-testid="guide-toggle-ignore-config"
              className={`g-btn g-btn-sm ${ignoreConfigOpen ? 'g-btn-primary' : ''}`}
              onClick={() => setIgnoreConfigOpen((open) => !open)}
              title="配置接入代码中的第三方运营平台预设与自定义网络忽略白名单"
            >
              <SlidersHorizontal size={12} /> 网络白名单 ({selectedIgnorePresets.length}/
              {ALL_NETWORK_IGNORE_PRESETS.length}
              {customIgnoreUrls.length > 0 ? ` +${customIgnoreUrls.length}` : ''})
            </button>

            {selectedProject && (
              <Link
                to={buildProjectSettingsPath(selectedProject.id)}
                className="g-btn g-btn-sm"
                title="前往当前项目的设置与白名单配置"
              >
                <Settings size={12} /> 项目设置
              </Link>
            )}
          </div>
        </div>

        {ignoreConfigOpen && (
          <div className="v-guide-ignore-panel" data-testid="guide-ignore-config-panel">
            <div className="v-guide-ignore-header">
              <div>
                <div className="v-guide-ignore-title">
                  网络监控忽略白名单（实时同步至下方所有接入代码片段）
                </div>
                <p className="v-guide-ignore-desc">
                  SDK 默认自动忽略以下 5 类常见运营/埋点/广告平台域名，避免因广告拦截或网络策略产生{' '}
                  <code className="geist-mono">status=0</code> 噪音；同时故意保留支付（Stripe）与人机校验（Turnstile）监控。
                </p>
              </div>
              <div className="v-guide-ignore-actions">
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  data-testid="guide-ignore-select-all"
                  onClick={() => setSelectedIgnorePresets([...ALL_NETWORK_IGNORE_PRESETS])}
                >
                  全部启用
                </button>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  data-testid="guide-ignore-clear-presets"
                  onClick={() => setSelectedIgnorePresets([])}
                >
                  仅用自定义
                </button>
              </div>
            </div>

            <div className="v-guide-preset-grid">
              {NETWORK_IGNORE_PRESET_OPTIONS.map((opt) => {
                const active = selectedIgnorePresets.includes(opt.key);
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="switch"
                    aria-checked={active}
                    data-testid={`guide-ignore-preset-${opt.key}`}
                    className={`v-guide-preset-chip ${active ? 'active' : ''}`}
                    onClick={() => toggleIgnorePreset(opt.key)}
                  >
                    <span className="v-guide-preset-chip-title">
                      {active ? <Check size={12} /> : <Plus size={12} />}
                      {opt.label}
                    </span>
                    <span className="v-guide-preset-chip-desc">{opt.examples}</span>
                  </button>
                );
              })}
            </div>

            <div className="v-guide-ignore-custom">
              <label htmlFor="guide-custom-ignore-urls" className="v-guide-context-label">
                自定义忽略白名单（逗号或换行分隔，支持路径子串、域名或{' '}
                <code className="geist-mono">*.vendor.com</code> 通配符）
              </label>
              <input
                id="guide-custom-ignore-urls"
                data-testid="guide-custom-ignore-input"
                type="text"
                className="g-input geist-mono"
                value={customIgnoreInput}
                onChange={(e) => setCustomIgnoreInput(e.target.value)}
                placeholder="/health, *.my-tracker.com, metrics.internal.cn"
              />
            </div>
          </div>
        )}

        {selectedProject && isMaskedKey && (
          <div className="v-guide-context-note">
            当前账号对「{selectedProject.name}」为只读权限，下方代码示例中的 <code className="geist-mono">apiKey</code>{' '}
            已自动替换为占位符，上线前请联系项目所有者或编辑者获取完整密钥。
          </div>
        )}
      </section>

      {/* Main Two-Column Guide Layout */}
      <div className="v-settings-layout">
        <aside className="v-settings-nav" aria-label="接入说明章节">
          {NAV_ITEMS.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              type="button"
              className={`v-settings-nav-item ${activeSection === key ? 'active' : ''}`}
              aria-current={activeSection === key ? 'true' : undefined}
              data-testid={`guide-nav-${key}`}
              onClick={() => setSection(key)}
            >
              <Icon size={14} />
              <span>{label}</span>
            </button>
          ))}
        </aside>

        <div className="v-guide-content">
          {/* ==================== 1. Quickstart Overview ==================== */}
          {activeSection === 'quickstart' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">新项目接入四步走</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="g-badge g-badge-gray geist-mono">@prooftrace/sdk-web</span>
                    <span className="g-badge g-badge-blue geist-mono">@prooftrace/sdk-react</span>
                    <span className="g-badge g-badge-purple geist-mono">@prooftrace/sdk-nextjs</span>
                    <span className="g-badge g-badge-green geist-mono">@prooftrace/cli</span>
                  </div>
                </div>
                <div className="v-card-body v-guide-stack">
                  <div className="v-guide-steps-grid">
                    <div className="v-guide-step-card">
                      <div className="v-guide-step-num geist-mono">01</div>
                      <div className="v-guide-step-title">新建项目与域名白名单</div>
                      <p className="v-guide-text">
                        在「全部项目」按 <code className="geist-mono">dev / test / staging / prod</code> 独立创建项目，获取专属{' '}
                        <code className="geist-mono">public_api_key</code>，并在{' '}
                        <code className="geist-mono">allowed_origins</code> 配置站点来源域名（支持{' '}
                        <code className="geist-mono">*.example.com</code>）。
                      </p>
                    </div>

                    <div className="v-guide-step-card">
                      <div className="v-guide-step-num geist-mono">02</div>
                      <div className="v-guide-step-title">按技术栈选择专用 SDK</div>
                      <p className="v-guide-text">
                        静态页 / 多页站点直接用 ESM CDN 引入 <code className="geist-mono">@prooftrace/sdk-web</code>；
                        React SPA 安装 <code className="geist-mono">@prooftrace/sdk-react</code>；
                        Next.js 官网与全栈应用安装 <code className="geist-mono">@prooftrace/sdk-nextjs</code>（含同源反代与服务端上报）。
                      </p>
                    </div>

                    <div className="v-guide-step-card">
                      <div className="v-guide-step-num geist-mono">03</div>
                      <div className="v-guide-step-title">绑定身份与自定义埋点</div>
                      <p className="v-guide-text">
                        React / Next.js 直接向 Provider 传 <code className="geist-mono">user</code> 自动同步{' '}
                        <code className="geist-mono">identify / reset</code>；业务埋点用{' '}
                        <code className="geist-mono">useTrack()</code>、<code className="geist-mono">data-pt-event</code> 或{' '}
                        <code className="geist-mono">trackServerEvent()</code>。
                      </p>
                    </div>

                    <div className="v-guide-step-card">
                      <div className="v-guide-step-num geist-mono">04</div>
                      <div className="v-guide-step-title">验收数据、SourceMap 与告警</div>
                      <p className="v-guide-text">
                        在浏览器 Network 面板确认 <code className="geist-mono">POST /v1/e</code>（或同源{' '}
                        <code className="geist-mono">/__pt/v1/e</code>）返回{' '}
                        <code className="geist-mono">202</code>，上传构建 SourceMap 并在控制台「稳定性与性能」「会话回放」「AI 分析」完成验收。
                      </p>
                    </div>
                  </div>

                  <div className="v-guide-quick-links">
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('html')}
                    >
                      <FileCode2 size={13} /> 普通 HTML 接入 <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('react')}
                    >
                      <Code2 size={13} /> React 项目接入 <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('nextjs')}
                    >
                      <Layers size={13} /> Next.js 项目接入 <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('custom-events')}
                    >
                      <SlidersHorizontal size={13} /> 自定义事件配置 <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('stability')}
                    >
                      <Activity size={13} /> 稳定性与 SourceMap <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="g-btn"
                      onClick={() => setSection('security')}
                    >
                      <Lock size={13} /> 安全采集与风控 <ArrowRight size={12} />
                    </button>
                  </div>
                </div>
              </section>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">初始化后自动采集的内置事件</span>
                  <span className="g-badge g-badge-green">开箱即用</span>
                </div>
                <div className="v-guide-table-wrap">
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>内置事件名</th>
                        <th>触发方式</th>
                        <th>自动采集内容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {BUILTIN_EVENTS_TABLE.map((row) => (
                        <tr key={row.name}>
                          <td className="geist-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                            {row.name}
                          </td>
                          <td style={{ whiteSpace: 'nowrap', color: 'var(--ds-gray-900)' }}>{row.trigger}</td>
                          <td style={{ color: 'var(--ds-gray-900)', lineHeight: 1.55 }}>{row.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">多环境与录屏策略推荐</span>
                </div>
                <div className="v-guide-table-wrap">
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>环境</th>
                        <th>Key 前缀</th>
                        <th>推荐 replay.mode</th>
                        <th>建议配置</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td><span className="g-badge g-badge-blue geist-mono">DEV / TEST</span></td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>pk_test_*</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>always</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>全量录制便于 QA 复现与联调；可开启 <code className="geist-mono">debug: true</code>。</td>
                      </tr>
                      <tr>
                        <td><span className="g-badge g-badge-amber geist-mono">STAGING</span></td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>pk_test_*</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>always / sample</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>回归验证脱敏规则（<code className="geist-mono">maskAllInputs</code> / <code className="geist-mono">.rr-block</code>）与域名白名单。</td>
                      </tr>
                      <tr>
                        <td><span className="g-badge g-badge-red geist-mono">PROD</span></td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>pk_live_*</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>on_error</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>报错、挫败点击（<code className="geist-mono">triggerOnFrustration</code>）或命中 <code className="geist-mono">triggerEvents</code> 时回溯上传前 60s + 后 30s，节省 85%+ 流量与存储；务必收紧 <code className="geist-mono">allowed_origins</code> 并配合 CI 上传 SourceMap。</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* ==================== 2. Plain HTML Integration ==================== */}
          {activeSection === 'html' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">方式一：ESM CDN 零构建引入（推荐）</span>
                  <span className="g-badge g-badge-green">含自动停留 + 异常 + rrweb 录屏</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    适用于纯静态 HTML 落地页、官网、jQuery / 多页应用（MPA）或服务端模板渲染（Django / Rails / Go Template / PHP）。
                    <code className="geist-mono">@prooftrace/sdk-web</code> 发布为标准浏览器 ESM，直接通过{' '}
                    <code className="geist-mono">&lt;script type="module"&gt;</code> 引入即可获得完整的自动采集与会话回放能力。
                  </p>
                  <CodeBlock
                    id="html-esm"
                    title="index.html"
                    lang="html"
                    code={htmlEsmSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <div className="v-callout">
                    <span>
                      <strong>内网 / 无公网 CDN 提示：</strong>若业务页面运行在隔离内网环境，可先通过打包工具将{' '}
                      <code className="geist-mono">@prooftrace/sdk-web</code> 产物托管至公司静态资源 CDN，再将上方{' '}
                      <code className="geist-mono">import</code> 地址替换为内部地址。
                    </span>
                  </div>
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">在 HTML 页面中上报自定义事件与绑定用户身份</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    普通 HTML 页面推荐使用 <code className="geist-mono">data-pt-event</code> 统一事件委托，无需给每个按钮手写点击脚本；
                    因为 <code className="geist-mono">type="module"</code> 默认延迟执行，其他脚本中请使用可选链{' '}
                    <code className="geist-mono">window.prooftrace?.track(...)</code> 调用。
                  </p>
                  <CodeBlock
                    id="html-events"
                    title="landing-page.html"
                    lang="html"
                    code={htmlEventsSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">方式二：纯 HTTP 直接上报（零外部脚本兜底）</span>
                  <span className="g-badge g-badge-gray geist-mono">POST /v1/e</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    若页面有极严苛的 CSP / 离线限制、仅需上报少量关键自定义事件且不需要 <code className="geist-mono">rrweb</code>{' '}
                    录屏，可直接按 ProofTrace 协议向采集网关 <code className="geist-mono">POST {ingestEndpoint.replace(/\/+$/, '')}/v1/e</code>{' '}
                    发送 JSON 批次。
                  </p>
                  <CodeBlock
                    id="html-http-fallback"
                    title="minimal-beacon.html"
                    lang="html"
                    code={htmlHttpFallbackSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>
            </>
          )}

          {/* ==================== 3. React Integration ==================== */}
          {activeSection === 'react' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 1：安装 @prooftrace/sdk-react 与配置环境变量</span>
                  <div className="g-segmented" role="group" aria-label="选择包管理器">
                    {(['pnpm', 'npm', 'yarn'] as PkgManager[]).map((pm) => (
                      <button
                        key={pm}
                        type="button"
                        className={pkgManager === pm ? 'active' : ''}
                        onClick={() => setPkgManager(pm)}
                      >
                        <span className="geist-mono">{pm}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    Vite / CRA / React Router SPA 推荐直接安装{' '}
                    <code className="geist-mono">@prooftrace/sdk-react</code>（自动依赖{' '}
                    <code className="geist-mono">@prooftrace/sdk-web</code>），开箱内置 StrictMode 单例防重、
                    <code className="geist-mono">ProofTraceErrorBoundary</code>、声明式{' '}
                    <code className="geist-mono">data-pt-event</code> 点击委托与类型安全 Hooks。
                  </p>
                  <CodeBlock
                    id="react-install"
                    title="Terminal"
                    lang="bash"
                    code={INSTALL_CMD_REACT[pkgManager]}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <CodeBlock
                    id="react-env"
                    title=".env.production"
                    lang="env"
                    code={reactEnvSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <div className="v-callout">
                    <span>
                      <strong>Next.js 项目提示：</strong>若项目使用 Next.js App Router / Pages Router，请前往{' '}
                      <button
                        type="button"
                        className="v-inline-link"
                        style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
                        onClick={() => setSection('nextjs')}
                      >
                        Next.js 项目接入
                      </button>{' '}
                      使用专用的 <code className="geist-mono">@prooftrace/sdk-nextjs</code>（含同源反代与服务端上报）。
                      另外切勿将个人 MCP 令牌（<code className="geist-mono">pt_pat_*</code>）写入前端代码。
                    </span>
                  </div>
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 2：挂载 ProofTraceProvider 与 ErrorBoundary</span>
                  <span className="g-badge g-badge-blue geist-mono">StrictMode &amp; HMR 安全</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    无需手写单例模块或自定义 ErrorBoundary：在根组件包裹{' '}
                    <code className="geist-mono">&lt;ProofTraceProvider&gt;</code>，传入{' '}
                    <code className="geist-mono">user</code> 即可自动打通 <code className="geist-mono">identify()</code> 与登出{' '}
                    <code className="geist-mono">reset()</code>，并自动监听 SPA 路由跳转与页面渲染异常。
                  </p>
                  <CodeBlock
                    id="react-provider"
                    title="src/App.tsx"
                    lang="tsx"
                    code={reactProviderSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 3：在业务组件中使用 Hooks 上报事件与子模块</span>
                  <button
                    type="button"
                    className="g-btn g-btn-sm"
                    onClick={() => setSection('custom-events')}
                  >
                    强类型契约与更多示范 <ArrowRight size={12} />
                  </button>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    组件内通过 <code className="geist-mono">useTrack()</code> 上报点击与异步结果，用{' '}
                    <code className="geist-mono">useTrackExposure()</code> 安全上报弹窗/模块曝光（内置防重），用{' '}
                    <code className="geist-mono">useSubModule()</code> 切分页内 Tab 停留时长，或用{' '}
                    <code className="geist-mono">&lt;TrackClick&gt;</code> / <code className="geist-mono">data-pt-event</code> 声明式埋点。
                  </p>
                  <CodeBlock
                    id="react-hooks"
                    title="src/components/CheckoutPanel.tsx"
                    lang="tsx"
                    code={reactComponentHooksSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 4：进阶场景（嵌套 Auth、React 19 根错误钩子、拦截器与微前端）</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <CodeBlock
                    id="react-advanced"
                    title="auth-interceptor-microfrontend.tsx"
                    lang="tsx"
                    code={reactAdvancedSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>
            </>
          )}

          {/* ==================== 3.5 Next.js Integration ==================== */}
          {activeSection === 'nextjs' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 1：安装 @prooftrace/sdk-nextjs 与配置环境变量</span>
                  <div className="g-segmented" role="group" aria-label="选择包管理器">
                    {(['pnpm', 'npm', 'yarn'] as PkgManager[]).map((pm) => (
                      <button
                        key={pm}
                        type="button"
                        className={pkgManager === pm ? 'active' : ''}
                        onClick={() => setPkgManager(pm)}
                      >
                        <span className="geist-mono">{pm}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    专为 Next.js 官网与全栈应用设计：包含<strong>客户端自动初始化</strong>（不调用{' '}
                    <code className="geist-mono">useSearchParams</code>，100% 保留 SSG / ISR 静态生成）、
                    <strong>同源反代插件</strong>（绕过 AdBlocker 与 CORS）、<strong>RSC 零 JS 声明式埋点</strong>、
                    <strong>动态路由归一化</strong>，以及 <strong>Node / Edge 服务端上报与全局错误采集</strong>。
                  </p>
                  <CodeBlock
                    id="nextjs-install"
                    title="Terminal"
                    lang="bash"
                    code={INSTALL_CMD_NEXTJS[pkgManager]}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <CodeBlock
                    id="nextjs-env"
                    title=".env.production"
                    lang="env"
                    code={nextjsEnvSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 2：在 next.config.ts 开启同源反代与 Release 注入</span>
                  <span className="g-badge g-badge-green">防 AdBlocker 拦截</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    官网访客常安装广告拦截插件，直接请求第三方上报域名容易丢数。使用{' '}
                    <code className="geist-mono">withProofTrace</code> 只需 1 行即可将{' '}
                    <code className="geist-mono">/__pt/v1/*</code> 自动重写转发到 ProofTrace 采集网关，并自动读取 CI Git Commit SHA 作为{' '}
                    <code className="geist-mono">release</code> 版本号。
                  </p>
                  <CodeBlock
                    id="nextjs-config"
                    title="next.config.ts"
                    lang="ts"
                    code={nextjsConfigSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 3：在 app/layout.tsx 挂载 ProofTraceNextProvider</span>
                  <span className="g-badge g-badge-blue geist-mono">App Router · SSG / ISR 安全</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    直接在 Server Component 根布局引入 <code className="geist-mono">&lt;ProofTraceNextProvider&gt;</code>，
                    不会把整个页面降级为客户端组件，也不强制要求包裹 <code className="geist-mono">&lt;Suspense&gt;</code>；
                    动态路由如 <code className="geist-mono">/blog/ai-launch</code> 会自动归一化为{' '}
                    <code className="geist-mono">/blog/[slug]</code> 聚合统计停留时长。
                  </p>
                  <CodeBlock
                    id="nextjs-layout"
                    title="app/layout.tsx"
                    lang="tsx"
                    code={nextjsLayoutSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 4：在 RSC、Client 组件与 Server Action 中上报事件</span>
                  <div className="g-segmented" role="tablist" aria-label="Next.js 埋点场景">
                    {(
                      [
                        ['rsc', 'Server Component (零 JS)'],
                        ['client', 'Client 强类型 Hook'],
                        ['server', 'Server Action / API'],
                      ] as Array<[NextCustomDemoTab, string]>
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={nextCustomTab === key}
                        data-testid={`next-custom-tab-${key}`}
                        className={nextCustomTab === key ? 'active' : ''}
                        onClick={() => setNextCustomTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="v-card-body v-guide-stack">
                  {nextCustomTab === 'rsc' && (
                    <>
                      <p className="v-guide-text">
                        官网落地页、定价页等纯 Server Component 无需改成{' '}
                        <code className="geist-mono">&apos;use client&apos;</code>，直接在按钮或链接上标注{' '}
                        <code className="geist-mono">data-pt-event</code> 与{' '}
                        <code className="geist-mono">data-pt-prop-*</code>，根布局 Provider 会自动冒泡捕获并自动识别数字与布尔类型。
                      </p>
                      <CodeBlock
                        id="nextjs-rsc"
                        title="app/pricing/page.tsx"
                        lang="tsx"
                        code={nextjsRscSnippet}
                        copiedId={copiedId}
                        onCopy={copyText}
                      />
                    </>
                  )}
                  {nextCustomTab === 'client' && (
                    <>
                      <p className="v-guide-text">
                        交互表单、弹窗等 Client Component 可直接从{' '}
                        <code className="geist-mono">@prooftrace/sdk-nextjs</code> 引入{' '}
                        <code className="geist-mono">createTypedProofTraceHooks</code>，获得与 React 版完全一致的强类型事件提示。
                      </p>
                      <CodeBlock
                        id="nextjs-client"
                        title="src/telemetry/events.ts & DemoForm.tsx"
                        lang="tsx"
                        code={nextjsClientSnippet}
                        copiedId={copiedId}
                        onCopy={copyText}
                      />
                    </>
                  )}
                  {nextCustomTab === 'server' && (
                    <>
                      <p className="v-guide-text">
                        在 Server Actions、Route Handlers 或 Webhook 回调中，使用轻量级子入口{' '}
                        <code className="geist-mono">@prooftrace/sdk-nextjs/server</code>（零 React / DOM / rrweb 依赖，Node 与 Edge Runtime 均可用）直接上报高可信服务端事件。
                      </p>
                      <CodeBlock
                        id="nextjs-server"
                        title="app/actions/lead.ts"
                        lang="ts"
                        code={nextjsServerSnippet}
                        copiedId={copiedId}
                        onCopy={copyText}
                      />
                    </>
                  )}
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">Step 5：（推荐）接入 Next.js 15+ 服务端全局异常采集</span>
                  <span className="g-badge g-badge-purple geist-mono">instrumentation.ts</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    只需 2 行导出 <code className="geist-mono">onRequestError</code>，即可自动捕获 SSR 渲染、Route Handler、Server Action 与 Middleware 的未处理异常并关联{' '}
                    <code className="geist-mono">traceparent</code> / <code className="geist-mono">x-request-id</code>。
                  </p>
                  <CodeBlock
                    id="nextjs-instrumentation"
                    title="instrumentation.ts"
                    lang="ts"
                    code={nextjsInstrumentationSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>
            </>
          )}

          {/* ==================== 4. Custom Events Guide ==================== */}
          {activeSection === 'custom-events' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">1. 上报自定义事件：Schema-less 自动发现</span>
                  <span className="g-badge g-badge-green">无需提前建表</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    ProofTrace 采用<strong>零预注册（Schema-less）</strong>机制：业务代码首次调用{' '}
                    <code className="geist-mono">tracker.track(eventName, props)</code> 后，采集网关会自动将事件名与属性类型登记到当前项目的事件目录（
                    <code className="geist-mono">/api/schema</code>），数秒内即可在「总览」「会话回放筛选」和「AI 分析」中直接使用。
                  </p>
                  <CodeBlock
                    id="custom-track"
                    title="business-events.ts"
                    lang="ts"
                    code={customEventTrackSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">2. React / Next.js 中的自定义事件完整示范</span>
                  <span className="g-badge g-badge-blue geist-mono">@prooftrace/sdk-react</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    推荐使用 SDK 内置的 <code className="geist-mono">createTypedProofTraceHooks&lt;AppEventMap&gt;()</code>{' '}
                    集中约束事件名和属性结构（编译期杜绝拼写错误和把动态 ID 拼进事件名），再在 React / Next.js 组件的交互回调、曝光副作用与写操作 Hook 中复用：
                  </p>

                  <CodeBlock
                    id="custom-react-hook"
                    title="src/telemetry/events.ts"
                    lang="ts"
                    code={reactEventHookSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />

                  <div className="v-guide-subblock">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span className="v-guide-subblock-title">组件与业务场景示范</span>
                      <div className="g-segmented" role="tablist" aria-label="React 自定义事件场景">
                        {(
                          [
                            ['checkout', '点击 + 表单 + 异步支付'],
                            ['exposure', '弹窗曝光（防 StrictMode 双发）'],
                            ['mutation', '写操作 Hook ($api_action)'],
                          ] as Array<[ReactCustomDemoTab, string]>
                        ).map(([key, label]) => (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={reactCustomTab === key}
                            data-testid={`react-custom-tab-${key}`}
                            className={reactCustomTab === key ? 'active' : ''}
                            onClick={() => setReactCustomTab(key)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {reactCustomTab === 'checkout' && (
                      <CodeBlock
                        id="custom-react-checkout"
                        title="src/components/PricingCheckoutCard.tsx"
                        lang="tsx"
                        code={reactCustomCheckoutSnippet}
                        copiedId={copiedId}
                        onCopy={copyText}
                      />
                    )}
                    {reactCustomTab === 'exposure' && (
                      <>
                        <div className="v-callout">
                          <span>
                            <strong>避坑提示：</strong>切勿在 React 函数组件体（render 阶段）直接调用{' '}
                            <code className="geist-mono">track()</code>，否则每次 state 更新都会重复上报；请直接使用{' '}
                            <code className="geist-mono">useTrackExposure()</code>（内置 <code className="geist-mono">useRef</code> 去重，安全兼容 StrictMode）。
                          </span>
                        </div>
                        <CodeBlock
                          id="custom-react-exposure"
                          title="src/components/UpgradeModal.tsx"
                          lang="tsx"
                          code={reactCustomExposureSnippet}
                          copiedId={copiedId}
                          onCopy={copyText}
                        />
                      </>
                    )}
                    {reactCustomTab === 'mutation' && (
                      <CodeBlock
                        id="custom-react-mutation"
                        title="src/hooks/useSavePricingRule.ts"
                        lang="ts"
                        code={reactCustomMutationSnippet}
                        copiedId={copiedId}
                        onCopy={copyText}
                      />
                    )}
                  </div>
                </div>
              </section>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">3. 命名规范与平台护栏（必读）</span>
                  <span className="g-badge g-badge-amber">防止基数爆炸</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <div className="v-guide-do-dont">
                    <div className="v-guide-rule-box v-guide-rule-do">
                      <div className="v-guide-rule-title">推荐做法</div>
                      <ul className="v-guide-list">
                        <li>
                          使用稳定的小写 <code className="geist-mono">snake_case</code>（动词_名词），如{' '}
                          <code className="geist-mono">select_plan</code>、<code className="geist-mono">submit_order</code>、
                          <code className="geist-mono">export_report</code>。
                        </li>
                        <li>
                          动态实体（订单号、模型 ID、优惠码）全部放入第二参数 <code className="geist-mono">props</code>。
                        </li>
                        <li>
                          数值指标直接传 <code className="geist-mono">number</code>（如 <code className="geist-mono">amount: 99</code>），后端自动入{' '}
                          <code className="geist-mono">props_num</code> 支持数值聚合。
                        </li>
                      </ul>
                    </div>
                    <div className="v-guide-rule-box v-guide-rule-dont">
                      <div className="v-guide-rule-title">避免踩坑</div>
                      <ul className="v-guide-list">
                        <li>
                          <strong>切勿把动态 ID 拼进事件名</strong>（如{' '}
                          <code className="geist-mono">click_order_10086</code>），会迅速耗尽 2,000 个事件上限并被折叠为{' '}
                          <code className="geist-mono">$overflow_event</code>。
                        </li>
                        <li>
                          不要以 <code className="geist-mono">$</code> 开头（系统内置保留前缀，如{' '}
                          <code className="geist-mono">$pageview</code>、<code className="geist-mono">$api_action</code>）。
                        </li>
                        <li>
                          切勿在 <code className="geist-mono">props</code> 中上报密码、Token、银行卡号等敏感明文。
                        </li>
                      </ul>
                    </div>
                  </div>
                </div>
                <div className="v-guide-table-wrap" style={{ borderTop: '1px solid var(--ds-gray-alpha-200)' }}>
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>校验护栏</th>
                        <th>上限</th>
                        <th>说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {GUARDRAILS_TABLE.map((item) => (
                        <tr key={item.rule}>
                          <td style={{ fontWeight: 500 }}>{item.rule}</td>
                          <td className="geist-mono" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                            {item.limit}
                          </td>
                          <td style={{ color: 'var(--ds-gray-900)' }}>{item.note}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">4. 进阶自定义事件配置：触发录屏、写操作与全局属性</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    除常规 <code className="geist-mono">track()</code> 外，还可以将自定义事件与{' '}
                    <code className="geist-mono">on_error</code> 回溯录屏联动、在统一请求层上报{' '}
                    <code className="geist-mono">$api_action</code>，或注入全局维度属性：
                  </p>
                  <CodeBlock
                    id="custom-advanced"
                    title="advanced-custom-events.tsx"
                    lang="tsx"
                    code={customEventAdvancedSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">5. 在漏斗与 AI Agent / MCP 中使用自定义事件</span>
                  <span className="g-badge g-badge-purple">
                    <Sparkles size={11} /> Semantic Catalog
                  </span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <div className="v-guide-subblock">
                    <div className="v-guide-subblock-title">A. 在「AI 分析」中直接提问或固化转化漏斗</div>
                    <p className="v-guide-text">
                      进入项目 → <strong>AI 分析</strong>（或通过企业飞书私聊机器人），直接用自然语言提问即可自动结合项目已收录的自定义事件名、页面路径前缀（<code className="geist-mono">url_path_prefix</code>）、属性条件（<code className="geist-mono">props_str</code>）与身份绑定（<code className="geist-mono">$identify</code>）计算转化漏斗、排查流失异常并一键固化为团队共享分析。
                    </p>
                  </div>

                  <div className="v-guide-subblock">
                    <div className="v-guide-subblock-title">B. （可选）同步 Semantic Catalog 语义说明，赋能 Agent / MCP</div>
                    <p className="v-guide-text">
                      如果想让内置 Agent Workbench 或 Cursor / Claude MCP 精准理解每个模块、自定义事件与属性枚举值的业务含义，可在 CI 发布时调用{' '}
                      <code className="geist-mono">PUT /api/projects/:projectId/catalog</code> 注册语义文档
                      {authRequired ? (
                        <>
                          （需在{' '}
                          <Link to={ROUTES.tokens} className="v-inline-link">
                            个人 MCP 令牌
                          </Link>{' '}
                          中勾选 <code className="geist-mono">write</code> 权限签发 Bearer Token）
                        </>
                      ) : null}
                      ：
                    </p>
                    <CodeBlock
                      id="semantic-catalog"
                      title="sync-catalog.sh"
                      lang="bash"
                      code={semanticCatalogSnippet}
                      copiedId={copiedId}
                      onCopy={copyText}
                    />
                  </div>
                </div>
              </section>
            </>
          )}

          {/* ==================== 5. Stability, SourceMaps, Web Vitals & Alerts ==================== */}
          {activeSection === 'stability' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">1. 生产环境 SourceMap 源码还原（@prooftrace/cli）</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="g-badge g-badge-green geist-mono">v0.4.0 · Debug ID + Release 匹配</span>
                    <div className="g-segmented" role="group" aria-label="选择包管理器">
                      {(['pnpm', 'npm', 'yarn'] as PkgManager[]).map((pm) => (
                        <button
                          key={pm}
                          type="button"
                          className={pkgManager === pm ? 'active' : ''}
                          onClick={() => setPkgManager(pm)}
                        >
                          <span className="geist-mono">{pm}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    生产打包产物经过压缩混淆，上报堆栈默认只显示打包后的行列号。通过{' '}
                    <code className="geist-mono">@prooftrace/cli</code> 在 CI 构建阶段生成{' '}
                    <code className="geist-mono">hidden</code> SourceMap 并上传至 ProofTrace（同时自动删除本地{' '}
                    <code className="geist-mono">.map</code> 文件避免暴露源码），即可在「稳定性与性能 → 错误 Issues」中按{' '}
                    <code className="geist-mono">debugId</code> 与 <code className="geist-mono">release</code> 自动还原原始文件、行号与上下文代码。
                  </p>
                  <CodeBlock
                    id="stability-cli-install"
                    title="Terminal"
                    lang="bash"
                    code={INSTALL_CMD_CLI[pkgManager]}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />

                  <div className="v-guide-subblock">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span className="v-guide-subblock-title">选择上传方式</span>
                      <div className="g-segmented" role="tablist" aria-label="SourceMap 上传方式">
                        {(
                          [
                            ['vite', 'Vite 构建插件（推荐）'],
                            ['cli', 'CI CLI 命令行（通用）'],
                          ] as Array<[SourceMapDemoTab, string]>
                        ).map(([key, label]) => (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={sourceMapTab === key}
                            data-testid={`stability-sourcemap-tab-${key}`}
                            className={sourceMapTab === key ? 'active' : ''}
                            onClick={() => setSourceMapTab(key)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {sourceMapTab === 'vite' ? (
                      <>
                        <p className="v-guide-text">
                          Vite 项目推荐使用 <code className="geist-mono">@prooftrace/cli/vite</code>：构建时自动启用{' '}
                          <code className="geist-mono">build.sourcemap = &apos;hidden&apos;</code>，向 bundle 注入{' '}
                          <code className="geist-mono">window._debugIds</code>，并在打包结束后自动上传并清理{' '}
                          <code className="geist-mono">.map</code>。
                        </p>
                        <CodeBlock
                          id="stability-sourcemap-vite"
                          title="vite.config.ts"
                          lang="ts"
                          code={viteSourceMapSnippet}
                          copiedId={copiedId}
                          onCopy={copyText}
                        />
                      </>
                    ) : (
                      <>
                        <p className="v-guide-text">
                          Webpack / Next.js / Rspack / Rollup 等任意构建工具可直接在 CI 构建完成后执行 CLI 上传；支持通过{' '}
                          <code className="geist-mono">PROOFTRACE_API_URL</code>、
                          <code className="geist-mono">PROOFTRACE_TOKEN</code>、
                          <code className="geist-mono">PROOFTRACE_PROJECT_ID</code>、
                          <code className="geist-mono">PROOFTRACE_RELEASE</code> 环境变量读取默认参数。
                        </p>
                        <CodeBlock
                          id="stability-sourcemap-cli"
                          title="ci-upload-sourcemaps.sh"
                          lang="bash"
                          code={cliSourceMapSnippet}
                          copiedId={copiedId}
                          onCopy={copyText}
                        />
                      </>
                    )}
                  </div>

                  <div className="v-callout">
                    <span>
                      <strong>核对已上传制品：</strong>请确保前端 SDK 初始化的{' '}
                      <code className="geist-mono">release</code> 与上传参数完全一致。上传令牌需在{' '}
                      <Link to={ROUTES.tokens} className="v-inline-link">
                        个人 MCP 令牌
                      </Link>{' '}
                      签发（勾选 <code className="geist-mono">write</code> 权限）；上传后可在
                      {selectedProject ? (
                        <>
                          {' '}
                          <Link
                            to={buildProjectSettingsPath(selectedProject.id, 'sourcemaps')}
                            className="v-inline-link"
                          >
                            项目设置 → SourceMap 制品
                          </Link>
                        </>
                      ) : (
                        '「项目设置 → SourceMap 制品」'
                      )}
                      查看版本覆盖与删除旧制品。
                    </span>
                  </div>
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">2. API 健康度无偏采样、第三方运营平台白名单与 Trace 穿透</span>
                  <span className="g-badge g-badge-blue geist-mono">P50 / P95 / P99</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    默认情况下 SDK 会 100% 采集接口异常（4xx/5xx、断网）与慢请求，并<strong>默认自动忽略 5 大类常见第三方运营/埋点/广告/客服平台</strong>（Google GA4/GTM/Ads、Meta/TikTok/Clarity/Bing/LinkedIn/X/Reddit、百度/巨量引擎/火山/腾讯广点通/友盟/神策/GrowingIO、Amplitude/Mixpanel/PostHog/Segment/Vercel Analytics、Brevo/HubSpot/Intercom/Crisp/AppsFlyer）。你可以通过{' '}
                    <code className="geist-mono">network.ignoreDefaultAnalytics</code>（<code className="geist-mono">boolean | preset[]</code>）与{' '}
                    <code className="geist-mono">network.ignoreUrls</code>（支持子串、<code className="geist-mono">*.domain.com</code> 通配符与正则），或运行时调用{' '}
                    <code className="geist-mono">tracker.addNetworkIgnoreUrls(...)</code> 自定义白名单；也可点击上方「网络白名单」按钮可视化生成配置。
                  </p>
                  <CodeBlock
                    id="stability-network"
                    title="network-health-config.ts"
                    lang="ts"
                    code={stabilityNetworkSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">3. Core Web Vitals、软路由耗时与用户挫败联动</span>
                  <span className="g-badge g-badge-purple geist-mono">RUM + Frustration</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    <code className="geist-mono">v0.4.0</code> 默认启用 <code className="geist-mono">VitalsPlugin</code>（采集{' '}
                    <code className="geist-mono">LCP / INP / CLS / FCP / TTFB</code>、LoAF 主线程长任务与 SPA/Wujie 软路由切换耗时）及{' '}
                    <code className="geist-mono">FrustrationPlugin</code>（检测连点挫败{' '}
                    <code className="geist-mono">$rage_click</code> 与无响应点击 <code className="geist-mono">$dead_click</code>），并与{' '}
                    <code className="geist-mono">on_error</code> 回溯录屏联动。
                  </p>
                  <CodeBlock
                    id="stability-vitals-frustration"
                    title="vitals-and-frustration.tsx"
                    lang="tsx"
                    code={stabilityVitalsFrustrationSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">4. 项目级稳定性告警（飞书 / Webhook）与 AI Agent 排查</span>
                  <span className="g-badge g-badge-amber">
                    <BellRing size={11} /> 60s 后台自动巡检
                  </span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <div className="v-guide-subblock">
                    <div className="v-guide-subblock-title">A. 配置项目专属飞书 / Webhook 告警规则</div>
                    <p className="v-guide-text">
                      进入
                      {selectedProject ? (
                        <>
                          {' '}
                          <Link
                            to={buildProjectSettingsPath(selectedProject.id, 'alerts')}
                            className="v-inline-link"
                          >
                            项目设置 → 稳定性告警
                          </Link>{' '}
                        </>
                      ) : (
                        '「项目设置 → 稳定性告警」'
                      )}
                      可为当前项目配置 4 类阈值规则：<strong>新错误 Issue 出现</strong>（<code className="geist-mono">new_issue</code>）、
                      <strong>JS 错误突增</strong>（<code className="geist-mono">error_rate_spike</code>）、
                      <strong>API 错误率超标</strong>（<code className="geist-mono">api_error_rate</code>）与{' '}
                      <strong>LCP P75 劣化</strong>（<code className="geist-mono">lcp_p75</code>）。后台调度器默认每 60 秒自动巡检并带冷却防抖，命中的告警将直接推送飞书卡片并附带控制台直达链接。
                    </p>
                    <div className="v-callout">
                      <span>
                        <strong>飞书群机器人提示：</strong>若群机器人开启了「自定义关键词」安全设置，请包含{' '}
                        <code className="geist-mono">ProofTrace</code>（卡片标题自动携带），保存后可点击「测试推送」即时验证连通性。
                      </span>
                    </div>
                  </div>

                  <div className="v-guide-subblock">
                    <div className="v-guide-subblock-title">B. 使用稳定性 MCP 工具联动 Cursor / Agent Workbench 排障</div>
                    <p className="v-guide-text">
                      除了在控制台
                      {selectedProject ? (
                        <>
                          {' '}
                          <Link
                            to={buildProjectStabilityVitalsPath(selectedProject.id)}
                            className="v-inline-link"
                          >
                            稳定性与性能面板
                          </Link>{' '}
                        </>
                      ) : (
                        '「稳定性与性能面板」'
                      )}
                      人工排查，ProofTrace MCP Server 还内置了 3 个稳定性诊断工具，方便研发直接在 IDE 中结合源码定位问题：
                    </p>
                    <CodeBlock
                      id="stability-mcp"
                      title="mcp-stability-tools.sh"
                      lang="bash"
                      code={stabilityMcpSnippet}
                      copiedId={copiedId}
                      onCopy={copyText}
                    />
                  </div>
                </div>
              </section>
            </>
          )}

          {/* ==================== 5.5 Cybersecurity Telemetry & Risk Control ==================== */}
          {activeSection === 'security' && (
            <>
              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">1. 前端安全采集（SecurityPlugin）与取证回放联动</span>
                  <span className="g-badge g-badge-green geist-mono">v0.5.0 内置</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    升级至 <code className="geist-mono">@prooftrace/sdk-web@0.5.0+</code>（或{' '}
                    <code className="geist-mono">sdk-react</code> / <code className="geist-mono">sdk-nextjs</code>）后，
                    <code className="geist-mono">SecurityPlugin</code> 默认开箱运行：自动采集 CSP 违规、DOM 脚本/表单劫持、SRI 失败、钓鱼域名/点击劫持及敏感页外联/复制突增（绝不读取剪贴板明文）。
                    未配置白名单时仅以低危基线发现上报，建议上线后在
                    {selectedProject ? (
                      <>
                        {' '}
                        <Link
                          to={buildProjectSecurityPosturePath(selectedProject.id)}
                          className="v-inline-link"
                        >
                          安全风控 → 安全态势
                        </Link>{' '}
                      </>
                    ) : (
                      '「安全风控 → 安全态势」'
                    )}
                    点击「一键导入当前域名基线」收口白名单，SDK 会通过 <code className="geist-mono">/v1/config</code> 自动热更新。
                  </p>
                  <CodeBlock
                    id="security-client"
                    title="security-telemetry.ts"
                    lang="ts"
                    code={securityClientSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">2. 服务端强可信打点（sk_*）与实时风控决策</span>
                  <span className="g-badge g-badge-blue geist-mono">POST /v1/risk/evaluate</span>
                </div>
                <div className="v-card-body v-guide-stack">
                  <p className="v-guide-text">
                    前端信号统一标记为 <code className="geist-mono">client_advisory</code>（可信上限为挑战/观察，绝不会因单条伪造浏览器事件自动封禁）。
                    若需对登录、MFA、密码重置、支付、批量导出或权限变更启用<strong>强可信实时拦截</strong>，请前往
                    {selectedProject ? (
                      <>
                        {' '}
                        <Link
                          to={buildProjectSecurityPoliciesPath(selectedProject.id)}
                          className="v-inline-link"
                        >
                          安全风控 → 策略与名单
                        </Link>{' '}
                      </>
                    ) : (
                      '「安全风控 → 策略与名单」'
                    )}
                    签发项目专属 <code className="geist-mono">sk_*</code> 服务端密钥，并先用 <code className="geist-mono">dry_run</code> 模式灰度观察再切换 <code className="geist-mono">enforce</code>。
                  </p>
                  <CodeBlock
                    id="security-server"
                    title="server-risk-control.ts"
                    lang="ts"
                    code={securityServerSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <CodeBlock
                    id="security-http-eval"
                    title="risk-evaluate-curl.sh"
                    lang="bash"
                    code={securityHttpEvaluateSnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                  <div className="v-callout">
                    <span>
                      <strong>三层可信与 AI 排查：</strong>在控制台「安全风控」可直接跳转异常发生前 2 秒的{' '}
                      <code className="geist-mono">rrweb</code> 录屏取证；同时 MCP 新增{' '}
                      <code className="geist-mono">get_security_posture_report</code>、
                      <code className="geist-mono">triage_security_incidents</code>、
                      <code className="geist-mono">get_actor_risk_profile</code> 三个安全排查工具（所有非可信遥测文本均经提示注入隔离）。
                    </span>
                  </div>
                </div>
              </section>
            </>
          )}

          {/* ==================== 6. Privacy & Verification ==================== */}
          {activeSection === 'verify' && (
            <>
              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">隐私脱敏与安全控制</span>
                  <span className="g-badge g-badge-green">默认保护输入</span>
                </div>
                <div className="v-guide-table-wrap">
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>配置项 / CSS 类名</th>
                        <th>默认行为</th>
                        <th>作用说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>replay.maskAllInputs</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>true</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>默认对所有输入框（密码、手机号、卡号等）打码为星号；也可通过 <code className="geist-mono">maskInputOptions</code> / <code className="geist-mono">maskInputFn</code> 按控件类型细分。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>.rr-block / blockSelector</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>blockClass</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>整个 DOM 区块在录像中以占位色块替代，不采集其内部任何内容（推荐用于 Web 终端、密钥卡片、用户私有图片）。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>.rr-mask / maskTextSelector</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>maskTextClass</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>保留元素布局，将其中的敏感文本替换为掩码；可配合 <code className="geist-mono">maskTextFn</code> 做自定义正则脱敏。切勿设为 <code className="geist-mono">*</code>，以免遮挡公开文案、导航和按钮文字。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>.rr-ignore / ignoreSelector</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>ignoreClass</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>忽略指定表单控件的输入变更事件（常用于调试浮窗或敏感输入）。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>[data-pt-no-frustration]</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>ignoreSelector</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>豁免高频连点控件（如步进器 +/-、画布）的 <code className="geist-mono">$rage_click / $dead_click</code> 挫败检测，避免误触发回溯录屏。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12 }}>allowed_origins</td>
                        <td className="geist-mono" style={{ fontSize: 12 }}>项目级配置</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>生产环境建议填写精确来源（如 <code className="geist-mono">https://app.example.com</code>）或泛域名（<code className="geist-mono">*.example.com</code>），同时用于防止 Key 盗刷与<strong>放行会话回放中的受信任静态 CSS</strong>。</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div className="v-card-body v-guide-stack" style={{ borderTop: '1px solid var(--ds-gray-alpha-200)' }}>
                  <p className="v-guide-text">
                    <strong>官网 / 混合站点分层脱敏模板：</strong>保留公开文案、导航、按钮文字与公开图片，仅对用户信息、密钥、输入框与终端区域严格脱敏：
                  </p>
                  <CodeBlock
                    id="verify-layered-privacy"
                    title="layered-privacy-replay.tsx"
                    lang="tsx"
                    code={layeredPrivacySnippet}
                    copiedId={copiedId}
                    onCopy={copyText}
                  />
                </div>
              </section>

              <section className="g-card">
                <div className="v-card-head">
                  <span className="v-card-title">上线前 6 步联调验收清单</span>
                </div>
                <div className="v-card-body">
                  <ol className="v-guide-checklist">
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>核对网关响应 202：</strong>打开浏览器 DevTools → Network，触发页面访问与点击，确认{' '}
                        <code className="geist-mono">POST /v1/e</code> 返回 <code className="geist-mono">202 Accepted</code>。
                      </div>
                    </li>
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>即时冲刷验证队列：</strong>联调时可临时设置 <code className="geist-mono">debug: true</code>，或在控制台执行{' '}
                        <code className="geist-mono">await window.prooftrace?.flush()</code> 立即上报队列数据。
                      </div>
                    </li>
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>核对总览与自定义事件：</strong>进入项目「总览」确认 <code className="geist-mono">$pageview</code> 与自定义事件排行出现刚才上报的名称。
                      </div>
                    </li>
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>抽检会话回放与脱敏：</strong>在「会话回放」打开对应会话，确认时间轴可联动跳转，且敏感输入框与{' '}
                        <code className="geist-mono">.rr-block</code> 区域已正确遮挡。
                      </div>
                    </li>
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>验证身份归并：</strong>先匿名操作几步再登录调用 <code className="geist-mono">identify(userId)</code>，在「会话回放」或「AI 分析 → 开发者工具 → 行为叙事」搜索该账号，确认登录前后轨迹已合并。
                      </div>
                    </li>
                    <li>
                      <CheckCircle2 size={15} className="v-guide-check-icon" />
                      <div>
                        <strong>核对 SourceMap 还原与性能面板：</strong>确认 CI 上传的 SourceMap 版本与前端 <code className="geist-mono">release</code> 一致，在「稳定性与性能」核对错误源码行号、API 健康度 P95 与 Web Vitals P75 指标，并在「项目设置 → 稳定性告警」完成测试推送。
                      </div>
                    </li>
                  </ol>
                </div>
              </section>

              <section className="g-card" style={{ overflow: 'hidden' }}>
                <div className="v-card-head">
                  <span className="v-card-title">常见问题速查</span>
                </div>
                <div className="v-guide-table-wrap">
                  <table className="v-table">
                    <thead>
                      <tr>
                        <th>现象</th>
                        <th>原因与处理方式</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>POST /v1/e 返回 401</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>API Key 拼写错误或已在项目设置中轮换，请核对并更新为最新 Key。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>POST /v1/e 返回 403</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>当前页面 <code className="geist-mono">Origin</code> 未包含在项目的 <code className="geist-mono">allowed_origins</code> 白名单中，前往项目设置补充后保存即可。</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>开发模式双倍 $pageview</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>React 18/19 <code className="geist-mono">StrictMode</code> 会双次执行 <code className="geist-mono">useEffect</code>；推荐使用 <code className="geist-mono">@prooftrace/sdk-react</code> / <code className="geist-mono">@prooftrace/sdk-nextjs</code> 的 Provider（内置单例防重），直接使用 core SDK 时请以模块单例初始化。</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>会话有事件但无回放画面</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>检查 <code className="geist-mono">replay.mode</code>：处于 <code className="geist-mono">on_error</code> 时仅报错或命中 <code className="geist-mono">triggerEvents</code> 才上传录像；测试环境建议设为 <code className="geist-mono">always</code>。</td>
                      </tr>
                      <tr>
                        <td className="geist-mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>出现 $overflow_event</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>单项目自定义事件名达到 2,000 上限，请排查是否将动态 ID 拼入了事件名，应改为固定名称 + <code className="geist-mono">props</code>。</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>错误堆栈未还原为源码</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>检查前端初始化的 <code className="geist-mono">release</code> 是否与 <code className="geist-mono">@prooftrace/cli</code> 上传参数完全一致，并在「项目设置 → SourceMap 制品」确认对应版本的 <code className="geist-mono">.map</code> 已成功上传。</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>Web Vitals 缺少 LCP / FCP</td>
                        <td style={{ color: 'var(--ds-gray-900)' }}>在后台标签页打开或首屏渲染前被切走的页面会按标准主动跳过 LCP/FCP 以防 P75 失真；请确认 <code className="geist-mono">vitals.enabled !== false</code> 并在前台标签页刷新验证。</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* Section Footer Pager */}
          <div className="v-guide-pager">
            {prevNav ? (
              <button
                type="button"
                className="g-btn"
                onClick={() => setSection(prevNav.key)}
              >
                ← 上一节：{prevNav.label}
              </button>
            ) : (
              <span />
            )}
            {nextNav ? (
              <button
                type="button"
                className="g-btn g-btn-primary"
                onClick={() => setSection(nextNav.key)}
              >
                下一节：{nextNav.label} <ArrowRight size={13} />
              </button>
            ) : (
              <Link to={ROUTES.projects} className="g-btn g-btn-primary">
                <BookOpen size={13} /> 返回全部项目
              </Link>
            )}
          </div>
        </div>
      </div>
    </>
  );
};

export default IntegrationGuideView;

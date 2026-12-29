import crypto from 'node:crypto';
import type {
  AgentMessageBlock,
  AgentThreadRecord,
  ProjectConfig,
  SavedAnalysisInput,
  SecurityAgentToolTraceStep,
} from '@prooftrace/protocol';
import type { StorageRuntime } from '@prooftrace/storage';
import type { AuthPrincipal, AuthService } from './auth.js';
import {
  buildOpsSuggestionsForProject,
  type OpsAnalystAgent,
  type OpsAgentSendResult,
} from './ops-agent.js';

const FEISHU_TENANT_TOKEN_URL =
  'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';
const FEISHU_SEND_MSG_URL = 'https://open.feishu.cn/open-apis/im/v1/messages';
const FEISHU_USER_INFO_URL = 'https://open.feishu.cn/open-apis/contact/v3/users';

export interface FeishuBotConfig {
  enabled: boolean;
  appId: string;
  appSecret: string;
  tenantKey: string;
  adminOpenIds: string[];
  defaultUserRole: 'viewer' | 'member';
  encryptKey: string;
  verificationToken: string;
  publicUrl: string;
  maxMessagesPerMinute: number;
  allowInsecureUnsigned: boolean;
}

export function resolveFeishuBotConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): FeishuBotConfig {
  const appId = (env.PROOFTRACE_FEISHU_APP_ID || '').trim();
  const appSecret = (env.PROOFTRACE_FEISHU_APP_SECRET || '').trim();
  const tenantKey = (env.PROOFTRACE_FEISHU_TENANT_KEY || '').trim();
  const adminOpenIds = (env.PROOFTRACE_ADMIN_OPEN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawDefaultRole = (env.PROOFTRACE_DEFAULT_USER_ROLE || '').trim().toLowerCase();
  const defaultUserRole: 'viewer' | 'member' = rawDefaultRole === 'member' ? 'member' : 'viewer';
  const encryptKey = (env.PROOFTRACE_FEISHU_ENCRYPT_KEY || '').trim();
  const verificationToken = (env.PROOFTRACE_FEISHU_VERIFICATION_TOKEN || '').trim();
  const publicUrl = (env.PROOFTRACE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const maxPerMinRaw = Number(env.PROOFTRACE_FEISHU_BOT_MAX_PER_MIN ?? 6);
  const explicitlyDisabled = env.PROOFTRACE_FEISHU_BOT_ENABLED === '0';
  const hasCoreCredentials = Boolean(appId && appSecret && tenantKey);
  const enabled = !explicitlyDisabled && hasCoreCredentials;

  return {
    enabled,
    appId,
    appSecret,
    tenantKey,
    adminOpenIds,
    defaultUserRole,
    encryptKey,
    verificationToken,
    publicUrl,
    maxMessagesPerMinute: Number.isFinite(maxPerMinRaw)
      ? Math.max(1, Math.min(60, Math.trunc(maxPerMinRaw)))
      : 6,
    allowInsecureUnsigned: env.ALLOW_INSECURE_FEISHU_WEBHOOK === '1',
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Decrypts Feishu AES-256-CBC `encrypt` payload using SHA256(encryptKey).
 */
export function decryptFeishuPayload(encryptKey: string, encryptedBase64: string): string {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (raw.length <= 16) {
    throw new Error('Invalid Feishu encrypted payload length');
  }
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Encrypts a JSON string in Feishu's AES-256-CBC format (useful for tests).
 */
export function encryptFeishuPayloadForTest(encryptKey: string, plaintext: string): string {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

/**
 * Verifies Feishu `X-Lark-Signature` = sha256(timestamp + nonce + encryptKey + rawBody).
 */
export function verifyFeishuSignature(params: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: string;
  signature: string;
}): boolean {
  if (!params.timestamp || !params.nonce || !params.signature || !params.encryptKey) {
    return false;
  }
  const expected = crypto
    .createHash('sha256')
    .update(params.timestamp + params.nonce + params.encryptKey + params.rawBody, 'utf8')
    .digest('hex');
  return timingSafeEqualStr(expected, params.signature.trim().toLowerCase());
}

export type ScheduleBackgroundTask = (promise: Promise<unknown>) => void;

export interface FeishuWebhookHttpResponse {
  status: number;
  body: Record<string, unknown>;
}

function buildConsoleThreadUrl(publicUrl: string, projectId: string, threadId: string): string {
  if (!publicUrl) return '';
  return `${publicUrl}/projects/${encodeURIComponent(projectId)}/agent?thread=${encodeURIComponent(threadId)}`;
}

function buildConsoleSessionUrl(publicUrl: string, projectId: string, sessionId: string): string {
  if (!publicUrl) return '';
  return `${publicUrl}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

function blockToSavableSpec(
  b: AgentMessageBlock,
  blockIndex: number
): { blockIndex: number; kind: SavedAnalysisInput['kind']; name: string; spec: Record<string, unknown> } | null {
  if (b.type === 'funnel') {
    return {
      blockIndex,
      kind: 'funnel',
      name: b.title.slice(0, 80),
      spec: {
        days: Math.max(
          1,
          Math.round((b.request.to_ts_ms - b.request.from_ts_ms) / 86_400_000) || 7
        ),
        seconds: String(b.request.window_seconds),
        steps: b.request.steps,
        brand: b.request.brand || '',
        runtime_mode: b.request.runtime_mode || '',
      },
    };
  }
  if (b.type === 'table' && b.sql) {
    return {
      blockIndex,
      kind: 'sql',
      name: b.title.slice(0, 80),
      spec: { sql: b.sql, limit: 100 },
    };
  }
  if (b.type === 'module_usage') {
    return {
      blockIndex,
      kind: 'module_usage',
      name: b.title.slice(0, 80),
      spec: b.request
        ? { ...b.request }
        : { group_by: b.report.group_by, hours: 168 },
    };
  }
  if (b.type === 'cohort') {
    return {
      blockIndex,
      kind: 'cohort',
      name: b.title.slice(0, 80),
      spec: b.request
        ? { ...b.request }
        : {
            dimension: b.result.dimension,
            left: { label: b.result.left.label, value: b.result.left.label },
            right: { label: b.result.right.label, value: b.result.right.label },
          },
    };
  }
  return null;
}

function extractSavableBlockSpec(
  blocks: AgentMessageBlock[],
  preferredIndex?: number
): { blockIndex: number; kind: SavedAnalysisInput['kind']; name: string; spec: Record<string, unknown> } | null {
  if (preferredIndex !== undefined) {
    if (!Number.isInteger(preferredIndex) || preferredIndex < 0 || preferredIndex >= blocks.length) {
      return null;
    }
    return blockToSavableSpec(blocks[preferredIndex], preferredIndex);
  }
  for (let i = 0; i < blocks.length; i++) {
    const candidate = blockToSavableSpec(blocks[i], i);
    if (candidate) return candidate;
  }
  return null;
}

function renderBlocksSummaryForFeishu(
  blocks: AgentMessageBlock[],
  projectId: string,
  publicUrl: string
): string {
  const sections: string[] = [];

  for (const block of blocks.slice(0, 3)) {
    if (block.type === 'funnel' && block.result.steps.length > 0) {
      const lines = block.result.steps.map((s) => {
        const errHint =
          s.dropoff_errors.length > 0
            ? ` ⚠️ 关联异常：\`${s.dropoff_errors[0].message.slice(0, 40)}\` (${s.dropoff_errors[0].affected_actors}人)`
            : '';
        return `${s.step}. **${s.label}**：${s.actors_reached} 人（累计 ${s.conversion_from_start_pct}%${s.step > 1 ? ` · 较上步 ${s.conversion_from_prev_pct}%` : ''}）${errHint}`;
      });
      sections.push(`**📊 ${block.title}**\n${lines.join('\n')}`);
    } else if (block.type === 'sessions' && block.sessions.length > 0) {
      const lines = block.sessions.slice(0, 5).map((s) => {
        const actor = s.resolved_actor_id || s.anonymous_id;
        const errTag =
          s.js_error_count + s.api_error_count > 0
            ? ` · ${s.js_error_count + s.api_error_count}异常`
            : '';
        const sessionUrl = buildConsoleSessionUrl(publicUrl, projectId, s.session_id);
        const linkPart = sessionUrl
          ? `[${s.has_replay ? '查看录屏' : '查看会话'}](${sessionUrl})`
          : `\`${s.session_id}\``;
        return `- \`${actor}\` (${s.entry_path} → ${s.exit_path}${errTag}) · ${linkPart}`;
      });
      sections.push(`**🎬 ${block.title}**\n${lines.join('\n')}`);
    } else if (block.type === 'metrics' && block.items.length > 0) {
      const summary = block.items.map((it) => `**${it.label}**：${it.value}`).join(' ｜ ');
      sections.push(`**📈 ${block.title}**\n${summary}`);
    } else if (block.type === 'module_usage' && block.report.rows.length > 0) {
      const lines = block.report.rows.slice(0, 5).map((r) => {
        const mins = (r.total_active_ms / 60_000).toFixed(1);
        return `- **${r.module_label || r.module_key}**：活跃 ${mins}m · ${r.visit_count}次/${r.unique_actors}人 · 写操作 ${r.write_action_count}${r.write_error_count > 0 ? `(${r.write_error_count}败)` : ''}`;
      });
      sections.push(`**⏱️ ${block.title}**\n${lines.join('\n')}`);
    }
  }

  return sections.join('\n\n');
}

function buildInfoCard(title: string, markdown: string, template: 'blue' | 'orange' | 'red' | 'green' = 'blue') {
  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: title.slice(0, 80) },
    },
    elements: [
      {
        tag: 'markdown',
        content: markdown.slice(0, 8000),
      },
    ],
  };
}

function buildProjectPickerCard(projects: ProjectConfig[], pendingQuestion: string) {
  const buttons = projects.slice(0, 10).map((p) => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: `${p.name} (${p.environment})`.slice(0, 36),
    },
    type: 'default',
    value: {
      action: 'select_project',
      project_id: p.id,
    },
  }));

  const hint = pendingQuestion
    ? `检测到你有多个可访问项目，请选择要分析的目标项目（选定后将自动继续分析你的问题：「${pendingQuestion.slice(0, 60)}${pendingQuestion.length > 60 ? '…' : ''}」）：`
    : '请选择你希望分析的目标项目（后续私聊默认使用该项目，随时可发 `/switch` 切换）：';

  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: 'ProofTrace · 选择分析项目' },
    },
    elements: [
      { tag: 'markdown', content: hint },
      { tag: 'action', actions: buttons },
    ],
  };
}

function buildFinalResultCard(params: {
  project: ProjectConfig;
  thread: AgentThreadRecord;
  result: OpsAgentSendResult;
  publicUrl: string;
  multiProject: boolean;
}) {
  const { project, thread, result, publicUrl, multiProject } = params;
  const msg = result.assistant_message;
  const blocksMd = renderBlocksSummaryForFeishu(msg.blocks, project.id, publicUrl);
  const fullMarkdown = [msg.content.trim(), blocksMd].filter(Boolean).join('\n\n---\n\n');

  const toolNames = Array.from(new Set(msg.tool_trace.map((t) => t.tool)));
  const noteText =
    msg.tool_trace.length > 0
      ? `模型：${msg.model_name || 'Ops Agent'} · 已调用 ${msg.tool_trace.length} 次工具（${toolNames.join(', ')}）`
      : `模型：${msg.model_name || 'Ops Agent'}`;

  const actions: Array<Record<string, unknown>> = [];
  const webUrl = buildConsoleThreadUrl(publicUrl, project.id, thread.id);
  if (webUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '在 Web 查看图表与回放' },
      type: 'primary',
      url: webUrl,
    });
  }

  const savable = extractSavableBlockSpec(msg.blocks);
  if (savable) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '保存到项目分析' },
      type: 'default',
      value: {
        action: 'save_analysis',
        project_id: project.id,
        thread_id: thread.id,
        message_id: msg.id,
        block_index: savable.blockIndex,
      },
    });
  }

  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '开启新对话' },
    type: 'default',
    value: {
      action: 'new_thread',
      project_id: project.id,
    },
  });

  if (multiProject) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '切换项目' },
      type: 'default',
      value: {
        action: 'open_project_picker',
      },
    });
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'turquoise',
      title: {
        tag: 'plain_text',
        content: `ProofTrace · ${project.name} (${project.environment})`.slice(0, 80),
      },
    },
    elements: [
      { tag: 'markdown', content: fullMarkdown.slice(0, 9500) },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: noteText.slice(0, 240) }],
      },
      { tag: 'action', actions },
    ],
  };
}

/**
 * Handles Feishu enterprise self-built app private chat (p2p DM) analytics events and interactive
 * card callbacks. Reuses ProofTrace Feishu SSO identity & project RBAC with zero external SDKs.
 */
export class FeishuDmBotService {
  private tenantTokenCache: { token: string; expiresAtMs: number } | null = null;
  private tenantTokenInFlight: Promise<string> | null = null;
  private readonly rateLimitWindows = new Map<string, number[]>();
  private readonly activeUserRuns = new Set<string>();

  constructor(
    private readonly storage: StorageRuntime,
    private readonly auth: AuthService,
    private readonly opsAgent: OpsAnalystAgent,
    private readonly config: FeishuBotConfig,
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  isConfigured(): boolean {
    return this.config.enabled;
  }

  getConfig(): FeishuBotConfig {
    return this.config;
  }

  private checkRateLimit(openId: string): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    const prev = (this.rateLimitWindows.get(openId) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.config.maxMessagesPerMinute) {
      this.rateLimitWindows.set(openId, prev);
      return false;
    }
    prev.push(now);
    if (this.rateLimitWindows.size > 5_000) this.rateLimitWindows.clear();
    this.rateLimitWindows.set(openId, prev);
    return true;
  }

  private parseAndVerifyIncomingBody(
    rawBody: string,
    headers: { timestamp?: string; nonce?: string; signature?: string }
  ): { ok: true; payload: Record<string, unknown> } | { ok: false; status: number; error: string } {
    if (!this.config.enabled) {
      return { ok: false, status: 503, error: 'Feishu DM Bot is not configured' };
    }
    const hasAuthSecret = Boolean(this.config.encryptKey || this.config.verificationToken);
    if (!hasAuthSecret && !this.config.allowInsecureUnsigned) {
      return {
        ok: false,
        status: 503,
        error:
          'Feishu webhook requires PROOFTRACE_FEISHU_ENCRYPT_KEY or PROOFTRACE_FEISHU_VERIFICATION_TOKEN',
      };
    }

    let outer: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== 'object') {
        return { ok: false, status: 400, error: 'Invalid JSON body' };
      }
      outer = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON body' };
    }

    let payload = outer;
    if (this.config.encryptKey) {
      if (typeof outer.encrypt !== 'string' || !outer.encrypt.trim()) {
        return {
          ok: false,
          status: 401,
          error: 'Encrypted Feishu payload required when PROOFTRACE_FEISHU_ENCRYPT_KEY is configured',
        };
      }
      if (headers.signature) {
        const sigOk = verifyFeishuSignature({
          timestamp: headers.timestamp || '',
          nonce: headers.nonce || '',
          encryptKey: this.config.encryptKey,
          rawBody,
          signature: headers.signature,
        });
        if (!sigOk) {
          return { ok: false, status: 401, error: 'Invalid Feishu signature' };
        }
      }
      try {
        const decryptedText = decryptFeishuPayload(this.config.encryptKey, outer.encrypt);
        const parsedInner = JSON.parse(decryptedText);
        if (!parsedInner || typeof parsedInner !== 'object') {
          return { ok: false, status: 400, error: 'Invalid decrypted Feishu payload' };
        }
        payload = parsedInner as Record<string, unknown>;
      } catch {
        return { ok: false, status: 400, error: 'Failed to decrypt Feishu payload' };
      }
      if (
        !headers.signature &&
        !this.config.verificationToken &&
        payload.type !== 'url_verification'
      ) {
        return { ok: false, status: 401, error: 'Missing Feishu X-Lark-Signature header' };
      }
    } else if (typeof outer.encrypt === 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Received encrypted Feishu event without PROOFTRACE_FEISHU_ENCRYPT_KEY',
      };
    }

    if (this.config.verificationToken) {
      const headerObj =
        payload.header && typeof payload.header === 'object'
          ? (payload.header as Record<string, unknown>)
          : null;
      const incomingToken = String(headerObj?.token ?? payload.token ?? '').trim();
      if (!incomingToken || !timingSafeEqualStr(incomingToken, this.config.verificationToken)) {
        return { ok: false, status: 401, error: 'Invalid Feishu verification token' };
      }
    }

    return { ok: true, payload };
  }

  private async getTenantAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.tenantTokenCache && this.tenantTokenCache.expiresAtMs > now + 60_000) {
      return this.tenantTokenCache.token;
    }
    if (this.tenantTokenInFlight) {
      return this.tenantTokenInFlight;
    }
    const pending = (async () => {
      const res = await this.fetchFn(FEISHU_TENANT_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: this.config.appId,
          app_secret: this.config.appSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => null)) as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
        expire?: number;
      } | null;
      if (!res.ok || !json || json.code !== 0 || !json.tenant_access_token) {
        throw new Error(
          `Failed to fetch Feishu tenant_access_token: ${json?.msg || `HTTP ${res.status}`}`
        );
      }
      const expireSec = Math.max(300, Number(json.expire ?? 7200));
      this.tenantTokenCache = {
        token: json.tenant_access_token,
        expiresAtMs: Date.now() + Math.max(60, expireSec - 300) * 1000,
      };
      return json.tenant_access_token;
    })();
    this.tenantTokenInFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.tenantTokenInFlight === pending) {
        this.tenantTokenInFlight = null;
      }
    }
  }

  private async fetchFeishuDisplayName(openId: string): Promise<string> {
    try {
      const token = await this.getTenantAccessToken();
      const res = await this.fetchFn(
        `${FEISHU_USER_INFO_URL}/${encodeURIComponent(openId)}?user_id_type=open_id`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3_000),
        }
      );
      if (!res.ok) return `feishu:${openId.slice(0, 10)}`;
      const json = (await res.json().catch(() => null)) as {
        code?: number;
        data?: { user?: { name?: string } };
      } | null;
      const name = json?.code === 0 ? json.data?.user?.name?.trim() : '';
      return name ? name.slice(0, 80) : `feishu:${openId.slice(0, 10)}`;
    } catch {
      return `feishu:${openId.slice(0, 10)}`;
    }
  }

  async sendCardMessage(chatId: string, card: Record<string, unknown>): Promise<string | null> {
    const token = await this.getTenantAccessToken();
    const res = await this.fetchFn(`${FEISHU_SEND_MSG_URL}?receive_id_type=chat_id`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as {
      code?: number;
      msg?: string;
      data?: { message_id?: string };
    } | null;
    if (!res.ok || !json || json.code !== 0) {
      throw new Error(`Feishu send message failed: ${json?.msg || `HTTP ${res.status}`}`);
    }
    return json.data?.message_id ?? null;
  }

  async patchCardMessage(messageId: string, card: Record<string, unknown>): Promise<void> {
    const token = await this.getTenantAccessToken();
    const res = await this.fetchFn(`${FEISHU_SEND_MSG_URL}/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        content: JSON.stringify(card),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
    if (!res.ok || (json && json.code !== 0)) {
      this.storage.logger.child('feishu-bot').warn('Failed to patch Feishu card message', {
        message_id: messageId,
        status: res.status,
        msg: json?.msg,
      });
    }
  }

  private async resolvePrincipalForFeishuUser(params: {
    openId: string;
    unionId?: string;
    tenantKey: string;
  }): Promise<{ ok: true; principal: AuthPrincipal; projects: ProjectConfig[] } | { ok: false; reason: string }> {
    const { openId, unionId, tenantKey } = params;
    if (tenantKey !== this.config.tenantKey) {
      return { ok: false, reason: '非授权企业租户，拒绝访问。' };
    }

    const provider = `feishu:${this.config.appId}`;
    let user = await this.storage.controlPlane.getUserByProviderSubject(provider, openId, tenantKey);

    if (!user) {
      const isAdmin =
        this.config.adminOpenIds.includes(openId) ||
        Boolean(unionId && this.config.adminOpenIds.includes(unionId));
      const defaultRole =
        this.auth.getFeishuSsoConfig()?.defaultUserRole ?? this.config.defaultUserRole ?? 'viewer';
      const displayName = await this.fetchFeishuDisplayName(openId);
      user = await this.storage.controlPlane.upsertUser({
        provider,
        subject: openId,
        tenant_key: tenantKey,
        name: displayName,
        initial_role: isAdmin ? 'admin' : defaultRole,
        promote_to_admin: isAdmin,
      });
    }

    if (!user.enabled) {
      return { ok: false, reason: '你的 ProofTrace 账号已被管理员禁用，请联系管理员处理。' };
    }

    const principal = this.auth.createPrincipalForUser(user);
    const projects = await this.auth.listAccessibleProjects(principal);
    return { ok: true, principal, projects };
  }

  private async runQuestionForUser(params: {
    openId: string;
    tenantKey: string;
    chatId: string;
    principal: AuthPrincipal;
    project: ProjectConfig;
    accessibleProjects: ProjectConfig[];
    question: string;
    forceNewThread?: boolean;
  }): Promise<void> {
    const { openId, tenantKey, chatId, principal, project, accessibleProjects, question, forceNewThread } =
      params;
    const logger = this.storage.logger.child('feishu-bot');

    if (this.activeUserRuns.has(openId)) {
      await this.sendCardMessage(
        chatId,
        buildInfoCard(
          'ProofTrace · 请稍候',
          '你的上一个数据分析请求仍在执行中，完成后请再发送新问题。',
          'orange'
        )
      ).catch(() => {});
      return;
    }

    if (!this.opsAgent.isConfigured()) {
      await this.sendCardMessage(
        chatId,
        buildInfoCard(
          'ProofTrace · 未配置分析模型',
          '服务端尚未配置运营分析 Agent 模型（`OPS_AGENT_LLM_*` 或 `GEMINI_API_KEY`），请联系管理员配置后再试。',
          'orange'
        )
      ).catch(() => {});
      return;
    }

    this.activeUserRuns.add(openId);
    let placeholderId: string | null = null;
    try {
      const userId = principal.userId;
      const userName = principal.kind === 'open_local' ? principal.name : principal.user.name;
      const ctx = await this.storage.controlPlane.getFeishuUserContext(openId, tenantKey);

      let thread: AgentThreadRecord | null = null;
      if (!forceNewThread && ctx?.active_thread_id && ctx.active_project_id === project.id) {
        const existing = await this.storage.controlPlane.getAgentThread(
          project.id,
          ctx.active_thread_id
        );
        if (existing && existing.user_id === userId) {
          thread = existing;
        }
      }
      if (!thread) {
        thread = await this.storage.controlPlane.createAgentThread({
          project_id: project.id,
          user_id: userId,
          user_name: userName,
          source: 'feishu_dm',
          feishu_chat_id: chatId,
          title: question.replace(/\s+/g, ' ').slice(0, 48) || '飞书私聊分析',
        });
      }

      await this.storage.controlPlane.upsertFeishuUserContext({
        open_id: openId,
        tenant_key: tenantKey,
        active_project_id: project.id,
        active_thread_id: thread.id,
        pending_question: '',
      });

      placeholderId = await this.sendCardMessage(
        chatId,
        buildInfoCard(
          `ProofTrace · ${project.name} (${project.environment})`,
          `🔍 **正在分析**：${question.slice(0, 120)}\n\n⏳ 正在规划数据查询…`,
          'blue'
        )
      );

      let lastPatchMs = Date.now();
      const progressLines: string[] = [];
      const result = await this.opsAgent.replyToThread({
        projectId: project.id,
        projectName: project.name,
        threadId: thread.id,
        userContent: question,
        channel: 'feishu_dm',
        callbacks: {
          onToolStart: async (_tool, label) => {
            progressLines.push(`- ${label}…`);
            const now = Date.now();
            if (placeholderId && now - lastPatchMs >= 1_200) {
              lastPatchMs = now;
              await this.patchCardMessage(
                placeholderId,
                buildInfoCard(
                  `ProofTrace · ${project.name} (${project.environment})`,
                  `🔍 **正在分析**：${question.slice(0, 120)}\n\n${progressLines.slice(-4).join('\n')}`,
                  'blue'
                )
              );
            }
          },
          onToolEnd: async (step: SecurityAgentToolTraceStep) => {
            if (progressLines.length > 0) {
              const idx = progressLines.length - 1;
              progressLines[idx] = `${step.ok ? '✅' : '⚠️'} ${progressLines[idx].replace(/^- /, '').replace(/…$/, '')} (${step.duration_ms}ms)`;
            }
          },
        },
      });

      const finalCard = buildFinalResultCard({
        project,
        thread: result.thread,
        result,
        publicUrl: this.config.publicUrl,
        multiProject: accessibleProjects.length > 1,
      });

      if (placeholderId) {
        await this.patchCardMessage(placeholderId, finalCard);
      } else {
        await this.sendCardMessage(chatId, finalCard);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('Feishu DM analysis execution failed', { open_id: openId, project_id: project.id, err: msg });
      const errCard = buildInfoCard(
        `ProofTrace · ${project.name} 分析失败`,
        `抱歉，执行分析时发生错误：\n\`${msg.slice(0, 260)}\`\n\n你可以稍后重试，或发 \`/new\` 开启新对话。`,
        'red'
      );
      if (placeholderId) {
        await this.patchCardMessage(placeholderId, errCard);
      } else {
        await this.sendCardMessage(chatId, errCard).catch(() => {});
      }
    } finally {
      this.activeUserRuns.delete(openId);
    }
  }

  private async processDmMessageAsync(params: {
    openId: string;
    unionId?: string;
    tenantKey: string;
    chatId: string;
    rawText: string;
  }): Promise<void> {
    const { openId, unionId, tenantKey, chatId } = params;
    const cleanedText = params.rawText.replace(/<at[^>]*>.*?<\/at>/gi, '').trim();
    if (!cleanedText) return;

    const resolved = await this.resolvePrincipalForFeishuUser({ openId, unionId, tenantKey });
    if (!resolved.ok) {
      await this.sendCardMessage(
        chatId,
        buildInfoCard('ProofTrace · 访问受限', resolved.reason, 'red')
      ).catch(() => {});
      return;
    }

    const { principal, projects } = resolved;
    if (projects.length === 0) {
      const loginHint = this.config.publicUrl
        ? `\n\n请先前往 [ProofTrace 控制台](${this.config.publicUrl}/projects) 创建项目，或联系项目负责人发送邀请链接加入项目。`
        : '\n\n请先在 ProofTrace 控制台创建项目，或联系项目负责人邀请你加入项目。';
      await this.sendCardMessage(
        chatId,
        buildInfoCard(
          'ProofTrace · 暂无可访问项目',
          `你当前没有任何可访问的 ProofTrace 项目。${loginHint}`,
          'orange'
        )
      ).catch(() => {});
      return;
    }

    const ctx = await this.storage.controlPlane.getFeishuUserContext(openId, tenantKey);
    const activeProject =
      projects.find((p) => p.id === ctx?.active_project_id) ??
      (projects.length === 1 ? projects[0] : null);

    const lower = cleanedText.toLowerCase();

    // Command: switch project
    if (lower === '/projects' || lower === '/switch' || cleanedText === '切换项目') {
      await this.sendCardMessage(chatId, buildProjectPickerCard(projects, '')).catch(() => {});
      return;
    }

    // Command: start a fresh conversation thread
    if (lower === '/new' || cleanedText === '新对话' || cleanedText === '开启新对话') {
      if (!activeProject) {
        await this.sendCardMessage(chatId, buildProjectPickerCard(projects, '')).catch(() => {});
        return;
      }
      await this.storage.controlPlane.upsertFeishuUserContext({
        open_id: openId,
        tenant_key: tenantKey,
        active_project_id: activeProject.id,
        active_thread_id: '',
        pending_question: '',
      });
      await this.sendCardMessage(
        chatId,
        buildInfoCard(
          `ProofTrace · ${activeProject.name}`,
          `已为你重置上下文并开启新对话，请直接发送你想分析的问题。`,
          'green'
        )
      ).catch(() => {});
      return;
    }

    // Command: help + dynamic project suggestions
    if (lower === '/help' || cleanedText === '帮助') {
      const targetProj = activeProject ?? projects[0];
      const suggestions = await buildOpsSuggestionsForProject(this.storage, targetProj.id).catch(
        () => []
      );
      const examples = suggestions.map((s) => `- ${s.prompt}`).join('\n');
      const md = [
        `当前项目：**${targetProj.name}** (\`${targetProj.id}\` · ${targetProj.environment})`,
        '',
        '**你可以这样直接向我提问：**',
        examples || '- 分析近 7 天核心转化漏斗与流失原因\n- 统计各页面模块活跃耗时排行',
        '',
        '**常用指令：** `/switch` 切换项目 · `/new` 开启新对话 · `/help` 查看帮助',
      ].join('\n');
      await this.sendCardMessage(chatId, buildInfoCard('ProofTrace 数据分析助手', md, 'blue')).catch(
        () => {}
      );
      return;
    }

    if (!this.checkRateLimit(openId)) {
      await this.sendCardMessage(
        chatId,
        buildInfoCard(
          'ProofTrace · 请求过于频繁',
          `为保障服务稳定，每分钟最多发起 ${this.config.maxMessagesPerMinute} 次分析提问，请稍后再试。`,
          'orange'
        )
      ).catch(() => {});
      return;
    }

    // Auto-match project name if user hasn't picked one yet
    let targetProject = activeProject;
    if (!targetProject) {
      const matched = projects.filter(
        (p) =>
          cleanedText.toLowerCase().includes(p.name.toLowerCase()) ||
          cleanedText.toLowerCase().includes(p.id.toLowerCase())
      );
      if (matched.length === 1) {
        targetProject = matched[0];
      }
    }

    if (!targetProject) {
      await this.storage.controlPlane.upsertFeishuUserContext({
        open_id: openId,
        tenant_key: tenantKey,
        pending_question: cleanedText,
      });
      await this.sendCardMessage(chatId, buildProjectPickerCard(projects, cleanedText)).catch(
        () => {}
      );
      return;
    }

    await this.runQuestionForUser({
      openId,
      tenantKey,
      chatId,
      principal,
      project: targetProject,
      accessibleProjects: projects,
      question: cleanedText,
    });
  }

  /**
   * Entry point for `POST /api/integrations/feishu/events` (Feishu Event Subscription v2).
   * Responds HTTP 200 immediately (< 3s Feishu SLA) and dispatches LLM analysis asynchronously.
   */
  async handleEventWebhook(params: {
    rawBody: string;
    headers: { timestamp?: string; nonce?: string; signature?: string };
    schedule: ScheduleBackgroundTask;
  }): Promise<FeishuWebhookHttpResponse> {
    const parsed = this.parseAndVerifyIncomingBody(params.rawBody, params.headers);
    if (!parsed.ok) {
      return { status: parsed.status, body: { error: parsed.error } };
    }
    const payload = parsed.payload;

    // URL verification handshake
    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { status: 200, body: { challenge: payload.challenge } };
    }

    const header = (payload.header as Record<string, unknown> | undefined) ?? {};
    const event = (payload.event as Record<string, unknown> | undefined) ?? {};
    const eventId = String(header.event_id || '').trim();
    const eventType = String(header.event_type || '').trim();
    const tenantKey = String(header.tenant_key || '').trim();

    if (!tenantKey || tenantKey !== this.config.tenantKey) {
      return { status: 403, body: { error: 'Tenant mismatch' } };
    }

    if (eventType !== 'im.message.receive_v1') {
      return { status: 200, body: { ok: true, ignored: eventType || 'unknown' } };
    }

    const message = (event.message as Record<string, unknown> | undefined) ?? {};
    const sender = (event.sender as Record<string, unknown> | undefined) ?? {};
    const senderId = (sender.sender_id as Record<string, unknown> | undefined) ?? {};
    const senderType = String(sender.sender_type || '');
    const chatType = String(message.chat_type || '');
    const chatId = String(message.chat_id || '').trim();
    const messageType = String(message.message_type || '');
    const openId = String(senderId.open_id || '').trim();
    const unionId = String(senderId.union_id || '').trim() || undefined;

    // Ignore bot's own messages & non-p2p group chats
    if (senderType === 'app' || chatType !== 'p2p' || !chatId || !openId) {
      return { status: 200, body: { ok: true, ignored: 'non_p2p_or_app' } };
    }

    // Multi-replica idempotent event deduplication
    if (eventId) {
      const claimed = await this.storage.controlPlane.claimFeishuEventId(eventId);
      if (!claimed) {
        return { status: 200, body: { ok: true, duplicate: true } };
      }
    }

    if (messageType !== 'text') {
      params.schedule(
        this.sendCardMessage(
          chatId,
          buildInfoCard(
            'ProofTrace · 暂仅支持文字提问',
            '当前私聊分析助手暂仅支持文本消息，请直接用文字描述你想分析的数据问题（发 `/help` 查看示例）。',
            'orange'
          )
        ).catch(() => {})
      );
      return { status: 200, body: { ok: true } };
    }

    let rawText = '';
    try {
      const contentObj = JSON.parse(String(message.content || '{}')) as { text?: string };
      rawText = String(contentObj.text || '').trim();
    } catch {
      rawText = '';
    }
    if (!rawText) {
      return { status: 200, body: { ok: true } };
    }

    params.schedule(
      this.processDmMessageAsync({
        openId,
        unionId,
        tenantKey,
        chatId,
        rawText,
      }).catch((err) => {
        this.storage.logger.child('feishu-bot').warn('Unhandled Feishu DM background error', { err });
      })
    );

    return { status: 200, body: { ok: true } };
  }

  /**
   * Entry point for `POST /api/integrations/feishu/card` (Interactive Card Action Callback v1 & v2).
   */
  async handleCardActionWebhook(params: {
    rawBody: string;
    headers: { timestamp?: string; nonce?: string; signature?: string };
    schedule: ScheduleBackgroundTask;
  }): Promise<FeishuWebhookHttpResponse> {
    const parsed = this.parseAndVerifyIncomingBody(params.rawBody, params.headers);
    if (!parsed.ok) {
      return { status: parsed.status, body: { error: parsed.error } };
    }
    const payload = parsed.payload;

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { status: 200, body: { challenge: payload.challenge } };
    }

    // Normalize Card Callback v2 (`schema: '2.0'`) and legacy v1 payloads
    const isV2 = payload.schema === '2.0';
    const header = (payload.header as Record<string, unknown> | undefined) ?? {};
    const event = (payload.event as Record<string, unknown> | undefined) ?? {};
    const operator = (event.operator as Record<string, unknown> | undefined) ?? {};
    const context = (event.context as Record<string, unknown> | undefined) ?? {};
    const actionObj = (
      (isV2 ? event.action : payload.action) as Record<string, unknown> | undefined
    ) ?? {};
    const value = (actionObj.value as Record<string, unknown> | undefined) ?? {};

    const openId = String(isV2 ? operator.open_id || '' : payload.open_id || '').trim();
    const unionId = String(isV2 ? operator.union_id || '' : '').trim() || undefined;
    const tenantKey = String(
      isV2 ? header.tenant_key || '' : payload.tenant_key || ''
    ).trim();
    const chatId = String(
      isV2 ? context.open_chat_id || '' : payload.open_chat_id || ''
    ).trim();
    const actionName = String(value.action || '').trim();

    if (!openId || !tenantKey) {
      return { status: 400, body: { error: 'Missing Feishu card operator context' } };
    }
    if (tenantKey !== this.config.tenantKey) {
      return { status: 403, body: { error: 'Tenant mismatch' } };
    }

    const resolved = await this.resolvePrincipalForFeishuUser({ openId, unionId, tenantKey });
    if (!resolved.ok) {
      return {
        status: 200,
        body: { toast: { type: 'error', content: resolved.reason } },
      };
    }

    const { principal, projects } = resolved;

    if (actionName === 'open_project_picker') {
      if (chatId) {
        params.schedule(
          this.sendCardMessage(chatId, buildProjectPickerCard(projects, '')).catch(() => {})
        );
      }
      return {
        status: 200,
        body: { toast: { type: 'info', content: '已发送项目切换卡片' } },
      };
    }

    if (actionName === 'select_project') {
      const targetProjectId = String(value.project_id || '').trim();
      const targetProject = projects.find((p) => p.id === targetProjectId);
      if (!targetProject) {
        return {
          status: 200,
          body: { toast: { type: 'error', content: '无权访问该项目或项目不存在' } },
        };
      }
      const prevCtx = await this.storage.controlPlane.getFeishuUserContext(openId, tenantKey);
      const pending = prevCtx?.pending_question?.trim() || '';
      await this.storage.controlPlane.upsertFeishuUserContext({
        open_id: openId,
        tenant_key: tenantKey,
        active_project_id: targetProject.id,
        active_thread_id: '',
        pending_question: '',
      });

      if (pending && chatId) {
        params.schedule(
          this.runQuestionForUser({
            openId,
            tenantKey,
            chatId,
            principal,
            project: targetProject,
            accessibleProjects: projects,
            question: pending,
            forceNewThread: true,
          }).catch(() => {})
        );
        return {
          status: 200,
          body: {
            toast: { type: 'success', content: `已切换至「${targetProject.name}」，正在分析原问题` },
            card: {
              type: 'raw',
              data: buildInfoCard(
                `已选择项目 · ${targetProject.name}`,
                `已绑定分析项目 **${targetProject.name}** (${targetProject.environment})，正在自动分析你刚才的问题…`,
                'green'
              ),
            },
          },
        };
      }

      return {
        status: 200,
        body: {
          toast: { type: 'success', content: `已切换至「${targetProject.name}」` },
          card: {
            type: 'raw',
            data: buildInfoCard(
              `已选择项目 · ${targetProject.name}`,
              `后续私聊将默认分析 **${targetProject.name}** (${targetProject.environment})，请直接发送你的问题。`,
              'green'
            ),
          },
        },
      };
    }

    if (actionName === 'new_thread') {
      const targetProjectId = String(value.project_id || '').trim();
      const allowedTarget = targetProjectId
        ? projects.find((p) => p.id === targetProjectId)
        : undefined;
      await this.storage.controlPlane.upsertFeishuUserContext({
        open_id: openId,
        tenant_key: tenantKey,
        ...(allowedTarget ? { active_project_id: allowedTarget.id } : {}),
        active_thread_id: '',
        pending_question: '',
      });
      return {
        status: 200,
        body: { toast: { type: 'success', content: '已开启新对话，可直接发送新问题' } },
      };
    }

    if (actionName === 'save_analysis') {
      const projectId = String(value.project_id || '').trim();
      const threadId = String(value.thread_id || '').trim();
      const messageId = String(value.message_id || '').trim();
      const rawBlockIndex = value.block_index;
      const preferredBlockIndex =
        rawBlockIndex !== undefined && rawBlockIndex !== null && rawBlockIndex !== ''
          ? Number(rawBlockIndex)
          : undefined;
      const targetProject = projects.find((p) => p.id === projectId);
      if (!targetProject || !threadId || !messageId) {
        return {
          status: 200,
          body: { toast: { type: 'error', content: '无法定位要保存的分析结果' } },
        };
      }
      const thread = await this.storage.controlPlane.getAgentThread(projectId, threadId);
      const isAdmin =
        principal.kind === 'open_local' || principal.user.role === 'admin';
      if (!thread || (!isAdmin && thread.user_id !== principal.userId)) {
        return {
          status: 200,
          body: { toast: { type: 'error', content: '无权保存该对话的分析结果' } },
        };
      }
      const messages = await this.storage.controlPlane.listAgentMessages(threadId, 100);
      const targetMsg = messages.find((m) => m.id === messageId && m.project_id === projectId);
      const savable = targetMsg
        ? extractSavableBlockSpec(targetMsg.blocks, preferredBlockIndex)
        : null;
      if (!savable) {
        return {
          status: 200,
          body: { toast: { type: 'warning', content: '该消息不包含可保存的图表/查询配置' } },
        };
      }
      const userName = principal.kind === 'open_local' ? principal.name : principal.user.name;
      await this.storage.controlPlane.createSavedAnalysis(
        projectId,
        {
          name: savable.name,
          description: `由 ${userName} 从飞书私聊保存`,
          kind: savable.kind,
          spec: savable.spec,
          source_thread_id: threadId,
          pinned: false,
        },
        { userId: principal.userId, userName }
      );
      return {
        status: 200,
        body: { toast: { type: 'success', content: `已保存到「${targetProject.name}」的已存分析` } },
      };
    }

    return { status: 200, body: { ok: true } };
  }
}

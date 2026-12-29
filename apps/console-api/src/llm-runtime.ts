import {
  sanitizeUntrustedTelemetryText,
  type SecurityAgentToolTraceStep,
} from '@prooftrace/protocol';

export type LlmProvider = 'gemini' | 'openai_compatible' | 'none';

export interface LlmEndpointConfig {
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  maxToolRounds: number;
  requestTimeoutMs: number;
  totalTimeoutMs: number;
  temperature: number;
  maxOutputTokens: number;
}

export interface AgentToolJsonSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  enum?: string[];
  properties?: Record<string, AgentToolJsonSchema>;
  required?: string[];
  items?: AgentToolJsonSchema;
}

export interface AgentToolSpec {
  name: string;
  description: string;
  parameters: AgentToolJsonSchema & { type: 'object' };
}

export interface LlmConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmLoopCallbacks {
  onRoundStart?: (round: number) => void | Promise<void>;
  onToolStart?: (tool: string, args: Record<string, unknown>) => void | Promise<void>;
  onToolEnd?: (step: SecurityAgentToolTraceStep) => void | Promise<void>;
}

export interface LlmLoopOutput<T = string> {
  text: string;
  parsed: T;
  toolTrace: SecurityAgentToolTraceStep[];
  promptTokens: number;
  completionTokens: number;
}

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_MODEL = 'gemini-helium';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 16_000;

export interface ResolveLlmConfigDefaults {
  geminiModel?: string;
  openaiModel?: string;
  maxToolRounds?: number;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  temperature?: number;
  maxOutputTokens?: number;
}

/**
 * Resolves an isolated LLM endpoint configuration for a named agent (`SECURITY_AGENT` or `OPS_AGENT`).
 *
 * Isolation guarantees:
 * - `OPS_AGENT_*` and `SECURITY_AGENT_*` never cross-inherit from one another, so Ops Analysis and
 *   Security Detection can target completely different models, API keys, and endpoints.
 * - Explicit `${prefix}_PROVIDER=none` disables that agent even when global keys exist.
 * - Explicit `${prefix}_LLM_BASE_URL` + `${prefix}_LLM_API_KEY` take precedence over global keys.
 * - Falls back to shared `GEMINI_API_KEY` / `GOOGLE_API_KEY` only when no prefix-specific key is set.
 */
export function resolveAgentLlmConfigFromEnv(
  prefix: 'SECURITY_AGENT' | 'OPS_AGENT',
  env: Record<string, string | undefined> = process.env,
  defaults: ResolveLlmConfigDefaults = {}
): LlmEndpointConfig {
  const explicitProvider = (env[`${prefix}_PROVIDER`] || '').trim().toLowerCase();
  const prefixApiKey = (env[`${prefix}_LLM_API_KEY`] || '').trim();
  const prefixBaseUrl = (env[`${prefix}_LLM_BASE_URL`] || '').trim().replace(/\/+$/, '');
  const prefixModel = (env[`${prefix}_LLM_MODEL`] || '').trim();

  const sharedGeminiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim();
  const sharedGeminiBase = (env.GEMINI_API_BASE_URL || DEFAULT_GEMINI_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const sharedGeminiModel = (env.GEMINI_MODEL || defaults.geminiModel || DEFAULT_GEMINI_MODEL).trim();
  const sharedOpenAiKey = (env.OPENAI_API_KEY || '').trim();

  let provider: LlmProvider = 'none';
  let apiKey = '';
  let baseUrl = '';
  let model = '';

  const defaultGeminiModel = defaults.geminiModel || DEFAULT_GEMINI_MODEL;
  const defaultOpenAiModel = defaults.openaiModel || DEFAULT_OPENAI_MODEL;

  if (explicitProvider === 'none' || explicitProvider === 'off' || explicitProvider === 'disabled') {
    provider = 'none';
  } else if (explicitProvider === 'gemini') {
    apiKey = prefixApiKey || sharedGeminiKey;
    if (apiKey) {
      provider = 'gemini';
      baseUrl = prefixBaseUrl || sharedGeminiBase;
      model = prefixModel || sharedGeminiModel || defaultGeminiModel;
    }
  } else if (explicitProvider === 'openai_compatible' || explicitProvider === 'openai') {
    apiKey = prefixApiKey || sharedOpenAiKey;
    if (apiKey) {
      provider = 'openai_compatible';
      baseUrl = prefixBaseUrl || DEFAULT_OPENAI_BASE_URL;
      model = prefixModel || defaultOpenAiModel;
    }
  } else if (prefixBaseUrl && prefixApiKey) {
    const looksGemini =
      prefixBaseUrl.toLowerCase().includes('generativelanguage.googleapis.com') ||
      prefixModel.toLowerCase().startsWith('gemini');
    provider = looksGemini ? 'gemini' : 'openai_compatible';
    apiKey = prefixApiKey;
    baseUrl = prefixBaseUrl;
    model = prefixModel || (looksGemini ? defaultGeminiModel : defaultOpenAiModel);
  } else if (prefixApiKey) {
    const looksGemini =
      prefixModel.toLowerCase().startsWith('gemini') || prefixApiKey.startsWith('AIza');
    provider = looksGemini ? 'gemini' : 'openai_compatible';
    apiKey = prefixApiKey;
    baseUrl = looksGemini ? sharedGeminiBase : DEFAULT_OPENAI_BASE_URL;
    model = prefixModel || (looksGemini ? defaultGeminiModel : defaultOpenAiModel);
  } else if (sharedGeminiKey) {
    provider = 'gemini';
    apiKey = sharedGeminiKey;
    baseUrl = prefixBaseUrl || sharedGeminiBase;
    model = prefixModel || sharedGeminiModel;
  } else if (prefixBaseUrl && sharedOpenAiKey) {
    provider = 'openai_compatible';
    apiKey = sharedOpenAiKey;
    baseUrl = prefixBaseUrl;
    model = prefixModel || defaultOpenAiModel;
  }

  const maxRoundsRaw = Number(env[`${prefix}_MAX_TOOL_ROUNDS`] ?? defaults.maxToolRounds ?? 4);
  const timeoutRaw = Number(
    env[`${prefix}_REQUEST_TIMEOUT_MS`] ?? defaults.requestTimeoutMs ?? 45_000
  );
  const totalTimeoutRaw = Number(
    env[`${prefix}_TOTAL_TIMEOUT_MS`] ?? defaults.totalTimeoutMs ?? 95_000
  );
  const tempRaw = Number(env[`${prefix}_TEMPERATURE`] ?? defaults.temperature ?? 0.2);
  const maxTokensRaw = Number(
    env[`${prefix}_MAX_OUTPUT_TOKENS`] ?? defaults.maxOutputTokens ?? 8192
  );

  return {
    provider,
    apiKey,
    baseUrl,
    model,
    maxToolRounds: Number.isFinite(maxRoundsRaw)
      ? Math.max(1, Math.min(10, Math.trunc(maxRoundsRaw)))
      : (defaults.maxToolRounds ?? 4),
    requestTimeoutMs: Number.isFinite(timeoutRaw)
      ? Math.max(5_000, Math.min(180_000, Math.trunc(timeoutRaw)))
      : (defaults.requestTimeoutMs ?? 45_000),
    totalTimeoutMs: Number.isFinite(totalTimeoutRaw)
      ? Math.max(20_000, Math.min(300_000, Math.trunc(totalTimeoutRaw)))
      : (defaults.totalTimeoutMs ?? 95_000),
    temperature: Number.isFinite(tempRaw) ? Math.max(0, Math.min(1.2, tempRaw)) : 0.2,
    maxOutputTokens: Number.isFinite(maxTokensRaw)
      ? Math.max(512, Math.min(16_384, Math.trunc(maxTokensRaw)))
      : 8192,
  };
}

export function sanitizeDeepForAgent(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') {
    return sanitizeUntrustedTelemetryText(value, 400);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 60).map((item) => sanitizeDeepForAgent(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 40);
    for (const [k, v] of entries) {
      out[k] = sanitizeDeepForAgent(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function capToolJsonPayload(
  data: unknown,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): { payload: unknown; summary: string } {
  const sanitized = sanitizeDeepForAgent(data);
  const raw = JSON.stringify(sanitized);
  if (raw.length <= maxChars) {
    return { payload: sanitized, summary: `${raw.length} chars` };
  }
  return {
    payload: {
      truncated: true,
      preview: raw.slice(0, maxChars),
      note: `Truncated ${raw.length - maxChars} chars; narrow query scope or limit if needed.`,
    },
    summary: `truncated ${raw.length} -> ${maxChars} chars`,
  };
}

function toGeminiSchemaType(t: string): string {
  switch (t.toLowerCase()) {
    case 'integer':
      return 'INTEGER';
    case 'number':
      return 'NUMBER';
    case 'boolean':
      return 'BOOLEAN';
    case 'array':
      return 'ARRAY';
    case 'object':
      return 'OBJECT';
    default:
      return 'STRING';
  }
}

function toGeminiSchema(schema: AgentToolJsonSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: toGeminiSchemaType(schema.type),
  };
  if (schema.description) out.description = schema.description;
  if (schema.enum && schema.enum.length > 0) out.enum = schema.enum;
  if (schema.type === 'object' && schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, toGeminiSchema(v)])
    );
    if (schema.required && schema.required.length > 0) {
      out.required = schema.required;
    }
  }
  if (schema.type === 'array' && schema.items) {
    out.items = toGeminiSchema(schema.items);
  }
  return out;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: GeminiContent;
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: OpenAiChatMessage;
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

function createAbortError(message = 'Request aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function fetchJsonWithTimeout<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal
): Promise<T> {
  if (outerSignal?.aborted) {
    throw createAbortError();
  }
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const errDetail =
        (parsed as { error?: { message?: string } } | null)?.error?.message ||
        text.slice(0, 300) ||
        res.statusText;
      throw new Error(`LLM HTTP ${res.status}: ${errDetail}`);
    }
    return parsed as T;
  } catch (err) {
    if (outerSignal?.aborted) {
      throw createAbortError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

export interface RunAgentLoopParams<T = string> {
  config: LlmEndpointConfig;
  systemPrompt: string;
  history?: LlmConversationTurn[];
  userMessage: string;
  tools: AgentToolSpec[];
  executeTool: (
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ result: unknown; step: SecurityAgentToolTraceStep }>;
  callbacks?: LlmLoopCallbacks;
  validateFinalText?: (
    rawText: string
  ) => { ok: true; value: T } | { ok: false; repairPrompt: string };
  maxToolsPerRound?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

async function runGeminiLoop<T>(params: RunAgentLoopParams<T>): Promise<LlmLoopOutput<T>> {
  const {
    config,
    systemPrompt,
    history = [],
    userMessage,
    tools,
    executeTool,
    callbacks,
    validateFinalText,
    maxToolsPerRound = 4,
    signal,
    fetchFn = fetch,
  } = params;

  const endpoint = `${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`;
  const functionDeclarations = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toGeminiSchema(t.parameters),
  }));

  const contents: GeminiContent[] = [
    ...history.map((h) => ({
      role: (h.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
      parts: [{ text: h.content }],
    })),
    {
      role: 'user',
      parts: [{ text: userMessage }],
    },
  ];

  const toolTrace: SecurityAgentToolTraceStep[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let lastRawText = '';
  const loopStartMs = Date.now();

  const callGemini = async (withTools: boolean) => {
    const remainingMs = config.totalTimeoutMs - (Date.now() - loopStartMs);
    const minSynthesisMs = withTools ? 10_000 : Math.min(config.requestTimeoutMs, 35_000);
    const callTimeoutMs = Math.min(config.requestTimeoutMs, Math.max(minSynthesisMs, remainingMs));
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      ...(functionDeclarations.length > 0
        ? {
            tools: [{ functionDeclarations }],
            toolConfig: {
              functionCallingConfig: {
                mode: withTools ? 'AUTO' : 'NONE',
              },
            },
          }
        : {}),
      generationConfig: {
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
      },
    };
    return fetchJsonWithTimeout<GeminiGenerateResponse>(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify(body),
      },
      callTimeoutMs,
      signal
    );
  };

  for (let round = 0; round <= config.maxToolRounds; round++) {
    if (signal?.aborted) throw createAbortError();
    await callbacks?.onRoundStart?.(round);
    const elapsedMs = Date.now() - loopStartMs;
    const allowTools =
      tools.length > 0 &&
      round < config.maxToolRounds &&
      elapsedMs < Math.max(15_000, config.totalTimeoutMs - 30_000);

    const resp = await callGemini(allowTools);
    if (signal?.aborted) throw createAbortError();
    if (resp.error?.message) {
      throw new Error(`Gemini API error: ${resp.error.message}`);
    }
    promptTokens += Number(resp.usageMetadata?.promptTokenCount ?? 0);
    completionTokens += Number(resp.usageMetadata?.candidatesTokenCount ?? 0);

    const modelContent = resp.candidates?.[0]?.content;
    if (!modelContent || !Array.isArray(modelContent.parts) || modelContent.parts.length === 0) {
      throw new Error('Gemini returned empty candidate content');
    }

    // Preserve exact model parts (including thoughtSignature for Gemini thinking models)
    contents.push({
      role: 'model',
      parts: modelContent.parts,
    });

    const functionCalls = modelContent.parts
      .map((p) => p.functionCall)
      .filter((fc): fc is NonNullable<GeminiPart['functionCall']> => Boolean(fc?.name));

    if (functionCalls.length > 0 && allowTools) {
      const scheduled = functionCalls.slice(0, maxToolsPerRound);
      const overflow = functionCalls.slice(maxToolsPerRound);
      const parsedScheduled = scheduled.map((fc) => ({
        name: fc.name,
        args: (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>,
      }));

      for (const item of parsedScheduled) {
        if (signal?.aborted) throw createAbortError();
        await callbacks?.onToolStart?.(item.name, item.args);
      }

      const settled = await Promise.all(
        parsedScheduled.map(async (item) => {
          const exec = await executeTool(item.name, item.args);
          if (!signal?.aborted) {
            await callbacks?.onToolEnd?.(exec.step);
          }
          return { name: item.name, exec };
        })
      );
      if (signal?.aborted) throw createAbortError();

      const responseParts: GeminiPart[] = settled.map(({ name, exec }) => {
        toolTrace.push(exec.step);
        return {
          functionResponse: {
            name,
            response: { result: exec.result },
          },
        };
      });

      // Always return a paired functionResponse for every overflow call to avoid Gemini HTTP 400
      for (const extra of overflow) {
        responseParts.push({
          functionResponse: {
            name: extra.name,
            response: {
              result: {
                error: `Per-round tool budget (${maxToolsPerRound}) exceeded; synthesize with available results or call this tool in the next round.`,
              },
            },
          },
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts,
      });
      continue;
    }

    const visibleText = modelContent.parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    lastRawText = visibleText;

    if (!validateFinalText) {
      return {
        text: visibleText,
        parsed: visibleText as unknown as T,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }

    const checked = validateFinalText(visibleText);
    if (checked.ok) {
      return {
        text: visibleText,
        parsed: checked.value,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }

    // Single repair round if structured validation failed
    contents.push({
      role: 'user',
      parts: [{ text: checked.repairPrompt }],
    });
    const repairResp = await callGemini(false);
    promptTokens += Number(repairResp.usageMetadata?.promptTokenCount ?? 0);
    completionTokens += Number(repairResp.usageMetadata?.candidatesTokenCount ?? 0);
    const repairText = (repairResp.candidates?.[0]?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    const repaired = validateFinalText(repairText);
    if (repaired.ok) {
      return {
        text: repairText,
        parsed: repaired.value,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }
    break;
  }

  throw new Error(
    `Agent did not produce a valid response after tool rounds (preview: ${lastRawText.slice(0, 160)})`
  );
}

async function runOpenAiLoop<T>(params: RunAgentLoopParams<T>): Promise<LlmLoopOutput<T>> {
  const {
    config,
    systemPrompt,
    history = [],
    userMessage,
    tools,
    executeTool,
    callbacks,
    validateFinalText,
    maxToolsPerRound = 4,
    signal,
    fetchFn = fetch,
  } = params;

  const endpoint = `${config.baseUrl}/chat/completions`;
  const oaiTools = tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  const messages: OpenAiChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...history.map((h) => ({
      role: h.role,
      content: h.content,
    })),
    { role: 'user', content: userMessage },
  ];

  const toolTrace: SecurityAgentToolTraceStep[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let lastRawText = '';
  const loopStartMs = Date.now();

  const callOpenAi = async (withTools: boolean) => {
    const remainingMs = config.totalTimeoutMs - (Date.now() - loopStartMs);
    const minSynthesisMs = withTools ? 10_000 : Math.min(config.requestTimeoutMs, 35_000);
    const callTimeoutMs = Math.min(config.requestTimeoutMs, Math.max(minSynthesisMs, remainingMs));
    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      ...(oaiTools.length > 0
        ? {
            tools: oaiTools,
            tool_choice: withTools ? 'auto' : 'none',
          }
        : {}),
      temperature: config.temperature,
      max_tokens: config.maxOutputTokens,
    };
    return fetchJsonWithTimeout<OpenAiChatResponse>(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      callTimeoutMs,
      signal
    );
  };

  for (let round = 0; round <= config.maxToolRounds; round++) {
    if (signal?.aborted) throw createAbortError();
    await callbacks?.onRoundStart?.(round);
    const elapsedMs = Date.now() - loopStartMs;
    const allowTools =
      tools.length > 0 &&
      round < config.maxToolRounds &&
      elapsedMs < Math.max(15_000, config.totalTimeoutMs - 30_000);

    const resp = await callOpenAi(allowTools);
    if (signal?.aborted) throw createAbortError();
    if (resp.error?.message) {
      throw new Error(`OpenAI-compatible API error: ${resp.error.message}`);
    }
    promptTokens += Number(resp.usage?.prompt_tokens ?? 0);
    completionTokens += Number(resp.usage?.completion_tokens ?? 0);

    const msg = resp.choices?.[0]?.message;
    if (!msg) throw new Error('OpenAI-compatible API returned empty message');
    messages.push(msg);

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (toolCalls.length > 0 && allowTools) {
      const scheduled = toolCalls.slice(0, maxToolsPerRound);
      const overflow = toolCalls.slice(maxToolsPerRound);
      const parsedScheduled = scheduled.map((tc) => {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        return { id: tc.id, name: tc.function.name, args: parsedArgs };
      });

      for (const item of parsedScheduled) {
        if (signal?.aborted) throw createAbortError();
        await callbacks?.onToolStart?.(item.name, item.args);
      }

      const settled = await Promise.all(
        parsedScheduled.map(async (item) => {
          const exec = await executeTool(item.name, item.args);
          if (!signal?.aborted) {
            await callbacks?.onToolEnd?.(exec.step);
          }
          return { id: item.id, exec };
        })
      );
      if (signal?.aborted) throw createAbortError();

      for (const { id, exec } of settled) {
        toolTrace.push(exec.step);
        messages.push({
          role: 'tool',
          tool_call_id: id,
          content: JSON.stringify(exec.result),
        });
      }

      // Always return a paired tool message for every overflow tool_call to avoid OpenAI HTTP 400
      for (const extra of overflow) {
        messages.push({
          role: 'tool',
          tool_call_id: extra.id,
          content: JSON.stringify({
            error: `Per-round tool budget (${maxToolsPerRound}) exceeded; synthesize with available results or call this tool in the next round.`,
          }),
        });
      }
      continue;
    }

    const content = (msg.content || '').trim();
    lastRawText = content;

    if (!validateFinalText) {
      return {
        text: content,
        parsed: content as unknown as T,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }

    const checked = validateFinalText(content);
    if (checked.ok) {
      return {
        text: content,
        parsed: checked.value,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }

    messages.push({
      role: 'user',
      content: checked.repairPrompt,
    });
    const repairResp = await callOpenAi(false);
    promptTokens += Number(repairResp.usage?.prompt_tokens ?? 0);
    completionTokens += Number(repairResp.usage?.completion_tokens ?? 0);
    const repairText = (repairResp.choices?.[0]?.message?.content || '').trim();
    const repaired = validateFinalText(repairText);
    if (repaired.ok) {
      return {
        text: repairText,
        parsed: repaired.value,
        toolTrace,
        promptTokens,
        completionTokens,
      };
    }
    break;
  }

  throw new Error(
    `Agent did not produce a valid response after tool rounds (preview: ${lastRawText.slice(0, 160)})`
  );
}

export async function runAgentLoop<T = string>(
  params: RunAgentLoopParams<T>
): Promise<LlmLoopOutput<T>> {
  if (params.config.provider === 'none' || !params.config.apiKey) {
    throw new Error('Agent LLM is not configured');
  }
  if (params.config.provider === 'gemini') {
    return runGeminiLoop(params);
  }
  return runOpenAiLoop(params);
}

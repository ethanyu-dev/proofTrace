import type {
  FunnelPropFilter,
  FunnelRequest,
  FunnelStepInput,
  FunnelStepResult,
  SavedAnalysisRecord,
} from '@prooftrace/protocol';

export interface FunnelDraft {
  steps: FunnelStepInput[];
  days: number;
  seconds: string;
  brand?: string;
  runtime_mode?: string;
}

const DEMO_CHECKOUT_STEPS: FunnelStepInput[] = [
  { label: '访问首页', event_type: '$pageview', url_path: '/' },
  { label: '浏览定价页', event_type: '$pageview', url_path: '/pricing' },
  { label: '选择套餐', event_type: 'custom', event_name: 'select_plan' },
  { label: '提交订单', event_type: 'custom', event_name: 'submit_order' },
  { label: '支付成功', event_type: 'custom', event_name: 'payment_succeeded' },
];

const DEFAULT_STARTER_STEPS: FunnelStepInput[] = [
  { label: '访问任意页面', event_type: '$pageview' },
  { label: '绑定身份', event_type: '$identify' },
];

/**
 * Returns a clean starter draft without hardcoded fake business templates.
 * Only `proj_demo` keeps the CloudShop checkout example for local demo walkthroughs.
 */
export function defaultFunnelDraft(projectId: string): FunnelDraft {
  const baseSteps = projectId === 'proj_demo' ? DEMO_CHECKOUT_STEPS : DEFAULT_STARTER_STEPS;
  return {
    days: 7,
    seconds: '1800',
    steps: baseSteps.map((s) => ({ ...s })),
  };
}

export const MAX_STEPS = 10;
export const windows = new Map([
  [300, '5 分钟'],
  [1800, '30 分钟'],
  [3600, '1 小时'],
  [86400, '1 天'],
  [604800, '7 天'],
  [2592000, '30 天'],
]);

export function stepDescription(step: FunnelStepInput): string {
  const parts: string[] = [];
  if (step.event_type === '$identify') {
    parts.push('$identify');
  } else if (step.event_type === '$pageview') {
    if (step.url_path_prefix?.trim()) {
      parts.push(`${step.url_path_prefix.trim()}*`);
    } else {
      parts.push(step.url_path?.trim() || '任意页面');
    }
  } else {
    parts.push(step.event_name?.trim() || '请选择事件');
  }
  if (step.prop_filters && step.prop_filters.length > 0) {
    const valid = step.prop_filters.filter((f) => f.key.trim());
    if (valid.length > 0) {
      parts.push(
        valid
          .map((f) => `${f.key.trim()}${f.op === 'neq' ? '!=' : f.op === 'contains' ? '~' : '='}${f.value}`)
          .join(', ')
      );
    }
  }
  return parts.join(' · ');
}

export function validateDraft({ steps, seconds }: FunnelDraft): string {
  if (!Number.isInteger(Number(seconds)) || Number(seconds) < 10 || Number(seconds) > 2592000) {
    return '转化窗口需为 10 至 2,592,000 之间的整数秒。';
  }
  if (!steps.length || steps.length > MAX_STEPS) return '请设置 1 至 10 个步骤。';
  for (const [index, step] of steps.entries()) {
    const prefix = `第 ${index + 1} 步`;
    if (step.event_type === 'custom' && !step.event_name?.trim()) {
      return `${prefix}需要选择或填写事件名。`;
    }
    if (step.event_type === '$pageview') {
      if (step.url_path?.trim() && !step.url_path.trim().startsWith('/')) {
        return `${prefix}请填写以 / 开头的页面路径，留空匹配任意页面。`;
      }
      if (step.url_path_prefix?.trim() && !step.url_path_prefix.trim().startsWith('/')) {
        return `${prefix}请填写以 / 开头的路径前缀。`;
      }
    }
  }
  return '';
}

function cleanPropFilters(
  filters?: FunnelStepInput['prop_filters']
): NonNullable<FunnelStepInput['prop_filters']> {
  return (filters ?? [])
    .filter((pf) => pf.key.trim())
    .map((pf) => ({
      key: pf.key.trim(),
      op: pf.op || 'eq',
      value: pf.value,
    }));
}

export function buildFunnelRequest(
  projectId: string,
  draft: FunnelDraft,
  now: number
): FunnelRequest {
  return {
    project_id: projectId,
    window_seconds: Number(draft.seconds),
    from_ts_ms: now - draft.days * 86_400_000,
    to_ts_ms: now,
    ...(draft.brand?.trim() ? { brand: draft.brand.trim() } : {}),
    ...(draft.runtime_mode?.trim() ? { runtime_mode: draft.runtime_mode.trim() } : {}),
    steps: draft.steps.map(
      ({ event_type, label, event_name, url_path, url_path_prefix, prop_filters }) => {
        const step: FunnelStepInput = { event_type };
        if (label?.trim()) step.label = label.trim();
        if (event_type === 'custom') step.event_name = event_name?.trim();
        if (event_type === '$pageview') {
          if (url_path_prefix?.trim()) step.url_path_prefix = url_path_prefix.trim();
          else if (url_path?.trim()) step.url_path = url_path.trim();
        }
        const cleanedProps = cleanPropFilters(prop_filters);
        if (cleanedProps.length > 0) step.prop_filters = cleanedProps;
        if (!step.label && !step.url_path && !step.url_path_prefix && !step.event_name) {
          step.label = stepDescription(step);
        }
        return step;
      }
    ),
  };
}

export function draftFromFunnelRequest(req: FunnelRequest): FunnelDraft {
  const rawDays = Math.round((req.to_ts_ms - req.from_ts_ms) / 86_400_000);
  const days = rawDays <= 2 ? 1 : rawDays <= 14 ? 7 : 30;
  return {
    days,
    seconds: String(req.window_seconds || 1800),
    brand: req.brand || '',
    runtime_mode: req.runtime_mode || '',
    steps: req.steps.map((s) => ({
      ...s,
      prop_filters: s.prop_filters ? s.prop_filters.map((pf) => ({ ...pf })) : undefined,
    })),
  };
}

export function draftFromSavedAnalysis(item: SavedAnalysisRecord): FunnelDraft | null {
  if (item.kind !== 'funnel') return null;
  const spec = item.spec as {
    days?: unknown;
    seconds?: unknown;
    steps?: unknown;
    brand?: unknown;
    runtime_mode?: unknown;
  };
  if (!Array.isArray(spec?.steps) || spec.steps.length === 0) return null;
  const days = [1, 7, 30].includes(Number(spec.days)) ? Number(spec.days) : 7;
  const seconds = String(spec.seconds ?? '1800');
  const steps = spec.steps as FunnelStepInput[];
  const draft: FunnelDraft = {
    days,
    seconds,
    brand: typeof spec.brand === 'string' ? spec.brand : '',
    runtime_mode: typeof spec.runtime_mode === 'string' ? spec.runtime_mode : '',
    steps: steps.map((s) => ({
      ...s,
      prop_filters: Array.isArray(s.prop_filters)
        ? s.prop_filters.map((pf) => ({ ...pf }))
        : undefined,
    })),
  };
  return validateDraft(draft) ? null : draft;
}

export function specFromFunnelDraft(draft: FunnelDraft): Record<string, unknown> {
  return {
    days: draft.days,
    seconds: draft.seconds,
    ...(draft.brand?.trim() ? { brand: draft.brand.trim() } : {}),
    ...(draft.runtime_mode?.trim() ? { runtime_mode: draft.runtime_mode.trim() } : {}),
    steps: draft.steps.map((s) => {
      const cleanedProps = cleanPropFilters(s.prop_filters);
      return {
        event_type: s.event_type,
        ...(s.label?.trim() ? { label: s.label.trim() } : {}),
        ...(s.event_name?.trim() ? { event_name: s.event_name.trim() } : {}),
        ...(s.url_path?.trim() ? { url_path: s.url_path.trim() } : {}),
        ...(s.url_path_prefix?.trim() ? { url_path_prefix: s.url_path_prefix.trim() } : {}),
        ...(cleanedProps.length > 0 ? { prop_filters: cleanedProps } : {}),
      };
    }),
  };
}

// A transition is indexed by its destination. Errors belong to the last reached step.
export function dropCount(steps: FunnelStepResult[], index: number): number {
  return index > 0 ? steps[index - 1].actors_reached - steps[index].actors_reached : 0;
}

export function largestDrop(steps: FunnelStepResult[]): number {
  return steps.reduce((best, _, i) => (dropCount(steps, i) > dropCount(steps, best) ? i : best), 0);
}

const VALID_STEP_TYPES = new Set(['$pageview', 'custom', '$identify']);
const VALID_PROP_OPS = new Set(['eq', 'neq', 'contains']);

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(raw: string): Uint8Array {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (raw.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Encodes a funnel draft into a compact URL-safe base64url query parameter (`?f=...`).
 */
export function encodeFunnelDraftParam(draft: FunnelDraft): string {
  try {
    const payload = {
      d: draft.days,
      s: draft.seconds,
      ...(draft.brand?.trim() ? { b: draft.brand.trim() } : {}),
      ...(draft.runtime_mode?.trim() ? { r: draft.runtime_mode.trim() } : {}),
      st: draft.steps.map((step) => {
        const cleanedProps = cleanPropFilters(step.prop_filters);
        return {
          t: step.event_type,
          ...(step.label?.trim() ? { l: step.label.trim() } : {}),
          ...(step.event_name?.trim() ? { n: step.event_name.trim() } : {}),
          ...(step.url_path?.trim() ? { p: step.url_path.trim() } : {}),
          ...(step.url_path_prefix?.trim() ? { pp: step.url_path_prefix.trim() } : {}),
          ...(cleanedProps.length > 0 ? { pf: cleanedProps } : {}),
        };
      }),
    };
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    return bytesToBase64Url(encoded);
  } catch {
    return '';
  }
}

/**
 * Decodes and validates a funnel draft from `?f=...`. Returns null if invalid or tampered.
 */
export function decodeFunnelDraftParam(raw: string | null | undefined): FunnelDraft | null {
  if (!raw || raw.length > 6144) return null;
  try {
    const text = new TextDecoder().decode(base64UrlToBytes(raw.trim()));
    const parsed = JSON.parse(text) as {
      d?: unknown;
      s?: unknown;
      b?: unknown;
      r?: unknown;
      st?: unknown;
    };
    const days = Number(parsed?.d);
    if (![1, 7, 30].includes(days)) return null;
    const seconds = String(parsed?.s ?? '');
    if (!Array.isArray(parsed?.st) || parsed.st.length === 0 || parsed.st.length > MAX_STEPS) {
      return null;
    }
    const steps: FunnelStepInput[] = [];
    for (const item of parsed.st) {
      if (!item || typeof item !== 'object') return null;
      const obj = item as {
        t?: unknown;
        l?: unknown;
        n?: unknown;
        p?: unknown;
        pp?: unknown;
        pf?: unknown;
      };
      if (typeof obj.t !== 'string' || !VALID_STEP_TYPES.has(obj.t)) return null;
      const step: FunnelStepInput = { event_type: obj.t as FunnelStepInput['event_type'] };
      if (typeof obj.l === 'string' && obj.l.trim()) step.label = obj.l.trim().slice(0, 128);
      if (obj.t === 'custom' && typeof obj.n === 'string') {
        step.event_name = obj.n.trim().slice(0, 128);
      }
      if (obj.t === '$pageview') {
        if (typeof obj.pp === 'string' && obj.pp.trim()) {
          step.url_path_prefix = obj.pp.trim().slice(0, 512);
        } else if (typeof obj.p === 'string' && obj.p.trim()) {
          step.url_path = obj.p.trim().slice(0, 512);
        }
      }
      if (Array.isArray(obj.pf)) {
        const filters: FunnelPropFilter[] = [];
        for (const f of obj.pf.slice(0, 8)) {
          if (!f || typeof f !== 'object') continue;
          const fo = f as { key?: unknown; op?: unknown; value?: unknown };
          if (typeof fo.key !== 'string' || !fo.key.trim()) continue;
          const op =
            typeof fo.op === 'string' && VALID_PROP_OPS.has(fo.op)
              ? (fo.op as FunnelPropFilter['op'])
              : 'eq';
          filters.push({
            key: fo.key.trim().slice(0, 64),
            op,
            value: String(fo.value ?? '').slice(0, 256),
          });
        }
        if (filters.length > 0) step.prop_filters = filters;
      }
      steps.push(step);
    }
    const draft: FunnelDraft = {
      days,
      seconds,
      ...(typeof parsed.b === 'string' && parsed.b.trim() ? { brand: parsed.b.trim().slice(0, 128) } : {}),
      ...(typeof parsed.r === 'string' && parsed.r.trim() ? { runtime_mode: parsed.r.trim().slice(0, 64) } : {}),
      steps,
    };
    if (validateDraft(draft)) return null;
    return draft;
  } catch {
    return null;
  }
}

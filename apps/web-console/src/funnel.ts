import type {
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

const MAX_STEPS = 10;

export const windows = new Map([
  [300, '5 分钟'],
  [1800, '30 分钟'],
  [3600, '1 小时'],
  [86400, '1 天'],
  [604800, '7 天'],
  [2592000, '30 天'],
]);

function stepDescription(step: FunnelStepInput): string {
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

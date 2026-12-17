import type { FunnelRequest, FunnelStepInput, FunnelStepResult } from '@prooftrace/protocol';

export interface FunnelTemplate {
  name: string;
  description: string;
  steps: FunnelStepInput[];
  days: number;
  seconds: string;
}

export const templates = {
  checkout: {
    name: '下单与支付',
    description: '从首页到付款，定位选套餐、下单和支付之间的流失。路径取自 CloudShop。',
    days: 7, seconds: '1800',
    steps: [
      { label: '访问首页', event_type: '$pageview', url_path: '/' },
      { label: '浏览定价页', event_type: '$pageview', url_path: '/pricing' },
      { label: '选择套餐', event_type: 'custom', event_name: 'select_plan' },
      { label: '提交订单', event_type: 'custom', event_name: 'submit_order' },
      { label: '支付成功', event_type: 'custom', event_name: 'payment_succeeded' },
    ],
  },
  login: {
    name: '访问与登录',
    description: '查看访问后绑定身份的用户占比。需要在登录成功后调用 identify()。',
    days: 7, seconds: '1800',
    steps: [
      { label: '访问任意页面', event_type: '$pageview' },
      { label: '绑定身份', event_type: '$identify' },
    ],
  },
  activation: {
    name: '注册与激活',
    description: '跟踪新用户从访问、注册到首次创建项目的过程。可将创建项目替换为自己的激活事件。',
    days: 30, seconds: '604800',
    steps: [
      { label: '访问任意页面', event_type: '$pageview' },
      { label: '完成注册', event_type: 'custom', event_name: 'sign_up_completed' },
      { label: '创建项目', event_type: 'custom', event_name: 'project_created' },
    ],
  },
  api: {
    name: 'API 首次调用',
    description: '从绑定身份到首次调用成功。末步请使用确认请求成功后上报的事件。',
    days: 30, seconds: '604800',
    steps: [
      { label: '绑定身份', event_type: '$identify' },
      { label: '创建 API Key', event_type: 'custom', event_name: 'api_key_created' },
      { label: '首次调用成功', event_type: 'custom', event_name: 'first_api_call_succeeded' },
    ],
  },
  trial: {
    name: '试用转付费',
    description: '查看开始试用的用户中，有多少人在 30 天内付费。临近统计截止日的用户可能仍在试用。',
    days: 30, seconds: '2592000',
    steps: [
      { label: '开始试用', event_type: 'custom', event_name: 'trial_started' },
      { label: '支付成功', event_type: 'custom', event_name: 'payment_succeeded' },
    ],
  },
  invite: {
    name: '邀请入组',
    description: '跟踪同一位受邀人从打开链接到加入团队的过程。首步由受邀人触发。',
    days: 30, seconds: '604800',
    steps: [
      { label: '打开邀请链接', event_type: 'custom', event_name: 'invite_link_opened' },
      { label: '加入团队', event_type: 'custom', event_name: 'invite_accepted' },
    ],
  },
  coupon: {
    name: '用券与支付',
    description: '查看使用优惠券后提交订单并完成支付的用户。事件名取自 CloudShop。',
    days: 7, seconds: '3600',
    steps: [
      { label: '应用优惠券', event_type: 'custom', event_name: 'apply_coupon' },
      { label: '提交订单', event_type: 'custom', event_name: 'submit_order' },
      { label: '支付成功', event_type: 'custom', event_name: 'payment_succeeded' },
    ],
  },
  action: {
    name: '访问与关键事件',
    description: '从任意页面访问开始，选择当前项目关心的业务事件，例如提交表单或完成导出。',
    days: 7, seconds: '1800',
    steps: [{ event_type: '$pageview' }, { event_type: 'custom', event_name: '' }],
  },
} satisfies Record<string, FunnelTemplate>;

export type FunnelDraft = Pick<FunnelTemplate, 'steps' | 'days' | 'seconds'>;

export function templateDraft({ steps, days, seconds }: FunnelTemplate): FunnelDraft {
  return { steps, days, seconds };
}

export const MAX_STEPS = 10;
export const windows = new Map([
  [300, '5 分钟'], [1800, '30 分钟'], [3600, '1 小时'], [86400, '1 天'], [604800, '7 天'],
  [2592000, '30 天'],
]);

export function stepDescription(step: FunnelStepInput) {
  if (step.event_type === '$identify') return '$identify';
  if (step.event_type === '$pageview') return step.url_path?.trim() || '任意页面';
  return step.event_name?.trim() || '请选择事件';
}

export function validateDraft({ steps, seconds }: FunnelDraft): string {
  if (!Number.isInteger(Number(seconds)) || Number(seconds) < 10 || Number(seconds) > 2592000) {
    return '转化窗口需为 10 至 2,592,000 之间的整数秒。';
  }
  if (!steps.length || steps.length > MAX_STEPS) return '请设置 1 至 10 个步骤。';
  for (const [index, step] of steps.entries()) {
    const prefix = `第 ${index + 1} 步`;
    if (step.event_type === 'custom' && !step.event_name?.trim()) return `${prefix}需要选择或填写事件名。`;
    if (step.event_type === '$pageview' && step.url_path?.trim() && !step.url_path.trim().startsWith('/')) {
      return `${prefix}请填写以 / 开头的页面路径，留空匹配任意页面。`;
    }
  }
  return '';
}

export function buildFunnelRequest(projectId: string, draft: FunnelDraft, now: number): FunnelRequest {
  return {
    project_id: projectId,
    window_seconds: Number(draft.seconds),
    from_ts_ms: now - draft.days * 86_400_000,
    to_ts_ms: now,
    steps: draft.steps.map(({ event_type, label, event_name, url_path }) => {
      const step: FunnelStepInput = { event_type };
      if (label?.trim()) step.label = label.trim();
      if (event_type === 'custom') step.event_name = event_name?.trim();
      if (event_type === '$pageview' && url_path?.trim()) step.url_path = url_path.trim();
      if (!step.label && !step.url_path && !step.event_name) step.label = stepDescription(step);
      return step;
    }),
  };
}

// A transition is indexed by its destination. Errors belong to the last reached step.
export function dropCount(steps: FunnelStepResult[], index: number) {
  return index > 0 ? steps[index - 1].actors_reached - steps[index].actors_reached : 0;
}

export function largestDrop(steps: FunnelStepResult[]) {
  return steps.reduce((best, _, i) => dropCount(steps, i) > dropCount(steps, best) ? i : best, 0);
}

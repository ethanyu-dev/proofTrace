// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessageRecord, AgentThreadRecord } from '@prooftrace/protocol';
import { AgentWorkbenchView } from '../src/AgentWorkbenchView';
import { SafeMarkdown } from '../src/SafeMarkdown';
import { consoleApi } from '../src/api';

const THREAD_1: AgentThreadRecord = {
  id: 'thr_01',
  project_id: 'proj_demo',
  user_id: 'u1',
  user_name: 'Alice',
  source: 'web',
  title: '定价页转化分析',
  message_count: 2,
  created_at: '2026-12-29T02:00:00.000Z',
  updated_at: '2026-12-29T02:10:00.000Z',
};

const HISTORY_MESSAGES: AgentMessageRecord[] = [
  {
    id: 'msg_u1',
    thread_id: 'thr_01',
    project_id: 'proj_demo',
    role: 'user',
    content: '帮我分析近 7 天定价页转化漏斗',
    blocks: [],
    tool_trace: [],
    model_name: '',
    prompt_tokens: 0,
    completion_tokens: 0,
    created_at: '2026-12-29T02:09:00.000Z',
  },
  {
    id: 'msg_a1',
    thread_id: 'thr_01',
    project_id: 'proj_demo',
    role: 'assistant',
    content: '### 核心结论\n\n| 步骤 | 独立用户 | 转化率 |\n| --- | ---: | ---: |\n| 定价页 | 120 | 100% |\n| 支付成功 | 24 | 20% |\n\n```sql\nSELECT count() FROM events\n```',
    blocks: [],
    tool_trace: [
      {
        tool: 'run_funnel',
        args_summary: '{"hours":168,"steps":[{"event_type":"$pageview","url_path":"/pricing"}]}',
        duration_ms: 420,
        ok: true,
        result_summary: '2 步漏斗 · 进入 120 人 · 总转化 20%',
      },
      {
        tool: 'get_funnel_step_sessions',
        args_summary: '{"step_index":2,"outcome":"dropped"}',
        duration_ms: 185,
        ok: true,
        result_summary: '命中 8 条会话（共 96 位流失用户 · 5 条含录屏）',
      },
    ],
    model_name: 'gemini:gemini-2.5-flash',
    prompt_tokens: 900,
    completion_tokens: 210,
    created_at: '2026-12-29T02:10:00.000Z',
  },
];

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('AgentWorkbenchView & SafeMarkdown', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    Element.prototype.scrollIntoView = vi.fn();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('collapses historical tool call traces by default and allows users to expand and inspect args', async () => {
    vi.spyOn(consoleApi, 'listAgentThreads').mockResolvedValue({
      threads: [THREAD_1],
      ops_agent_status: {
        configured: true,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        feishu_bot_configured: false,
      },
    });
    vi.spyOn(consoleApi, 'getOpsAgentSuggestions').mockResolvedValue({ suggestions: [] });
    vi.spyOn(consoleApi, 'listSavedAnalyses').mockResolvedValue({ items: [] });
    vi.spyOn(consoleApi, 'getAgentThread').mockResolvedValue({
      thread: THREAD_1,
      messages: HISTORY_MESSAGES,
    });

    await act(async () => {
      root.render(
        createElement(AgentWorkbenchView, {
          projectId: 'proj_demo',
          projectName: 'PPIO 国内官网',
        })
      );
    });
    await flush();

    // Clutter removed: no composer boilerplate footer and no disabled Feishu badge
    expect(host.textContent).not.toContain('所有查询严格按当前项目与身份权限隔离');
    expect(host.textContent).not.toContain('生成的漏斗与表格支持一键保存到项目看板');
    expect(host.textContent).not.toContain('飞书私聊未启用');

    // GFM table and fenced code block rendered properly
    expect(host.querySelector('.ag-md-table')).not.toBeNull();
    expect(host.querySelector('.ag-md-codeblock pre code')?.textContent).toContain('SELECT count()');

    // Tool trace is collapsed by default
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="tool-trace-msg_a1-toggle"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('已调用 2 次工具');
    expect(host.querySelector('[data-testid="tool-trace-msg_a1-body"]')).toBeNull();

    // User expands tool trace
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const body = host.querySelector('[data-testid="tool-trace-msg_a1-body"]')!;
    expect(body).not.toBeNull();
    expect(body.textContent).toContain('转化漏斗计算');
    expect(body.textContent).toContain('2 步漏斗 · 进入 120 人 · 总转化 20%');
    expect(body.textContent).toContain('漏斗人群会话定位');
    expect(body.textContent).toContain('1,110'); // total tokens

    // User can expand step args JSON
    const argsBtn = Array.from(body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('查看参数')
    )!;
    expect(argsBtn).toBeDefined();
    await act(async () => {
      argsBtn.click();
    });
    expect(body.querySelector('.ag-trace-args-pre')?.textContent).toContain('"/pricing"');

    // User collapses tool trace again
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-testid="tool-trace-msg_a1-body"]')).toBeNull();
  });

  it('keeps live streaming tool calls collapsed by default, supports stop abort, and guards IME Enter', async () => {
    vi.spyOn(consoleApi, 'listAgentThreads').mockResolvedValue({
      threads: [],
      ops_agent_status: {
        configured: true,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        feishu_bot_configured: false,
      },
    });
    vi.spyOn(consoleApi, 'getOpsAgentSuggestions').mockResolvedValue({ suggestions: [] });
    vi.spyOn(consoleApi, 'listSavedAnalyses').mockResolvedValue({ items: [] });
    vi.spyOn(consoleApi, 'createAgentThread').mockResolvedValue({ thread: THREAD_1 });

    let capturedSignal: AbortSignal | undefined;
    let streamHandlers: Parameters<typeof consoleApi.streamAgentMessage>[3] | undefined;
    const streamSpy = vi
      .spyOn(consoleApi, 'streamAgentMessage')
      .mockImplementation(async (_pid, _tid, _content, handlers, signal) => {
        capturedSignal = signal;
        streamHandlers = handlers;
        handlers.onToolStart?.('run_funnel', '正在计算转化漏斗与流失归因', { hours: 168 });
        handlers.onToolEnd?.({
          tool: 'run_funnel',
          args_summary: '{"hours":168}',
          duration_ms: 220,
          ok: true,
          result_summary: '2 步漏斗 · 进入 50 人 · 总转化 40%',
        });
        handlers.onToolStart?.('search_sessions', '正在检索相关用户会话与录屏', { limit: 5 });
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

    await act(async () => {
      root.render(
        createElement(AgentWorkbenchView, {
          projectId: 'proj_demo',
          projectName: 'PPIO 国内官网',
        })
      );
    });
    await flush();

    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="agent-chat-input"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setNativeValue.call(textarea, '分析漏斗');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Composing Enter (IME) must NOT trigger submission
    await act(async () => {
      const imeEvent = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      textarea.dispatchEvent(imeEvent);
    });
    expect(streamSpy).not.toHaveBeenCalled();

    // Non-composing Enter triggers submission
    await act(async () => {
      const enterEvent = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(enterEvent);
    });
    await flush();

    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamHandlers).toBeDefined();

    // Live tool trace starts collapsed by default
    const liveToggle = host.querySelector<HTMLButtonElement>('[data-testid="tool-trace-live-toggle"]')!;
    expect(liveToggle).not.toBeNull();
    expect(liveToggle.getAttribute('aria-expanded')).toBe('false');
    expect(liveToggle.textContent).toContain('1/2');
    expect(host.querySelector('[data-testid="tool-trace-live-body"]')).toBeNull();

    // User expands live trace and sees completed + in-flight steps
    await act(async () => {
      liveToggle.click();
    });
    const liveBody = host.querySelector('[data-testid="tool-trace-live-body"]')!;
    expect(liveBody).not.toBeNull();
    expect(liveBody.textContent).toContain('2 步漏斗 · 进入 50 人 · 总转化 40%');
    expect(liveBody.textContent).toContain('执行中…');

    // Stop button aborts stream and restores prompt
    const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="agent-chat-stop"]')!;
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn.click();
    });
    await flush();
    expect(capturedSignal?.aborted).toBe(true);
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="agent-chat-input"]')?.value).toBe(
      '分析漏斗'
    );
  });

  it('requires inline confirmation before deleting a thread and supports inline rename', async () => {
    vi.spyOn(consoleApi, 'listAgentThreads').mockResolvedValue({
      threads: [THREAD_1],
      ops_agent_status: {
        configured: true,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        feishu_bot_configured: true,
      },
    });
    vi.spyOn(consoleApi, 'getOpsAgentSuggestions').mockResolvedValue({ suggestions: [] });
    vi.spyOn(consoleApi, 'listSavedAnalyses').mockResolvedValue({ items: [] });
    vi.spyOn(consoleApi, 'getAgentThread').mockResolvedValue({
      thread: THREAD_1,
      messages: [],
    });
    const deleteSpy = vi.spyOn(consoleApi, 'deleteAgentThread').mockResolvedValue({ deleted: true });
    const renameSpy = vi.spyOn(consoleApi, 'updateAgentThreadTitle').mockResolvedValue({
      thread: { ...THREAD_1, title: '新标题' },
    });

    await act(async () => {
      root.render(
        createElement(AgentWorkbenchView, {
          projectId: 'proj_demo',
          projectName: 'PPIO',
        })
      );
    });
    await flush();

    // Feishu connected badge shows when configured
    expect(host.textContent).toContain('飞书已连通');

    // Rename inline
    const renameBtn = host.querySelector<HTMLButtonElement>(
      `button[aria-label="重命名对话 ${THREAD_1.title}"]`
    )!;
    await act(async () => {
      renameBtn.click();
    });
    const renameInput = host.querySelector<HTMLInputElement>('.ag-thread-rename-input')!;
    const setInputValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setInputValue.call(renameInput, '新标题');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      renameInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    await flush();
    expect(renameSpy).toHaveBeenCalledWith('proj_demo', 'thr_01', '新标题');

    // Clicking delete once only opens confirmation, does NOT call API yet
    const delBtn = host.querySelector<HTMLButtonElement>('button[aria-label="删除对话 新标题"]')!;
    await act(async () => {
      delBtn.click();
    });
    expect(deleteSpy).not.toHaveBeenCalled();

    // Confirming calls deleteAgentThread
    const confirmBtn = host.querySelector<HTMLButtonElement>('button[aria-label="确认删除 新标题"]')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();
    expect(deleteSpy).toHaveBeenCalledWith('proj_demo', 'thr_01');
  });

  it('safely renders tables, code blocks, quotes, and blocks non-http links in SafeMarkdown', async () => {
    const md = [
      '> 注意：样本量较小',
      '',
      '访问 [安全链接](https://example.com) 或 [危险链接](javascript:alert(1))',
      '',
      '**加粗** *斜体* ~~删除~~ `inline_code` 与公式 2 * 3 * 4',
      '',
      '| 表达式 | 说明 |',
      '| --- | --- |',
      '| a \\| b | 管道转义 |',
    ].join('\n');

    await act(async () => {
      root.render(createElement(SafeMarkdown, { content: md }));
    });

    expect(host.querySelector('blockquote')?.textContent).toContain('注意：样本量较小');
    const links = Array.from(host.querySelectorAll('a'));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe('https://example.com');
    expect(host.querySelector('strong')?.textContent).toBe('加粗');
    expect(Array.from(host.querySelectorAll('em')).map((e) => e.textContent)).toEqual(['斜体']);
    expect(host.textContent).toContain('2 * 3 * 4');
    expect(host.querySelector('del')?.textContent).toBe('删除');
    expect(host.querySelector('code')?.textContent).toBe('inline_code');
    expect(host.querySelector('.ag-md-table tbody td')?.textContent).toBe('a | b');
  });
});

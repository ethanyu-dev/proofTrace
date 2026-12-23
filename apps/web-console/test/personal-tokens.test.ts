// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser, UserApiTokenRecord } from '@prooftrace/protocol';
import { PersonalTokensView } from '../src/PersonalTokensView';
import { consoleApi } from '../src/api';

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('PersonalTokensView token name validation and creation', () => {
  let container: HTMLDivElement;
  let root: Root;

  const sampleUser: CurrentUser = {
    id: 'u_1',
    name: 'Tester',
    avatar_url: '',
    role: 'member',
    provider: 'feishu',
    csrf: 'csrf_test',
  };

  const existingToken: UserApiTokenRecord = {
    id: 'tok_1',
    user_id: 'u_1',
    name: 'dada_cli',
    prefix: 'pt_pat_9ZlnAe_',
    scopes: ['read'],
    last_used_at: '2026-12-22T05:52:00.000Z',
    expires_at: '2027-03-22T05:52:00.000Z',
    revoked_at: null,
    created_at: '2026-12-22T05:00:00.000Z',
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderTokensView(): Promise<void> {
    await act(async () => {
      root.render(
        createElement(PersonalTokensView, {
          currentUser: sampleUser,
          authRequired: true,
        })
      );
    });
  }

  it('shows an inline error and focuses the input when submitting with an empty or whitespace-only name', async () => {
    vi.spyOn(consoleApi, 'listTokens').mockResolvedValue({
      tokens: [existingToken],
      auth_required: true,
    });
    const createSpy = vi.spyOn(consoleApi, 'createToken');

    await renderTokensView();

    const label = container.querySelector('label[for="personal-token-name"]');
    const input = container.querySelector('#personal-token-name') as HTMLInputElement;
    const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(label?.textContent).toContain('令牌名称');
    expect(input).not.toBeNull();
    expect(submitBtn).not.toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(container.querySelector('#personal-token-name-error')).toBeNull();

    // Submit empty
    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).not.toHaveBeenCalled();
    const errorEl = container.querySelector('#personal-token-name-error');
    expect(errorEl).not.toBeNull();
    expect(errorEl?.getAttribute('role')).toBe('alert');
    expect(errorEl?.textContent).toContain('请输入令牌名称');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('personal-token-name-error');
    expect(input.className).toContain('v-input-invalid');
    expect(document.activeElement).toBe(input);

    // Typing clears the validation error
    await act(async () => {
      setNativeInputValue(input, '   ');
    });
    expect(container.querySelector('#personal-token-name-error')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');

    // Submitting whitespace-only triggers the error again
    await act(async () => {
      submitBtn.click();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(container.querySelector('#personal-token-name-error')?.textContent).toContain(
      '请输入令牌名称'
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('creates a token with trimmed name and clears validation state on success', async () => {
    const createdToken: UserApiTokenRecord = {
      id: 'tok_2',
      user_id: 'u_1',
      name: 'Cursor MCP',
      prefix: 'pt_pat_abcdefg',
      scopes: ['read', 'write'],
      last_used_at: null,
      expires_at: '2027-03-23T08:00:00.000Z',
      revoked_at: null,
      created_at: '2026-12-23T08:00:00.000Z',
    };

    vi.spyOn(consoleApi, 'listTokens')
      .mockResolvedValueOnce({ tokens: [existingToken], auth_required: true })
      .mockResolvedValueOnce({ tokens: [existingToken, createdToken], auth_required: true });
    const createSpy = vi.spyOn(consoleApi, 'createToken').mockResolvedValue({
      token: createdToken,
      plaintext_token: 'pt_pat_secret_plaintext_123456',
    });

    await renderTokensView();

    const input = container.querySelector('#personal-token-name') as HTMLInputElement;
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement;

    // Trigger error first
    await act(async () => {
      submitBtn.click();
    });
    expect(container.querySelector('#personal-token-name-error')).not.toBeNull();

    // Fill valid name and enable write scope
    await act(async () => {
      setNativeInputValue(input, '  Cursor MCP  ');
      checkbox.click();
    });
    expect(container.querySelector('#personal-token-name-error')).toBeNull();

    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      name: 'Cursor MCP',
      scopes: ['read', 'write'],
      expires_in_days: 90,
    });
    expect(input.value).toBe('');
    expect(container.textContent).toContain('pt_pat_secret_plaintext_123456');
  });

  it('surfaces API errors on create and revoke without leaving the form stuck', async () => {
    vi.spyOn(consoleApi, 'listTokens').mockResolvedValue({
      tokens: [existingToken],
      auth_required: true,
    });
    vi.spyOn(consoleApi, 'createToken').mockRejectedValue(new Error('服务暂时不可用'));
    vi.spyOn(consoleApi, 'revokeToken').mockRejectedValue(new Error('撤销请求失败'));

    await renderTokensView();

    const input = container.querySelector('#personal-token-name') as HTMLInputElement;
    const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(input, 'CI Token');
    });
    await act(async () => {
      submitBtn.click();
    });

    expect(submitBtn.disabled).toBe(false);
    expect(container.querySelector('.v-callout-error')?.textContent).toContain('服务暂时不可用');

    const revokeBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '撤销'
    ) as HTMLButtonElement;
    expect(revokeBtn).toBeDefined();

    await act(async () => {
      revokeBtn.click();
    });

    expect(container.querySelector('.v-callout-error')?.textContent).toContain('撤销请求失败');
  });
});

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

  async function openCreateModal(): Promise<HTMLElement> {
    const trigger = container.querySelector(
      '[data-testid="open-create-token-btn"]'
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });
    const modal = container.querySelector('[data-testid="create-token-modal"]') as HTMLElement;
    expect(modal).not.toBeNull();
    return modal;
  }

  it('keeps the create form closed until clicked, validates empty/whitespace name in the modal, and closes on Escape', async () => {
    vi.spyOn(consoleApi, 'listTokens').mockResolvedValue({
      tokens: [existingToken],
      auth_required: true,
    });
    const createSpy = vi.spyOn(consoleApi, 'createToken');

    await renderTokensView();

    // Form is not shown inline by default
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();
    expect(container.querySelector('#personal-token-name')).toBeNull();

    const modal = await openCreateModal();

    const label = modal.querySelector('label[for="personal-token-name"]');
    const input = modal.querySelector('#personal-token-name') as HTMLInputElement;
    const submitBtn = modal.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(label?.textContent).toContain('令牌名称');
    expect(input).not.toBeNull();
    expect(submitBtn).not.toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(modal.querySelector('#personal-token-name-error')).toBeNull();

    // Submit empty
    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).not.toHaveBeenCalled();
    const errorEl = modal.querySelector('#personal-token-name-error');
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
    expect(modal.querySelector('#personal-token-name-error')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');

    // Submitting whitespace-only triggers the error again
    await act(async () => {
      submitBtn.click();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(modal.querySelector('#personal-token-name-error')?.textContent).toContain(
      '请输入令牌名称'
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');

    // Escape closes the modal cleanly
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();
  });

  it('creates a token via modal, closes the modal, and displays the fresh MCP config callout', async () => {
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

    const modal = await openCreateModal();
    const input = modal.querySelector('#personal-token-name') as HTMLInputElement;
    const checkbox = modal.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const submitBtn = modal.querySelector('button[type="submit"]') as HTMLButtonElement;

    // Trigger error first
    await act(async () => {
      submitBtn.click();
    });
    expect(modal.querySelector('#personal-token-name-error')).not.toBeNull();

    // Fill valid name and enable write scope
    await act(async () => {
      setNativeInputValue(input, '  Cursor MCP  ');
      checkbox.click();
    });
    expect(modal.querySelector('#personal-token-name-error')).toBeNull();

    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      name: 'Cursor MCP',
      scopes: ['read', 'write'],
      expires_in_days: 90,
    });
    // Modal closes and fresh plaintext token callout appears on the page
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="fresh-token-callout"]')?.textContent).toContain(
      'pt_pat_secret_plaintext_123456'
    );

    // Reopening modal starts with a clean form
    const reopened = await openCreateModal();
    expect((reopened.querySelector('#personal-token-name') as HTMLInputElement).value).toBe('');
  });

  it('surfaces API errors on create (inside modal) and revoke (on page) without leaving controls stuck', async () => {
    vi.spyOn(consoleApi, 'listTokens').mockResolvedValue({
      tokens: [existingToken],
      auth_required: true,
    });
    vi.spyOn(consoleApi, 'createToken').mockRejectedValue(new Error('服务暂时不可用'));
    vi.spyOn(consoleApi, 'revokeToken').mockRejectedValue(new Error('撤销请求失败'));

    await renderTokensView();

    const modal = await openCreateModal();
    const input = modal.querySelector('#personal-token-name') as HTMLInputElement;
    const submitBtn = modal.querySelector('button[type="submit"]') as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(input, 'CI Token');
    });
    await act(async () => {
      submitBtn.click();
    });

    expect(submitBtn.disabled).toBe(false);
    expect(modal.querySelector('.v-callout-error')?.textContent).toContain('服务暂时不可用');

    // Close create modal via 取消 button; no stale create error remains on page
    const cancelBtn = Array.from(modal.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '取消'
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();
    expect(container.querySelector('.v-callout-error')).toBeNull();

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

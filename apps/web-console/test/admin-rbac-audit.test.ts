// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdminAuditOverviewResponse,
  AdminUserSummary,
  CurrentUser,
  ProjectConfig,
  UserApiTokenRecord,
} from '@prooftrace/protocol';
import { AdminAuditView } from '../src/AdminAuditView';
import { ConsoleHeader } from '../src/ConsoleHeader';
import { MembersView } from '../src/MembersView';
import { PersonalTokensView } from '../src/PersonalTokensView';
import { ProjectsPanelView } from '../src/ProjectsPanelView';
import { consoleApi } from '../src/api';

function setNativeValue(
  el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string
): void {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Admin RBAC, Members Tab, Audit Center & MCP Token IP Whitelist UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  const adminUser: CurrentUser = {
    id: 'usr_admin',
    name: 'Ethan Admin',
    avatar_url: '',
    role: 'admin',
    provider: 'feishu:cli_test',
    csrf: 'csrf_admin',
  };

  const memberUser: CurrentUser = {
    id: 'usr_member',
    name: 'Alice Member',
    avatar_url: '',
    role: 'member',
    provider: 'feishu:cli_test',
    csrf: 'csrf_member',
  };

  const viewerUser: CurrentUser = {
    id: 'usr_viewer',
    name: 'Bob Viewer',
    avatar_url: '',
    role: 'viewer',
    provider: 'feishu:cli_test',
    csrf: 'csrf_viewer',
  };

  const sampleProjects: ProjectConfig[] = [
    {
      id: 'proj_alpha',
      name: 'Alpha Prod',
      environment: 'prod',
      visibility: 'private',
      owner_user_id: 'usr_member',
      owner_name: 'Alice Member',
      public_api_key: 'pk_live_alpha_123456',
      allowed_origins: ['https://alpha.example.com'],
      replay_mode: 'sample',
      replay_sample_rate: 0.2,
      rate_limit_qps: 1000,
      retention_days: 90,
      created_at: '2026-12-01T00:00:00.000Z',
      effective_role: 'owner',
    },
  ];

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

  it('shows 成员 and 审计中心 workspace tabs exclusively for admin users', async () => {
    const renderHeader = async (user: CurrentUser) => {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            { initialEntries: ['/projects'] },
            createElement(ConsoleHeader, {
              scope: 'workspace',
              activeTab: 'projects',
              projects: sampleProjects,
              activeProject: null,
              sessionsCount: 0,
              currentUser: user,
              authRequired: true,
              canCreateProject: user.role !== 'viewer',
              themeState: { theme: 'dark', resolvedTheme: 'dark', setTheme: vi.fn() },
              onSelectProject: vi.fn(),
              onOpenProjectsPanel: vi.fn(),
              onCreateProject: vi.fn(),
              onPreloadProjectTab: vi.fn(),
              onLogout: vi.fn(),
            })
          )
        );
      });
    };

    await renderHeader(adminUser);
    const adminTabs = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="工作台导航"] a')
    ).map((a) => a.dataset.testid);
    expect(adminTabs).toEqual(['tab-projects', 'tab-members', 'tab-tokens', 'tab-audit', 'tab-guide']);

    await renderHeader(memberUser);
    const memberTabs = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="工作台导航"] a')
    ).map((a) => a.dataset.testid);
    expect(memberTabs).toEqual(['tab-projects', 'tab-tokens', 'tab-guide']);

    await renderHeader(viewerUser);
    const viewerTabs = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="工作台导航"] a')
    ).map((a) => a.dataset.testid);
    expect(viewerTabs).toEqual(['tab-projects', 'tab-tokens', 'tab-guide']);
  });

  it('hides project creation button for viewer role and shows it for member/admin', async () => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects'] },
          createElement(ProjectsPanelView, {
            projects: sampleProjects,
            lastProjectId: '',
            projectsLoaded: true,
            canCreateProject: false,
            currentUser: viewerUser,
            onProjectsChanged: async () => {},
          })
        )
      );
    });
    expect(container.querySelector('[data-testid="open-create-project-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="viewer-no-create-badge"]')).not.toBeNull();

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/projects'] },
          createElement(ProjectsPanelView, {
            projects: sampleProjects,
            lastProjectId: '',
            projectsLoaded: true,
            canCreateProject: true,
            currentUser: memberUser,
            onProjectsChanged: async () => {},
          })
        )
      );
    });
    expect(container.querySelector('[data-testid="open-create-project-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="viewer-no-create-badge"]')).toBeNull();
  });

  it('blocks non-admin on MembersView and allows admin to change roles and create workspace invites', async () => {
    await act(async () => {
      root.render(
        createElement(MembersView, {
          currentUser: memberUser,
          authRequired: true,
        })
      );
    });
    expect(container.querySelector('[data-testid="members-forbidden"]')).not.toBeNull();

    const users: AdminUserSummary[] = [
      {
        id: 'usr_admin',
        provider: 'feishu:cli_test',
        subject: 'ou_admin',
        tenant_key: 'ten_1',
        name: 'Ethan Admin',
        avatar_url: '',
        role: 'admin',
        enabled: true,
        last_login_at: '2026-12-28T06:00:00.000Z',
        created_at: '2026-12-01T00:00:00.000Z',
        owned_project_count: 1,
        member_project_count: 0,
        active_token_count: 1,
      },
      {
        id: 'usr_viewer',
        provider: 'feishu:cli_test',
        subject: 'ou_bob',
        tenant_key: 'ten_1',
        name: 'Bob Viewer',
        avatar_url: '',
        role: 'viewer',
        enabled: true,
        last_login_at: '2026-12-28T05:00:00.000Z',
        created_at: '2026-12-10T00:00:00.000Z',
        owned_project_count: 0,
        member_project_count: 1,
        active_token_count: 0,
      },
    ];

    vi.spyOn(consoleApi, 'listAdminUsers').mockResolvedValue({ users });
    vi.spyOn(consoleApi, 'listAdminInvites').mockResolvedValue({ invites: [] });
    const roleSpy = vi
      .spyOn(consoleApi, 'updateAdminUserRole')
      .mockResolvedValue({ user: { ...users[1], role: 'member' } });
    const inviteSpy = vi.spyOn(consoleApi, 'createAdminInvite').mockResolvedValue({
      invite: {
        id: 'winv_1',
        role: 'member',
        note: 'New hire',
        created_by: 'usr_admin',
        created_by_name: 'Ethan Admin',
        max_uses: 5,
        use_count: 0,
        expires_at: '2026-12-31T00:00:00.000Z',
        revoked_at: null,
        created_at: '2026-12-28T06:00:00.000Z',
      },
      invite_token: 'winv_secret_token',
      invite_url: 'https://prooftrace.dev/?ws_invite=winv_secret_token',
    });

    await act(async () => {
      root.render(
        createElement(MembersView, {
          currentUser: adminUser,
          authRequired: true,
        })
      );
    });

    // Self role dropdown is disabled, Bob's role dropdown can upgrade Bob to member
    const selfSelect = container.querySelector(
      '[data-testid="member-role-select-usr_admin"]'
    ) as HTMLSelectElement;
    const bobSelect = container.querySelector(
      '[data-testid="member-role-select-usr_viewer"]'
    ) as HTMLSelectElement;
    expect(selfSelect.disabled).toBe(true);
    expect(bobSelect.disabled).toBe(false);

    await act(async () => {
      setNativeValue(bobSelect, 'member');
    });
    expect(roleSpy).toHaveBeenCalledWith('usr_viewer', 'member');

    // Create workspace invite link
    const noteInput = container.querySelector('#ws-invite-note') as HTMLInputElement;
    await act(async () => {
      setNativeValue(noteInput, 'New hire');
    });
    const inviteBtn = container.querySelector(
      '[data-testid="create-workspace-invite-btn"]'
    ) as HTMLButtonElement;
    await act(async () => {
      inviteBtn.click();
    });
    expect(inviteSpy).toHaveBeenCalledWith({
      role: 'member',
      note: 'New hire',
      expires_in_hours: 72,
      max_uses: 5,
    });
    expect(container.querySelector('[data-testid="fresh-workspace-invite"]')?.textContent).toContain(
      'https://prooftrace.dev/?ws_invite=winv_secret_token'
    );
  });

  it('blocks non-admin on AdminAuditView and displays requesting IPs & sub-tabs for admin', async () => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/audit'] },
          createElement(AdminAuditView, {
            currentUser: viewerUser,
            authRequired: true,
            projects: sampleProjects,
          })
        )
      );
    });
    expect(container.querySelector('[data-testid="audit-forbidden"]')).not.toBeNull();

    const mockOverview: AdminAuditOverviewResponse = {
      from_ts: '2026-12-21T00:00:00.000Z',
      to_ts: '2026-12-28T07:00:00.000Z',
      hours: 168,
      project_id: null,
      summary: {
        total_requests: 12,
        mcp_requests: 7,
        api_requests: 4,
        auth_requests: 1,
        admin_requests: 0,
        denied_requests: 2,
        error_requests: 0,
        unique_ips: 2,
        unique_actors: 2,
        unique_tokens: 1,
        unique_projects: 1,
      },
      by_ip: [
        {
          client_ip: '203.0.113.10',
          request_count: 10,
          mcp_count: 7,
          api_count: 3,
          auth_count: 0,
          denied_count: 1,
          projects: ['proj_alpha'],
          actors: ['Alice Member'],
          token_names: ['Cursor MCP'],
          first_seen_at: '2026-12-27T00:00:00.000Z',
          last_seen_at: '2026-12-28T06:50:00.000Z',
        },
      ],
      by_project: [
        {
          project_id: 'proj_alpha',
          project_name: 'Alpha Prod',
          request_count: 10,
          mcp_count: 7,
          unique_ips: 2,
          denied_count: 1,
          last_seen_at: '2026-12-28T06:50:00.000Z',
        },
      ],
      by_token: [],
      logs: [],
    };
    vi.spyOn(consoleApi, 'getAdminAuditOverview').mockResolvedValue(mockOverview);
    vi.spyOn(consoleApi, 'listAdminTokens').mockResolvedValue({ tokens: [] });
    vi.spyOn(consoleApi, 'listAdminControlPlaneAuditLogs').mockResolvedValue({ logs: [] });
    vi.spyOn(consoleApi, 'getAdminOpsHealth').mockResolvedValue({
      status: 'ok',
      alerts: [],
      alert_count: 0,
      webhook_configured: true,
      runtime: {
        uptimeSeconds: 7320,
        rssBytes: 256 * 1024 * 1024,
        heapUsedBytes: 96 * 1024 * 1024,
        heapTotalBytes: 128 * 1024 * 1024,
        eventLoopLagP99Ms: 12.4,
        eventLoopLagMaxMs: 25.0,
      },
      dependencies: {
        postgres: { ok: true, latency_ms: 4 },
        clickhouse: { ok: true, latency_ms: 8 },
      },
      timestamp: '2026-12-28T07:00:00.000Z',
    });

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/audit'] },
          createElement(AdminAuditView, {
            currentUser: adminUser,
            authRequired: true,
            projects: sampleProjects,
          })
        )
      );
    });

    const byIpCard = container.querySelector('[data-testid="audit-by-ip-card"]');
    expect(byIpCard?.textContent).toContain('203.0.113.10');
    expect(byIpCard?.textContent).toContain('Alpha Prod');
    expect(byIpCard?.textContent).toContain('Cursor MCP');

    // Switch to tokens governance sub-tab
    const tokensTab = container.querySelector(
      '[data-testid="audit-subtab-tokens"]'
    ) as HTMLButtonElement;
    await act(async () => {
      tokensTab.click();
    });
    expect(container.querySelector('[data-testid="audit-tokens-card"]')).not.toBeNull();

    // Switch to ops health sub-tab and verify real NodeRuntimeSnapshot & dependency formatting
    const opsTab = container.querySelector('[data-testid="audit-subtab-ops"]') as HTMLButtonElement;
    await act(async () => {
      opsTab.click();
    });
    const opsCard = container.querySelector('[data-testid="audit-ops-card"]');
    expect(opsCard?.textContent).toContain('256 MB');
    expect(opsCard?.textContent).toContain('Heap 96 / 128 MB');
    expect(opsCard?.textContent).toContain('2h 2m');
    expect(opsCard?.textContent).toContain('12.4ms');
    expect(opsCard?.textContent).toContain('postgres');
  });

  it('validates IP/CIDR whitelist on PersonalTokensView, fills current IP, and updates token allowlist', async () => {
    const existingTok: UserApiTokenRecord = {
      id: 'tok_ip_1',
      user_id: 'usr_admin',
      name: 'Office MCP',
      prefix: 'pt_pat_office1',
      scopes: ['read'],
      allowed_ips: ['203.0.113.10'],
      allowed_project_ids: [],
      last_used_ip: '203.0.113.10',
      created_at: '2026-12-20T00:00:00.000Z',
      last_used_at: '2026-12-28T01:00:00.000Z',
      expires_at: null,
      revoked_at: null,
    };

    vi.spyOn(consoleApi, 'listTokens').mockResolvedValue({
      tokens: [existingTok],
      auth_required: true,
      client_ip: '198.51.100.42',
    });
    const createSpy = vi.spyOn(consoleApi, 'createToken').mockResolvedValue({
      token: { ...existingTok, id: 'tok_ip_2', name: 'VPN MCP', allowed_ips: ['198.51.100.42', '10.0.0.0/8'] },
      plaintext_token: 'pt_pat_new_ip_token',
    });
    const updateSpy = vi.spyOn(consoleApi, 'updateToken').mockResolvedValue({
      token: { ...existingTok, allowed_ips: ['203.0.113.10', '198.51.100.42'] },
    });

    await act(async () => {
      root.render(
        createElement(PersonalTokensView, {
          currentUser: adminUser,
          authRequired: true,
          projects: sampleProjects,
        })
      );
    });

    // Create form is hidden behind modal until trigger button is clicked
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();
    const openCreateBtn = container.querySelector(
      '[data-testid="open-create-token-btn"]'
    ) as HTMLButtonElement;
    await act(async () => {
      openCreateBtn.click();
    });
    const createModal = container.querySelector('[data-testid="create-token-modal"]')!;
    expect(createModal).not.toBeNull();

    const nameInput = createModal.querySelector('#personal-token-name') as HTMLInputElement;
    const ipTextarea = createModal.querySelector('#personal-token-allowed-ips') as HTMLTextAreaElement;
    const submitBtn = createModal.querySelector('button[type="submit"]') as HTMLButtonElement;

    // Invalid IP shows error and blocks submit
    await act(async () => {
      setNativeValue(nameInput, 'VPN MCP');
      setNativeValue(ipTextarea, '999.999.1.1');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(createModal.querySelector('[data-testid="personal-token-ip-error"]')?.textContent).toContain(
      '999.999.1.1'
    );

    // Use "填入当前 IP" button + valid CIDR
    await act(async () => {
      setNativeValue(ipTextarea, '10.0.0.0/8');
    });
    const fillIpBtn = createModal.querySelector('[data-testid="fill-current-ip-btn"]') as HTMLButtonElement;
    await act(async () => {
      fillIpBtn.click();
    });
    expect(ipTextarea.value).toContain('198.51.100.42');

    await act(async () => {
      submitBtn.click();
    });
    expect(createSpy).toHaveBeenCalledWith({
      name: 'VPN MCP',
      scopes: ['read'],
      expires_in_days: 90,
      allowed_ips: ['10.0.0.0/8', '198.51.100.42'],
    });
    expect(container.querySelector('[data-testid="create-token-modal"]')).toBeNull();

    // Open edit whitelist modal for existing token and save
    const editBtn = container.querySelector('[data-testid="edit-token-btn-tok_ip_1"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    const modal = container.querySelector('[data-testid="edit-token-modal"]')!;
    expect(modal).not.toBeNull();
    const editIps = modal.querySelector('#edit-token-ips') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(editIps, '203.0.113.10\n198.51.100.42');
    });
    const editForm = modal.querySelector('form') as HTMLFormElement;
    await act(async () => {
      editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(updateSpy).toHaveBeenCalledWith('tok_ip_1', {
      name: 'Office MCP',
      allowed_ips: ['203.0.113.10', '198.51.100.42'],
      allowed_project_ids: [],
    });
  });
});

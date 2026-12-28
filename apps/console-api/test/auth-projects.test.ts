import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStorageFromEnv, type StorageRuntime } from '@prooftrace/storage';
import { createIngestGatewayApp } from '@prooftrace/ingest-gateway';
import { createConsoleApiApp } from '../src/app.js';
import { AuthService, parseAuthOptionsFromEnv } from '../src/auth.js';
import { StructuredLogger } from '@prooftrace/storage';

function extractCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const list =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  for (const raw of list) {
    const first = raw.split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) {
      out[first.slice(0, idx).trim()] = first.slice(idx + 1).trim();
    }
  }
  return out;
}

describe('@prooftrace/console-api Feishu SSO, user projects, invites, and scoped MCP tokens', () => {
  let tmpDir: string;
  let storage: StorageRuntime;
  let app: Hono;

  const feishuCodeUsers: Record<
    string,
    { open_id: string; union_id: string; tenant_key: string; name: string }
  > = {
    code_alice: {
      open_id: 'ou_alice',
      union_id: 'on_alice',
      tenant_key: 'tenant_acme',
      name: 'Alice Ops',
    },
    code_bob: {
      open_id: 'ou_bob',
      union_id: 'on_bob',
      tenant_key: 'tenant_acme',
      name: 'Bob Dev',
    },
    code_charlie_admin: {
      open_id: 'ou_charlie',
      union_id: 'on_charlie',
      tenant_key: 'tenant_acme',
      name: 'Charlie Admin',
    },
    code_outsider: {
      open_id: 'ou_evil',
      union_id: 'on_evil',
      tenant_key: 'tenant_other',
      name: 'Outsider',
    },
  };

  async function feishuLogin(code: string, returnTo = '/') {
    const startRes = await app.request(
      `http://console.test/api/auth/feishu?returnTo=${encodeURIComponent(returnTo)}`
    );
    expect(startRes.status).toBe(302);
    const loginCookies = extractCookies(startRes);
    const redirectLoc = new URL(startRes.headers.get('location')!);
    const state = redirectLoc.searchParams.get('state')!;
    expect(redirectLoc.origin).toBe('https://accounts.feishu.cn');

    const cbRes = await app.request(
      `http://console.test/api/auth/feishu/callback?code=${code}&state=${state}`,
      {
        headers: { cookie: `pt_login=${loginCookies.pt_login}` },
      }
    );
    expect(cbRes.status).toBe(302);
    const sessionCookies = extractCookies(cbRes);
    const location = cbRes.headers.get('location') || '';
    if (!sessionCookies.pt_session) {
      return { sessionCookie: '', csrf: '', userId: '', location, state, loginCookie: loginCookies.pt_login };
    }

    const meRes = await app.request('http://console.test/api/auth/me', {
      headers: { cookie: `pt_session=${sessionCookies.pt_session}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { user: { id: string; csrf: string; role: string } };
    return {
      sessionCookie: `pt_session=${sessionCookies.pt_session}`,
      csrf: meJson.user.csrf,
      userId: meJson.user.id,
      role: meJson.user.role,
      location,
      state,
      loginCookie: loginCookies.pt_login,
    };
  }

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prooftrace-auth-test-'));
    storage = await createStorageFromEnv({
      STORAGE_DRIVER: 'sqlite',
      BLOB_DRIVER: 'local',
      QUEUE_DRIVER: 'direct',
      LOCAL_DATA_DIR: tmpDir,
      SQLITE_PATH: ':memory:',
    });

    const mockFetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/authen/v2/oauth/token')) {
        const body = JSON.parse(String(init?.body || '{}')) as { code?: string };
        return new Response(
          JSON.stringify({ code: 0, access_token: `at_${body.code || 'unknown'}` }),
          { status: 200 }
        );
      }
      if (url.includes('/authen/v1/user_info')) {
        const authHdr = new Headers(init?.headers).get('authorization') || '';
        const code = authHdr.replace(/^Bearer at_/, '');
        const user = feishuCodeUsers[code];
        if (!user) {
          return new Response(JSON.stringify({ code: 4001, msg: 'invalid token' }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: user }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const gateway = createIngestGatewayApp({ storage, disableRateLimit: true });
    const consoleApp = createConsoleApiApp({
      storage,
      onProjectMutated: gateway.invalidateProjectCache,
      auth: {
        feishuSso: {
          appId: 'cli_test_app',
          appSecret: 'sec_test_secret',
          tenantKey: 'tenant_acme',
          adminOpenIds: ['on_charlie'],
        },
        localAdminToken: 'local_dev_secret_123',
        publicUrl: 'http://console.test',
        trustProxy: true,
        fetcher: mockFetcher,
      },
    });

    app = new Hono();
    app.route('/', gateway.app);
    app.route('/', consoleApp);
  });

  afterAll(async () => {
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces Feishu tenant isolation, CSRF, private/team project ownership, key rotation, invites, and scoped MCP PATs', async () => {
    // 1. Unauthenticated access is blocked on /api/projects and /mcp, public on /api/auth/config
    const cfgRes = await app.request('http://console.test/api/auth/config');
    expect(await cfgRes.json()).toEqual({ auth_required: true, feishu: true, local: true });
    expect((await app.request('http://console.test/api/projects')).status).toBe(401);
    expect(
      (
        await app.request('http://console.test/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
      ).status
    ).toBe(401);

    // 2. Outsider from another Feishu tenant is rejected
    const outsider = await feishuLogin('code_outsider');
    expect(outsider.sessionCookie).toBe('');
    expect(outsider.location).toBe('/login?auth_error=login_failed');

    // 3. Enterprise Feishu logins succeed (Alice=viewer default, Bob=viewer default, Charlie=admin via union_id)
    const alice = await feishuLogin('code_alice', '/?invite=pending_check');
    expect(alice.role).toBe('viewer');
    expect(alice.location).toBe('/?invite=pending_check');

    // Replaying Alice's state must fail
    const replayRes = await app.request(
      `http://console.test/api/auth/feishu/callback?code=code_alice&state=${alice.state}`,
      { headers: { cookie: `pt_login=${alice.loginCookie}` } }
    );
    expect(replayRes.headers.get('location')).toBe('/login?auth_error=login_failed');

    const bob = await feishuLogin('code_bob');
    const charlie = await feishuLogin('code_charlie_admin');
    expect(bob.role).toBe('viewer');
    expect(charlie.role).toBe('admin');

    // 3b. Viewer cannot create projects; non-admin cannot access /api/admin/*
    const viewerCreateBlocked = await app.request('http://console.test/api/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({ name: 'Viewer Cannot Create' }),
    });
    expect(viewerCreateBlocked.status).toBe(403);
    expect(((await viewerCreateBlocked.json()) as { code?: string }).code).toBe(
      'PROJECT_CREATE_FORBIDDEN'
    );

    expect(
      (
        await app.request('http://console.test/api/admin/users', {
          headers: { cookie: alice.sessionCookie },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await app.request('http://console.test/api/admin/audit/overview', {
          headers: { cookie: alice.sessionCookie },
        })
      ).status
    ).toBe(403);

    // 3c. Admin Charlie issues workspace invite (role=member, max_uses=1) -> Alice redeems & becomes member
    const wsInvCreateRes = await app.request('http://console.test/api/admin/invites', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
        'x-forwarded-for': '198.51.100.1',
      },
      body: JSON.stringify({ role: 'member', max_uses: 1, expires_in_hours: 24, note: 'Frontend team' }),
    });
    expect(wsInvCreateRes.status).toBe(201);
    const { invite_token: wsInvToken, invite_url: wsInvUrl } = (await wsInvCreateRes.json()) as {
      invite_token: string;
      invite_url: string;
    };
    expect(wsInvUrl).toContain(`/?ws_invite=${encodeURIComponent(wsInvToken)}`);

    // Admin Charlie opening own lower-role workspace invite does NOT downgrade Charlie or burn use_count
    const adminWsRedeem = await app.request('http://console.test/api/workspace-invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
      },
      body: JSON.stringify({ token: wsInvToken }),
    });
    expect(adminWsRedeem.status).toBe(200);
    const adminWsJson = (await adminWsRedeem.json()) as { role: string; upgraded: boolean };
    expect(adminWsJson.role).toBe('admin');
    expect(adminWsJson.upgraded).toBe(false);

    // Alice (viewer) redeems workspace invite -> upgraded to member!
    const aliceWsRedeem = await app.request('http://console.test/api/workspace-invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({ token: wsInvToken }),
    });
    expect(aliceWsRedeem.status).toBe(200);
    const aliceWsJson = (await aliceWsRedeem.json()) as { role: string; upgraded: boolean };
    expect(aliceWsJson.role).toBe('member');
    expect(aliceWsJson.upgraded).toBe(true);

    // Bob attempting to redeem exhausted max_uses=1 workspace invite fails
    const bobWsExhausted = await app.request('http://console.test/api/workspace-invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: bob.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': bob.csrf,
      },
      body: JSON.stringify({ token: wsInvToken }),
    });
    expect(bobWsExhausted.status).toBe(404);

    // 4. CSRF check blocks mutating cookie request without X-CSRF-Token
    const noCsrfRes = await app.request('http://console.test/api/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
      },
      body: JSON.stringify({ name: 'Should Fail' }),
    });
    expect(noCsrfRes.status).toBe(403);

    // 5. Alice (member) creates prod project (pk_live_*) & test project (pk_test_*); all projects are strictly private
    const prodRes = await app.request('http://console.test/api/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({
        name: 'admin-cloudplatform (prod)',
        environment: 'prod',
        visibility: 'private',
        allowed_origins: ['https://console.novita.ai'],
      }),
    });
    expect(prodRes.status).toBe(201);
    const prodProj = ((await prodRes.json()) as { project: { id: string; public_api_key: string; visibility: string } }).project;
    expect(prodProj.public_api_key.startsWith('pk_live_')).toBe(true);
    expect(prodProj.visibility).toBe('private');

    const testRes = await app.request('http://console.test/api/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({
        name: 'admin-cloudplatform (test)',
        environment: 'test',
        visibility: 'team',
      }),
    });
    expect(testRes.status).toBe(201);
    const testProj = ((await testRes.json()) as { project: { id: string; public_api_key: string; visibility: string } }).project;
    expect(testProj.public_api_key.startsWith('pk_test_')).toBe(true);
    expect(testProj.visibility).toBe('private');

    // 6. Uninvited Bob sees NEITHER of Alice's projects (team visibility removed); Admin Charlie sees ALL projects
    const bobListRes = await app.request('http://console.test/api/projects', {
      headers: { cookie: bob.sessionCookie },
    });
    const bobProjects = ((await bobListRes.json()) as {
      projects: Array<{ id: string; public_api_key: string; effective_role: string }>;
    }).projects;
    expect(bobProjects.some((p) => p.id === prodProj.id)).toBe(false);
    expect(bobProjects.some((p) => p.id === testProj.id)).toBe(false);

    // Bob cannot query Alice's private prod or test project directly
    expect(
      (
        await app.request(`http://console.test/api/overview?projectId=${prodProj.id}`, {
          headers: { cookie: bob.sessionCookie },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await app.request(`http://console.test/api/overview?projectId=${testProj.id}`, {
          headers: { cookie: bob.sessionCookie },
        })
      ).status
    ).toBe(403);

    // 7. Rotate ingest key immediately invalidates old key on /v1/e
    const ingestBefore = await app.request('http://console.test/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://console.novita.ai' },
      body: JSON.stringify({
        api_key: prodProj.public_api_key,
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_k1', session_id: 'sess_k1', tab_id: 't1' },
        events: [
          {
            event_id: '0193ce92-0300-7000-b001-000000000001',
            seq_id: 1,
            event_type: '$pageview',
            event_name: '$pageview',
            client_ts: Date.now(),
            url: 'https://console.novita.ai/llm/product',
          },
        ],
      }),
    });
    expect(ingestBefore.status).toBe(202);

    const rotRes = await app.request(`http://console.test/api/projects/${prodProj.id}/rotate-key`, {
      method: 'POST',
      headers: {
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
    });
    expect(rotRes.status).toBe(200);
    const newProdKey = ((await rotRes.json()) as { project: { public_api_key: string } }).project
      .public_api_key;
    expect(newProdKey).not.toBe(prodProj.public_api_key);

    const ingestOldKey = await app.request('http://console.test/v1/e', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://console.novita.ai' },
      body: JSON.stringify({
        api_key: prodProj.public_api_key,
        sent_at: Date.now(),
        context: { anonymous_id: 'anon_k1', session_id: 'sess_k1', tab_id: 't1' },
        events: [
          {
            event_id: '0193ce92-0300-7000-b001-000000000002',
            seq_id: 2,
            event_type: '$pageview',
            event_name: '$pageview',
            client_ts: Date.now(),
            url: 'https://console.novita.ai/llm/product',
          },
        ],
      }),
    });
    expect(ingestOldKey.status).toBe(401);

    // 8. Shareable Invite Link: Alice invites Bob as viewer (max_uses=1) -> Bob redeems & gains read access!
    const invCreateRes = await app.request(`http://console.test/api/projects/${prodProj.id}/invites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({ role: 'viewer', max_uses: 1, expires_in_hours: 24 }),
    });
    expect(invCreateRes.status).toBe(201);
    const { invite_token, invite_url } = (await invCreateRes.json()) as {
      invite_token: string;
      invite_url: string;
    };
    expect(invite_url).toContain(`/?invite=${encodeURIComponent(invite_token)}`);

    // Project owner opening own invite link must NOT burn use_count or pollute project_members
    const ownerSelfRedeem = await app.request('http://console.test/api/invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: alice.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': alice.csrf,
      },
      body: JSON.stringify({ token: invite_token }),
    });
    expect(ownerSelfRedeem.status).toBe(200);

    const redeemRes = await app.request('http://console.test/api/invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: bob.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': bob.csrf,
      },
      body: JSON.stringify({ token: invite_token }),
    });
    expect(redeemRes.status).toBe(200);
    expect((await redeemRes.json()).role).toBe('viewer');

    // Verify Alice (owner) was not added to project_members
    const membersAfter = (await (
      await app.request(`http://console.test/api/projects/${prodProj.id}/members`, {
        headers: { cookie: alice.sessionCookie },
      })
    ).json()) as { members: Array<{ user_id: string }> };
    expect(membersAfter.members.some((m) => m.user_id === alice.userId)).toBe(false);
    expect(membersAfter.members.some((m) => m.user_id === bob.userId)).toBe(true);

    // Second redemption of max_uses=1 invite must fail
    const redeemAgain = await app.request('http://console.test/api/invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
      },
      body: JSON.stringify({ token: invite_token }),
    });
    expect(redeemAgain.status).toBe(404);

    // Now Bob sees prodProj with masked key, can read it, still cannot edit it
    const bobAfterInvite = ((await (
      await app.request('http://console.test/api/projects', {
        headers: { cookie: bob.sessionCookie },
      })
    ).json()) as { projects: Array<{ id: string; public_api_key: string; effective_role: string }> })
      .projects;
    const bobProdView = bobAfterInvite.find((p) => p.id === prodProj.id)!;
    expect(bobProdView.effective_role).toBe('viewer');
    expect(bobProdView.public_api_key).toContain('••••••');

    expect(
      (
        await app.request(`http://console.test/api/overview?projectId=${prodProj.id}`, {
          headers: { cookie: bob.sessionCookie, 'x-forwarded-for': '203.0.113.55' },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await app.request(`http://console.test/api/projects/${prodProj.id}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            cookie: bob.sessionCookie,
            origin: 'http://console.test',
            'x-csrf-token': bob.csrf,
          },
          body: JSON.stringify({ name: 'Hijacked' }),
        })
      ).status
    ).toBe(403);

    // 9. Personal MCP Bearer Token with IP whitelist & project scope works on POST /mcp & enforces IP/project restrictions
    const patRes = await app.request('http://console.test/api/auth/tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: bob.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': bob.csrf,
      },
      body: JSON.stringify({
        name: 'Bob Agent MCP',
        scopes: ['read'],
        allowed_ips: ['203.0.113.10', '10.20.0.0/16'],
        allowed_project_ids: [prodProj.id],
      }),
    });
    expect(patRes.status).toBe(201);
    const { token: bobTok, plaintext_token: bobPat } = (await patRes.json()) as {
      token: { id: string; allowed_ips: string[]; allowed_project_ids: string[] };
      plaintext_token: string;
    };
    expect(bobPat.startsWith('pt_pat_')).toBe(true);
    expect(bobTok.allowed_ips).toEqual(['203.0.113.10', '10.20.0.0/16']);
    expect(bobTok.allowed_project_ids).toEqual([prodProj.id]);

    // Blocked from non-whitelisted IP (even when attacker spoofs whitelisted IP on the left of XFF or via eo-connecting-ip)
    const mcpIpBlocked = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '203.0.113.10, 198.51.100.7',
        'eo-connecting-ip': '203.0.113.10',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_user_activity_summary',
          arguments: { project_id: prodProj.id, hours: 24 },
        },
      }),
    });
    expect(mcpIpBlocked.status).toBe(403);
    expect(((await mcpIpBlocked.json()) as { code?: string }).code).toBe('TOKEN_IP_FORBIDDEN');

    // Allowed from exact IP and CIDR match
    const mcpOk = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_user_activity_summary',
          arguments: { project_id: prodProj.id, hours: 24 },
        },
      }),
    });
    expect(mcpOk.status).toBe(200);
    expect((await mcpOk.json()).result.isError).toBe(false);

    const mcpCidrOk = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '10.20.8.9',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_semantic_catalog',
          arguments: { project_id: prodProj.id },
        },
      }),
    });
    expect(mcpCidrOk.status).toBe(200);
    expect((await mcpCidrOk.json()).result.isError).toBe(false);

    // Updating token IP allowlist via PATCH immediately allows previously blocked IP
    const patchTokRes = await app.request(`http://console.test/api/auth/tokens/${bobTok.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        cookie: bob.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': bob.csrf,
      },
      body: JSON.stringify({
        allowed_ips: ['203.0.113.10', '10.20.0.0/16', '198.51.100.7'],
      }),
    });
    expect(patchTokRes.status).toBe(200);
    const mcpNowAllowed = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '198.51.100.7',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_user_activity_summary',
          arguments: { project_id: prodProj.id, hours: 24 },
        },
      }),
    });
    expect(mcpNowAllowed.status).toBe(200);
    expect((await mcpNowAllowed.json()).result.isError).toBe(false);

    // Token project scope blocks accessing testProj even if Bob had access
    const mcpProjBlocked = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_user_activity_summary',
          arguments: { project_id: testProj.id, hours: 24 },
        },
      }),
    });
    expect(mcpProjBlocked.status).toBe(200);
    expect((await mcpProjBlocked.json()).result.isError).toBe(true);

    // Read-only PAT cannot create projects or redeem invites
    const patWriteBlocked = await app.request('http://console.test/api/projects', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({ name: 'Should fail scope' }),
    });
    expect(patWriteBlocked.status).toBe(403);

    const patRedeemBlocked = await app.request('http://console.test/api/invites/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${bobPat}`,
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({ token: invite_token }),
    });
    expect(patRedeemBlocked.status).toBe(403);

    // Untrusted Origin must NEVER get Access-Control-Allow-Credentials or reflected ACAO
    const evilCors = await app.request('http://console.test/api/auth/me', {
      headers: {
        cookie: alice.sessionCookie,
        origin: 'https://evil.example',
      },
    });
    expect(evilCors.headers.get('access-control-allow-origin')).toBeNull();
    expect(evilCors.headers.get('access-control-allow-credentials')).toBeNull();

    // Trusted Origin preflight on /api/* must include PATCH/DELETE/X-CSRF-Token (not hijacked by ingest-gateway)
    const preflightRes = await app.request(`http://console.test/api/projects/${prodProj.id}`, {
      method: 'OPTIONS',
      headers: { origin: 'http://console.test' },
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).toBe('http://console.test');
    expect(preflightRes.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflightRes.headers.get('access-control-allow-methods')).toContain('PATCH');
    expect(preflightRes.headers.get('access-control-allow-headers')).toContain('X-CSRF-Token');

    // Revoking PAT immediately invalidates it
    await app.request(`http://console.test/api/auth/tokens/${bobTok.id}/revoke`, {
      method: 'POST',
      headers: {
        cookie: bob.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': bob.csrf,
      },
    });
    expect(
      (
        await app.request('http://console.test/api/projects', {
          headers: { authorization: `Bearer ${bobPat}` },
        })
      ).status
    ).toBe(401);

    // 10. Admin Charlie sees all projects, manages roles, audits requesting IPs & all tokens, and cannot demote himself
    const charlieList = await app.request('http://console.test/api/projects', {
      headers: { cookie: charlie.sessionCookie },
    });
    const charlieProjects = ((await charlieList.json()) as { projects: Array<{ id: string }> }).projects;
    expect(charlieProjects.some((p) => p.id === prodProj.id)).toBe(true);
    expect(charlieProjects.some((p) => p.id === testProj.id)).toBe(true);

    // Admin Charlie adjusts Bob role viewer -> member -> viewer
    const promoteBob = await app.request(`http://console.test/api/admin/users/${bob.userId}/role`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
      },
      body: JSON.stringify({ role: 'member' }),
    });
    expect(promoteBob.status).toBe(200);
    expect(((await promoteBob.json()) as { user: { role: string } }).user.role).toBe('member');

    const demoteBob = await app.request(`http://console.test/api/admin/users/${bob.userId}/role`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
      },
      body: JSON.stringify({ role: 'viewer' }),
    });
    expect(demoteBob.status).toBe(200);
    expect(((await demoteBob.json()) as { user: { role: string } }).user.role).toBe('viewer');

    // Admin Charlie lists enriched users & workspace-wide tokens
    const adminUsersRes = await app.request('http://console.test/api/admin/users', {
      headers: { cookie: charlie.sessionCookie },
    });
    expect(adminUsersRes.status).toBe(200);
    const adminUsersJson = (await adminUsersRes.json()) as {
      users: Array<{ id: string; role: string; owned_project_count: number }>;
    };
    expect(adminUsersJson.users.find((u) => u.id === alice.userId)?.owned_project_count).toBe(2);

    const adminTokensRes = await app.request('http://console.test/api/admin/tokens', {
      headers: { cookie: charlie.sessionCookie },
    });
    expect(adminTokensRes.status).toBe(200);
    const adminTokensJson = (await adminTokensRes.json()) as {
      tokens: Array<{ id: string; user_name: string; allowed_ips: string[]; last_used_ip: string }>;
    };
    const bobAdminTok = adminTokensJson.tokens.find((t) => t.id === bobTok.id)!;
    expect(bobAdminTok.user_name).toBe('Bob Dev');
    expect(bobAdminTok.allowed_ips).toContain('203.0.113.10');
    expect(bobAdminTok.last_used_ip).toBe('203.0.113.10');

    // Admin Audit Overview for prodProj shows requesting IPs (including MCP calls & IP-whitelist denial)
    const auditProjRes = await app.request(
      `http://console.test/api/admin/audit/overview?projectId=${prodProj.id}&hours=24`,
      { headers: { cookie: charlie.sessionCookie } }
    );
    expect(auditProjRes.status).toBe(200);
    const auditProj = (await auditProjRes.json()) as {
      summary: { mcp_requests: number; unique_ips: number };
      by_ip: Array<{ client_ip: string; mcp_count: number }>;
    };
    expect(auditProj.summary.mcp_requests).toBeGreaterThanOrEqual(3);
    expect(auditProj.by_ip.some((r) => r.client_ip === '203.0.113.10' && r.mcp_count >= 1)).toBe(true);
    expect(auditProj.by_ip.some((r) => r.client_ip === '10.20.8.9' && r.mcp_count >= 1)).toBe(true);
    expect(auditProj.by_ip.some((r) => r.client_ip === '203.0.113.55')).toBe(true);

    // Global Audit Overview captures the TOKEN_IP_FORBIDDEN denied attempt from 198.51.100.7
    const auditDeniedRes = await app.request(
      'http://console.test/api/admin/audit/overview?outcome=denied&hours=24',
      { headers: { cookie: charlie.sessionCookie } }
    );
    expect(auditDeniedRes.status).toBe(200);
    const auditDenied = (await auditDeniedRes.json()) as {
      logs: Array<{ client_ip: string; deny_reason: string; token_id: string }>;
    };
    expect(
      auditDenied.logs.some(
        (l) => l.client_ip === '198.51.100.7' && l.deny_reason === 'TOKEN_IP_FORBIDDEN' && l.token_id === bobTok.id
      )
    ).toBe(true);

    // Control-plane audit log records role changes, workspace invites & token updates
    const cpAuditRes = await app.request('http://console.test/api/admin/audit/control-plane', {
      headers: { cookie: charlie.sessionCookie },
    });
    expect(cpAuditRes.status).toBe(200);
    const cpActions = ((await cpAuditRes.json()) as { logs: Array<{ action: string }> }).logs.map(
      (l) => l.action
    );
    expect(cpActions).toContain('admin.workspace_invite.created');
    expect(cpActions).toContain('workspace_invite.redeemed');
    expect(cpActions).toContain('admin.user.role_updated');
    expect(cpActions).toContain('token.created');
    expect(cpActions).toContain('token.updated');

    const selfDemote = await app.request(`http://console.test/api/admin/users/${charlie.userId}/role`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlie.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlie.csrf,
      },
      body: JSON.stringify({ role: 'member' }),
    });
    expect(selfDemote.status).toBe(400);

    // Non-admin member cannot read /api/admin/ops/health; admin Charlie can
    expect(
      (
        await app.request('http://console.test/api/admin/ops/health', {
          headers: { cookie: alice.sessionCookie },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await app.request('http://console.test/api/admin/ops/health', {
          headers: { cookie: charlie.sessionCookie },
        })
      ).status
    ).toBe(200);
  });

  it('enforces production fail-closed auth, blocks proxy header spoofing, validates MCP batches, and routes stdio logs to stderr', async () => {
    // 1. Production fail-closed auth unless ALLOW_INSECURE_OPEN_AUTH=1; default user role parsing
    expect(() => parseAuthOptionsFromEnv({ NODE_ENV: 'production' })).toThrow(
      /Refusing to start in production without authentication/
    );
    expect(() =>
      parseAuthOptionsFromEnv({ NODE_ENV: 'production', ALLOW_INSECURE_OPEN_AUTH: '1' })
    ).not.toThrow();
    expect(
      parseAuthOptionsFromEnv({
        PROOFTRACE_FEISHU_APP_ID: 'app_1',
        PROOFTRACE_FEISHU_APP_SECRET: 'sec_1',
        PROOFTRACE_FEISHU_TENANT_KEY: 'ten_1',
      }).feishuSso?.defaultUserRole
    ).toBe('viewer');
    expect(
      parseAuthOptionsFromEnv({
        PROOFTRACE_FEISHU_APP_ID: 'app_1',
        PROOFTRACE_FEISHU_APP_SECRET: 'sec_1',
        PROOFTRACE_FEISHU_TENANT_KEY: 'ten_1',
        PROOFTRACE_DEFAULT_USER_ROLE: 'member',
      }).feishuSso?.defaultUserRole
    ).toBe('member');

    // 2. Proxy header spoofing ignored when trustProxy is false
    const untrustedAuth = new AuthService(storage, {
      localAdminToken: 'secret_tok',
      trustProxy: false,
    });
    const fakeReq = new Request('http://internal.console:4000/api/auth/me', {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.attacker.com',
      },
    });
    const mockCtx = {
      req: {
        url: fakeReq.url,
        header: (name: string) => fakeReq.headers.get(name) ?? undefined,
      },
    } as never;
    expect(untrustedAuth.resolvePublicOrigin(mockCtx)).toBe('http://internal.console:4000');

    // 3. MCP invalid request (missing method) & oversized batch return JSON-RPC -32600
    const charlieLogin = await feishuLogin('code_charlie_admin');
    const invalidMcpRes = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlieLogin.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlieLogin.csrf,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99 }),
    });
    expect(invalidMcpRes.status).toBe(200);
    const invalidMcpJson = (await invalidMcpRes.json()) as { error?: { code: number } };
    expect(invalidMcpJson.error?.code).toBe(-32600);

    const bigBatchRes = await app.request('http://console.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: charlieLogin.sessionCookie,
        origin: 'http://console.test',
        'x-csrf-token': charlieLogin.csrf,
      },
      body: JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))),
    });
    expect(bigBatchRes.status).toBe(400);

    // 4. StructuredLogger stderrOnly keeps stdout pristine for MCP stdio framing
    const stdoutWrites: string[] = [];
    const stderrWrites: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutWrites.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const stdioLogger = new StructuredLogger({
        service: 'mcp-stdio-test',
        level: 'info',
        stderrOnly: true,
      });
      stdioLogger.info('stdio must stay clean');
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
    expect(stdoutWrites.length).toBe(0);
    expect(stderrWrites.some((l) => l.includes('stdio must stay clean'))).toBe(true);
  });
});

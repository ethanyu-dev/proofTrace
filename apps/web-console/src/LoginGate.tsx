import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { KeyRound, LogIn, ShieldCheck } from 'lucide-react';
import type { AuthConfig, CurrentUser } from '@prooftrace/protocol';
import { BrandLogo } from './BrandLogo';
import { AmbientBackdrop } from './AmbientBackdrop';
import { consoleApi, setApiCsrfToken } from './api';
import { extractInviteTokenFromPath, ROUTES, sanitizeLoginNext } from './routes';
import { ThemeSwitcher, type useTheme } from './ThemeSwitcher';

interface LoginGateProps {
  authConfig: AuthConfig;
  themeState?: ReturnType<typeof useTheme>;
  onAuthenticated: (user: CurrentUser, nextPath: string) => void;
}

export const LoginGate: React.FC<LoginGateProps> = ({
  authConfig,
  themeState,
  onAuthenticated,
}) => {
  const [searchParams] = useSearchParams();
  const safeNext = sanitizeLoginNext(searchParams.get('next'));
  const targetPath = safeNext || ROUTES.projects;
  const authError = searchParams.get('auth_error');
  const pendingInvite = Boolean(
    extractInviteTokenFromPath(safeNext) || searchParams.get('invite')
  );

  const [localToken, setLocalToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string>(
    authError === 'login_failed' ? '飞书登录失败或当前账号不属于授权企业租户，请重试。' : ''
  );

  useEffect(() => {
    if (authError === 'login_failed') {
      setErrorMsg('飞书登录失败或当前账号不属于授权企业租户，请重试。');
    }
  }, [authError]);

  const handleFeishuLogin = () => {
    const apiBase = (import.meta.env.VITE_API_BASE as string | undefined) || '';
    window.location.href = `${apiBase}/api/auth/feishu?returnTo=${encodeURIComponent(targetPath)}`;
  };

  const handleLocalLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!localToken.trim()) return;
    setSubmitting(true);
    setErrorMsg('');
    try {
      const { user } = await consoleApi.loginLocal(localToken.trim());
      setApiCsrfToken(user.csrf);
      onAuthenticated(user, targetPath);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '本地令牌验证失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="v-shell v-login-shell"
      style={{
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <AmbientBackdrop variant="login" />

      {themeState && (
        <div style={{ position: 'absolute', top: 18, right: 20 }}>
          <ThemeSwitcher theme={themeState.theme} setTheme={themeState.setTheme} />
        </div>
      )}

      <div
        className="g-card v-login-card"
        style={{
          width: '100%',
          maxWidth: 420,
          padding: 28,
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
        data-testid="login-page"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span className="v-login-logo-tile" data-testid="brand-logo">
            <BrandLogo size={28} />
          </span>
          <div>
            <div style={{ fontWeight: 600, fontSize: 16, letterSpacing: '-0.02em' }}>ProofTrace Console</div>
            <div style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
              Behavior Telemetry · Replay · Agent Analytics
            </div>
          </div>
        </div>

        {pendingInvite && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--ds-radius-sm)',
              background: 'var(--ds-blue-100)',
              color: 'var(--ds-blue-900)',
              fontSize: 12.5,
            }}
          >
            检测到项目协作邀请链接，登录飞书账号后将自动加入对应项目。
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--ds-radius-sm)',
              background: 'var(--ds-red-100)',
              color: 'var(--ds-red-900)',
              fontSize: 12.5,
            }}
          >
            {errorMsg}
          </div>
        )}

        {authConfig.feishu && (
          <button
            type="button"
            className="g-btn g-btn-primary"
            style={{ height: 40, justifyContent: 'center', fontSize: 14 }}
            onClick={handleFeishuLogin}
            data-testid="feishu-login-btn"
          >
            <LogIn size={15} />
            使用企业飞书账号登录
          </button>
        )}

        {authConfig.local && (
          <form
            onSubmit={(e) => void handleLocalLogin(e)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              paddingTop: authConfig.feishu ? 12 : 0,
              borderTop: authConfig.feishu ? '1px solid var(--ds-gray-alpha-200)' : undefined,
            }}
          >
            <label
              htmlFor="local-admin-token-input"
              style={{ fontSize: 12, color: 'var(--ds-gray-800)', display: 'flex', alignItems: 'center', gap: 6 }}
            >
              <KeyRound size={12} /> 本地开发令牌登录
            </label>
            <input
              id="local-admin-token-input"
              type="password"
              className="g-input geist-mono"
              placeholder="输入 PROOFTRACE_LOCAL_ADMIN_TOKEN..."
              value={localToken}
              onChange={(e) => setLocalToken(e.target.value)}
            />
            <button
              type="submit"
              className="g-btn"
              disabled={submitting}
              style={{ justifyContent: 'center' }}
              data-testid="local-login-btn"
            >
              {submitting ? '验证中...' : '令牌登录'}
            </button>
          </form>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11.5,
            color: 'var(--ds-gray-700)',
          }}
        >
          <ShieldCheck size={13} />
          同企业成员首次飞书登录自动建号，可直接创建多环境 Project 与上报 Key
        </div>
      </div>
    </div>
  );
};

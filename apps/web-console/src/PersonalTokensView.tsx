import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, KeyRound } from 'lucide-react';
import type { ApiTokenScope, CurrentUser, UserApiTokenRecord } from '@prooftrace/protocol';
import { consoleApi } from './api';

interface PersonalTokensViewProps {
  currentUser: CurrentUser | null;
  authRequired: boolean;
}

export const PersonalTokensView: React.FC<PersonalTokensViewProps> = ({
  currentUser,
  authRequired,
}) => {
  const [tokens, setTokens] = useState<UserApiTokenRecord[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [tokenWriteScope, setTokenWriteScope] = useState(false);
  const [freshPat, setFreshPat] = useState('');
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadTokens = useCallback(async () => {
    if (!authRequired || !currentUser) return;
    try {
      const res = await consoleApi.listTokens();
      setTokens(res.tokens);
    } catch {
      // ignore
    }
  }, [authRequired, currentUser]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  const handleCreatePat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenName.trim()) return;
    setNotice(null);
    try {
      const scopes: ApiTokenScope[] = tokenWriteScope ? ['read', 'write'] : ['read'];
      const res = await consoleApi.createToken({
        name: tokenName.trim(),
        scopes,
        expires_in_days: 90,
      });
      setFreshPat(res.plaintext_token);
      setTokenName('');
      await loadTokens();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '创建 Token 失败');
    }
  };

  const handleRevokePat = async (tokenId: string) => {
    await consoleApi.revokeToken(tokenId);
    await loadTokens();
  };

  const consoleOrigin =
    (window as { __PROOFTRACE_CONFIG__?: { consoleUrl?: string } }).__PROOFTRACE_CONFIG__
      ?.consoleUrl || window.location.origin;

  const mcpPatSnippet = freshPat
    ? JSON.stringify(
        {
          mcpServers: {
            prooftrace: {
              url: `${consoleOrigin.replace(/\/$/, '')}/mcp`,
              headers: {
                Authorization: `Bearer ${freshPat}`,
              },
            },
          },
        },
        null,
        2
      )
    : '';

  if (!authRequired || !currentUser) {
    return (
      <section className="g-card v-empty-panel">
        <KeyRound size={26} className="v-empty-panel-icon" />
        <div className="v-empty-panel-title">当前处于免鉴权模式</div>
        <p className="v-empty-panel-desc">
          未开启企业鉴权时，MCP Server 与分析 API 无需签发个人 Bearer Token 即可直接访问。
        </p>
      </section>
    );
  }

  return (
    <>
      <div className="v-page-head">
        <div>
          <h1 className="v-page-title">个人 MCP / API 令牌</h1>
          <p className="v-page-subtitle">
            签发个人 Bearer Token（自动继承你有权限访问的所有项目），用于 Cursor / Claude / CI 接入 ProofTrace MCP Server
          </p>
        </div>
      </div>

      {notice && (
        <div className="v-callout v-callout-error" role="alert">
          {notice}
        </div>
      )}

      <section className="g-card">
        <div className="v-card-head">
          <span className="v-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <KeyRound size={14} /> 签发新令牌
          </span>
        </div>
        <div className="v-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form
            onSubmit={(e) => void handleCreatePat(e)}
            style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}
          >
            <input
              className="g-input"
              style={{ width: 260 }}
              placeholder="令牌备注（如 Cursor MCP / 效能分析 Agent）"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
            />
            <label style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={tokenWriteScope}
                onChange={(e) => setTokenWriteScope(e.target.checked)}
              />
              授予写权限 (write，用于 CI 同步 Semantic Catalog)
            </label>
            <button type="submit" className="g-btn g-btn-primary">
              签发个人 Token
            </button>
          </form>

          {freshPat && (
            <div className="v-callout v-callout-success" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong>新个人令牌已签发（明文仅显示一次，请立即保存）：</strong>
                <button
                  type="button"
                  className="g-btn g-btn-sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(mcpPatSnippet);
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  {copied ? '已复制' : '复制 MCP 配置'}
                </button>
              </div>
              <pre className="v-log-json geist-mono" style={{ margin: 0, fontSize: 11.5 }}>
                {mcpPatSnippet}
              </pre>
            </div>
          )}
        </div>
      </section>

      <section className="g-card" style={{ overflow: 'hidden' }}>
        <div className="v-card-head">
          <span className="v-card-title">已签发令牌 ({tokens.length})</span>
        </div>
        {tokens.length === 0 ? (
          <div className="v-empty">暂未签发任何个人访问令牌。</div>
        ) : (
          <table className="v-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>前缀</th>
                <th>权限范围</th>
                <th>最近使用</th>
                <th>状态 / 操作</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td className="geist-mono" style={{ fontSize: 12 }}>
                    {t.prefix}...
                  </td>
                  <td className="geist-mono" style={{ fontSize: 12 }}>
                    {t.scopes.join(', ')}
                  </td>
                  <td className="geist-mono" style={{ fontSize: 12, color: 'var(--ds-gray-800)' }}>
                    {t.last_used_at ? t.last_used_at.slice(0, 16).replace('T', ' ') : '尚未使用'}
                  </td>
                  <td>
                    {t.revoked_at ? (
                      <span className="g-badge g-badge-red">已撤销</span>
                    ) : (
                      <button
                        type="button"
                        className="g-btn g-btn-sm"
                        onClick={() => void handleRevokePat(t.id)}
                      >
                        撤销
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
};

export default PersonalTokensView;

import React, { useEffect, useRef, useState } from 'react';
import {
  createTracker,
  type BehaviorTracker,
  type ReplayMode,
  type TrackerStateSnapshot,
} from '@prooftrace/sdk-web';

const RUNTIME_CFG = (
  window as {
    __PROOFTRACE_CONFIG__?: {
      ingestEndpoint?: string;
      consoleUrl?: string;
      apiKey?: string;
    };
  }
).__PROOFTRACE_CONFIG__;

const INGEST_ENDPOINT =
  RUNTIME_CFG?.ingestEndpoint !== undefined
    ? RUNTIME_CFG.ingestEndpoint || window.location.origin
    : (import.meta.env.VITE_INGEST_ENDPOINT as string | undefined) || 'http://localhost:4000';
const CONSOLE_URL = RUNTIME_CFG?.consoleUrl || 'http://localhost:5173';
const API_KEY =
  RUNTIME_CFG?.apiKey ||
  (import.meta.env.VITE_TRACKER_API_KEY as string | undefined) ||
  'pk_demo_prooftrace_2026';

type RoutePath = '/' | '/pricing' | '/checkout' | '/profile';

const PLANS = [
  { id: 'starter', name: 'Starter', price: 29, desc: '个人与早期团队，每月 100 万事件与基础会话追踪' },
  { id: 'pro', name: 'Pro Growth', price: 99, desc: '增长型团队，1000 万事件 + rrweb 会话回放与漏斗归因' },
  { id: 'enterprise', name: 'Enterprise', price: 299, desc: '私有化 Kubernetes 集群 + 无限留存与企业合规保障' },
];

export const App: React.FC = () => {
  const trackerRef = useRef<BehaviorTracker | null>(null);
  const [route, setRoute] = useState<RoutePath>(() => {
    const p = window.location.pathname as RoutePath;
    return ['/', '/pricing', '/checkout', '/profile'].includes(p) ? p : '/';
  });
  const [selectedPlan, setSelectedPlan] = useState(PLANS[1]);
  const [coupon, setCoupon] = useState('');
  const [cardInput, setCardInput] = useState('');
  const [userIdInput, setUserIdInput] = useState('user_ethan_8848');
  const [statusLog, setStatusLog] = useState<string[]>([]);
  const [sdkState, setSdkState] = useState<TrackerStateSnapshot | null>(null);

  const pushLog = (msg: string) =>
    setStatusLog((prev) =>
      [`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`, ...prev].slice(0, 8)
    );

  useEffect(() => {
    const tracker = createTracker({
      apiKey: API_KEY,
      endpoint: INGEST_ENDPOINT,
      release: 'cloudshop-web@2.5.0',
      batchSize: 5,
      flushIntervalMs: 1500,
      debug: false,
      network: {
        enabled: true,
        slowThresholdMs: 1500,
      },
      replay: {
        enabled: true,
        mode: 'always',
        chunkIntervalMs: 3000,
        checkoutEveryNms: 30_000,
        bufferWindowMs: 60_000,
        postTriggerMs: 20_000,
        triggerEvents: ['payment_failed'],
        maskAllInputs: true,
      },
    });
    tracker.setGlobalProperties({ app_env: 'playground' });
    trackerRef.current = tracker;
    setSdkState(tracker.getState());

    const interval = setInterval(() => {
      setSdkState(tracker.getState());
    }, 600);

    const onPop = () => {
      const p = window.location.pathname as RoutePath;
      if (['/', '/pricing', '/checkout', '/profile'].includes(p)) setRoute(p);
    };
    window.addEventListener('popstate', onPop);

    return () => {
      clearInterval(interval);
      window.removeEventListener('popstate', onPop);
      void tracker.flush(true);
      tracker.destroy();
    };
  }, []);

  const navigate = (next: RoutePath) => {
    window.history.pushState({}, '', next);
    setRoute(next);
    pushLog(`SPA 跳转至 ${next} (自动采集 $pageview & 上页 $pageleave)`);
  };

  const handleSelectPlan = (plan: (typeof PLANS)[number]) => {
    setSelectedPlan(plan);
    trackerRef.current?.track('select_plan', {
      plan_id: plan.id,
      plan_name: plan.name,
      price_usd: plan.price,
    });
    pushLog(`自定义事件 select_plan (${plan.name}, $${plan.price})`);
    navigate('/checkout');
  };

  const handleApplyCoupon = () => {
    if (!coupon.trim()) return;
    trackerRef.current?.track('apply_coupon', {
      coupon_code: coupon.trim().toUpperCase(),
      plan_id: selectedPlan.id,
    });
    pushLog(`自定义事件 apply_coupon (${coupon.trim().toUpperCase()})`);
  };

  const handlePaySuccess = async () => {
    trackerRef.current?.track('submit_order', {
      plan_id: selectedPlan.id,
      amount: selectedPlan.price,
      simulate_failure: false,
    });
    const res = await fetch('/demo-api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: selectedPlan.id, amount: selectedPlan.price }),
    });
    const data = await res.json();
    trackerRef.current?.track('payment_succeeded', {
      order_id: data.order_id,
      amount: selectedPlan.price,
    });
    await trackerRef.current?.flush();
    pushLog(`支付成功 (order=${data.order_id}, trace=${String(data.trace_id).slice(0, 10)})`);
  };

  const handlePayFail502 = async () => {
    trackerRef.current?.track('submit_order', {
      plan_id: selectedPlan.id,
      amount: selectedPlan.price,
      simulate_failure: true,
    });
    const res = await fetch('/demo-api/checkout-fail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: selectedPlan.id }),
    });
    const data = await res.json().catch(() => ({}));
    await trackerRef.current?.flush();
    pushLog(`触发 API 502 故障 (自动采集 $api_error + trace_id=${String(data.trace_id || '').slice(0, 10)})`);
  };

  const handleSlowApi = async () => {
    pushLog('请求慢接口 /demo-api/slow-inventory (预计 1.8s)...');
    await fetch('/demo-api/slow-inventory?delayMs=1800');
    await trackerRef.current?.flush();
    pushLog('慢接口完成 (自动采集 $api_slow)');
  };

  const handleTriggerJsError = () => {
    pushLog('触发未捕获 JS 异常 (ErrorPlugin 自动附带最近面包屑上报)');
    setTimeout(() => {
      throw new TypeError('Cannot read properties of undefined (reading "checkoutToken")');
    }, 20);
  };

  const handleIdentify = async () => {
    if (!userIdInput.trim()) return;
    trackerRef.current?.identify(userIdInput.trim(), {
      plan: selectedPlan.id,
      role: 'founder',
    });
    await trackerRef.current?.flush();
    pushLog(`调用 identify("${userIdInput.trim()}") — 匿名历史轨迹已无缝归并!`);
  };

  const handleReset = async () => {
    await trackerRef.current?.reset();
    pushLog('调用 reset() — 已退出登录并轮换 anonymous_id 与 session_id');
  };

  const handleReplayModeChange = (mode: ReplayMode) => {
    trackerRef.current?.setReplayMode(mode);
    pushLog(`rrweb 录制模式切换为: ${mode}`);
  };

  const handleForceFlush = async () => {
    await trackerRef.current?.flush();
    pushLog('已强制冲刷事件队列与 rrweb 录像切片至网关');
  };

  return (
    <div className="demo-shell">
      <header className="demo-header">
        <div className="demo-header-inner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            <span className="demo-brand">
              <svg width="24" height="24" viewBox="0 0 32 32" fill="none" aria-hidden="true">
                <defs>
                  <linearGradient id="demo-brand-grad" x1="12" y1="8" x2="26" y2="26" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="var(--ds-brand-accent)" />
                    <stop offset="100%" stopColor="var(--ds-brand-accent-end)" />
                  </linearGradient>
                </defs>
                <path
                  d="M18.2 22.3H22.2C24.35 22.3 26 23.75 26 25.8"
                  stroke="var(--ds-brand-guide)"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M7.5 26.5V7.8C7.5 6.53 8.53 5.5 9.8 5.5H17.6C22.24 5.5 26 9.26 26 13.9C26 18.54 22.24 22.3 17.6 22.3H12.4"
                  stroke="var(--ds-brand-ink)"
                  strokeWidth="2.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M14.3 10.7C14.3 10.16 14.89 9.83 15.35 10.11L20.45 13.21C20.89 13.48 20.89 14.12 20.45 14.39L15.35 17.49C14.89 17.77 14.3 17.44 14.3 16.9V10.7Z"
                  fill="url(#demo-brand-grad)"
                />
                <circle cx="26" cy="26" r="2.3" fill="url(#demo-brand-grad)" />
              </svg>
              CloudShop
            </span>
            <nav className="demo-nav">
              {(
                [
                  ['/', '首页'],
                  ['/pricing', '定价套餐'],
                  ['/checkout', '结算收银台'],
                  ['/profile', '账号登录 (Identity)'],
                ] as Array<[RoutePath, string]>
              ).map(([p, label]) => (
                <button
                  key={p}
                  type="button"
                  className={`demo-nav-btn ${route === p ? 'active' : ''}`}
                  onClick={() => navigate(p)}
                >
                  {label}
                </button>
              ))}
            </nav>
          </div>
          <a
            href={CONSOLE_URL}
            target="_blank"
            rel="noreferrer"
            className="g-btn g-btn-primary"
          >
            打开分析回放控制台 ↗
          </a>
        </div>
      </header>

      <main className="demo-main">
        {route === '/' && (
          <section className="demo-hero">
            <span className="g-badge g-badge-green">
              <span className="g-dot g-dot-green" />
              SDK Live Playground · 全链路实时采集与 rrweb 录制中
            </span>
            <h1>体验端到端用户行为上报与现场回放</h1>
            <p>
              先以<strong>匿名游客身份</strong>浏览定价、选择套餐、触发一次 502 接口故障或 JS 异常，随后进入「账号登录」调用{' '}
              <code className="geist-mono">identify()</code>，即可在 ProofTrace 控制台看到登录前后完整轨迹归并与{' '}
              <code className="geist-mono">rrweb</code> 画面级回放。
            </p>
            <div style={{ display: 'flex', gap: 10, marginTop: 24, flexWrap: 'wrap' }}>
              <button
                type="button"
                data-testid="cta-pricing"
                className="g-btn g-btn-primary"
                style={{ height: 38, padding: '0 18px' }}
                onClick={() => {
                  trackerRef.current?.track('hero_cta_click', { location: 'home_hero' });
                  navigate('/pricing');
                }}
              >
                查看定价套餐 →
              </button>
              <button
                type="button"
                className="g-btn"
                style={{ height: 38, padding: '0 18px' }}
                onClick={() => navigate('/profile')}
              >
                前往登录 (Identity Stitching)
              </button>
            </div>
          </section>
        )}

        {route === '/pricing' && (
          <section>
            <div style={{ marginBottom: 18 }}>
              <h2 style={{ margin: '0 0 4px', fontSize: 22 }}>选择套餐</h2>
              <p style={{ margin: 0, color: 'var(--ds-gray-900)', fontSize: 13.5 }}>
                点击任意套餐将自动发射自定义事件 <code className="geist-mono">select_plan</code> 并跳转结算台。
              </p>
            </div>
            <div className="demo-plans">
              {PLANS.map((plan) => (
                <div
                  key={plan.id}
                  className={`demo-plan-card ${selectedPlan.id === plan.id ? 'featured' : ''}`}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontWeight: 600, fontSize: 16 }}>{plan.name}</span>
                      {plan.id === 'pro' && <span className="g-badge g-badge-blue">Popular</span>}
                    </div>
                    <div
                      className="geist-mono"
                      style={{ fontSize: 30, fontWeight: 600, letterSpacing: '-0.03em', margin: '12px 0 8px' }}
                    >
                      ${plan.price}
                      <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--ds-gray-900)' }}>/月</span>
                    </div>
                    <p style={{ margin: 0, color: 'var(--ds-gray-900)', fontSize: 13 }}>{plan.desc}</p>
                  </div>
                  <button
                    type="button"
                    data-testid={`select-plan-${plan.id}`}
                    className={`g-btn ${plan.id === 'pro' ? 'g-btn-primary' : ''}`}
                    style={{ width: '100%', height: 36 }}
                    onClick={() => handleSelectPlan(plan)}
                  >
                    选择 {plan.name}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {route === '/checkout' && (
          <section className="g-card" style={{ padding: 28 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, flexWrap: 'wrap', gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: 20 }}>
                订单结算 · {selectedPlan.name}
              </h2>
              <span className="g-badge g-badge-gray geist-mono" style={{ fontSize: 13, height: 24 }}>
                ${selectedPlan.price}/月
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 18 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12.5, fontWeight: 500, color: 'var(--ds-gray-900)', marginBottom: 6 }}>
                  优惠码（触发自定义事件 <code className="geist-mono">apply_coupon</code>）
                </label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="g-input"
                    style={{ flex: 1 }}
                    data-testid="coupon-input"
                    value={coupon}
                    onChange={(e) => setCoupon(e.target.value)}
                    placeholder="输入 LAUNCH2026"
                  />
                  <button
                    type="button"
                    className="g-btn"
                    data-testid="apply-coupon-btn"
                    onClick={handleApplyCoupon}
                  >
                    应用
                  </button>
                </div>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: 12.5, fontWeight: 500, color: 'var(--ds-gray-900)', marginBottom: 6 }}>
                  信用卡号（<code className="geist-mono">maskAllInputs</code> 回放自动脱敏）
                </label>
                <input
                  className="g-input geist-mono"
                  style={{ width: '100%' }}
                  type="text"
                  value={cardInput}
                  onChange={(e) => setCardInput(e.target.value)}
                  placeholder="4242 4242 4242 4242"
                />
              </div>
            </div>

            <div className="demo-callout rr-block" style={{ marginBottom: 20 }}>
              <strong>隐私屏蔽区块 (.rr-block)：</strong> 内部财务密钥{' '}
              <code className="geist-mono">sk_secret_99118822</code> 在回放画面中将被自动整块遮挡。
            </div>

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="g-btn g-btn-primary"
                data-testid="pay-success-btn"
                onClick={() => void handlePaySuccess()}
              >
                模拟支付成功 (200 OK)
              </button>
              <button
                type="button"
                className="g-btn"
                data-testid="pay-fail-btn"
                onClick={() => void handlePayFail502()}
              >
                <span className="g-dot g-dot-amber" />
                模拟支付接口 502 故障 (带 traceparent)
              </button>
              <button
                type="button"
                className="g-btn"
                data-testid="slow-api-btn"
                onClick={() => void handleSlowApi()}
              >
                模拟慢接口 (1.8s)
              </button>
              <button
                type="button"
                className="g-btn g-btn-danger"
                data-testid="js-error-btn"
                onClick={handleTriggerJsError}
              >
                触发未捕获 JS 异常
              </button>
            </div>
          </section>
        )}

        {route === '/profile' && (
          <section className="g-card" style={{ padding: 28 }}>
            <h2 style={{ margin: '0 0 8px', fontSize: 20 }}>匿名转登录态身份打通 (Identity Stitching)</h2>
            <p style={{ margin: '0 0 20px', color: 'var(--ds-gray-900)', fontSize: 13.5, maxWidth: 680 }}>
              点击「登录并绑定」后发射 <code className="geist-mono">$identify</code> 并更新身份映射字典，登录前的全部匿名浏览与报错记录将零 UPDATE 自动归并至该账号。
            </p>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                className="g-input geist-mono"
                data-testid="user-id-input"
                value={userIdInput}
                onChange={(e) => setUserIdInput(e.target.value)}
                style={{ minWidth: 240 }}
              />
              <button
                type="button"
                className="g-btn g-btn-primary"
                data-testid="identify-btn"
                onClick={() => void handleIdentify()}
              >
                登录并绑定 (tracker.identify)
              </button>
              <button
                type="button"
                className="g-btn"
                data-testid="reset-btn"
                onClick={() => void handleReset()}
              >
                退出并重置身份 (tracker.reset)
              </button>
            </div>
          </section>
        )}

        {statusLog.length > 0 && (
          <section className="demo-log-card geist-mono">
            <div style={{ color: 'var(--ds-gray-700)', marginBottom: 6, fontSize: 11.5 }}>
              RECENT SDK ACTIVITY
            </div>
            {statusLog.map((line, i) => (
              <div key={i} style={{ padding: '2px 0', color: 'var(--ds-gray-900)' }}>
                {line}
              </div>
            ))}
          </section>
        )}
      </main>

      {sdkState && (
        <aside className="demo-hud rr-ignore geist-mono">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <span className="g-dot g-dot-green" />
              SDK Live Telemetry
            </span>
            <button
              type="button"
              data-testid="flush-now-btn"
              onClick={() => void handleForceFlush()}
              style={{
                height: 24,
                padding: '0 9px',
                borderRadius: 5,
                border: 0,
                background: '#ededed',
                color: '#0a0a0a',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Flush Now
            </button>
          </div>
          <div className="demo-hud-row">
            <span>session</span>
            <strong>{sdkState.sessionId.slice(0, 18)}...</strong>
          </div>
          <div className="demo-hud-row">
            <span>anon_id</span>
            <strong>{sdkState.anonymousId.slice(0, 18)}...</strong>
          </div>
          <div className="demo-hud-row">
            <span>user_id</span>
            <strong>{sdkState.userId || '(anonymous)'}</strong>
          </div>
          <div className="demo-hud-row">
            <span>telemetry</span>
            <strong>
              #{sdkState.seqId} · q:{sdkState.queuedEvents} · chunks:{sdkState.replay.uploadedChunks}
            </strong>
          </div>
          <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid hsla(0,0%,100%,0.1)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#a1a1a1' }}>replay mode</span>
            <div style={{ display: 'inline-flex', gap: 4 }}>
              {(['always', 'on_error'] as ReplayMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => handleReplayModeChange(m)}
                  style={{
                    height: 22,
                    padding: '0 8px',
                    borderRadius: 4,
                    border: 0,
                    background: sdkState.replay.mode === m ? '#ededed' : '#1f1f1f',
                    color: sdkState.replay.mode === m ? '#0a0a0a' : '#a1a1a1',
                    fontSize: 11,
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
};

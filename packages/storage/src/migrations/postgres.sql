-- PostgreSQL Control Plane Schema (Multi-User Feishu SSO, Projects, Members, Invites, Tokens)

CREATE TABLE IF NOT EXISTS projects (
    id                 VARCHAR(64) PRIMARY KEY,
    name               VARCHAR(128) NOT NULL,
    environment        VARCHAR(16) NOT NULL DEFAULT 'prod',
    visibility         VARCHAR(16) NOT NULL DEFAULT 'private',
    owner_user_id      VARCHAR(64) NOT NULL DEFAULT '',
    owner_name         VARCHAR(128) NOT NULL DEFAULT '',
    public_api_key     VARCHAR(64) UNIQUE NOT NULL,
    allowed_origins    TEXT[] NOT NULL DEFAULT ARRAY['*'],
    replay_mode        VARCHAR(32) NOT NULL DEFAULT 'always',
    replay_sample_rate NUMERIC(4,3) NOT NULL DEFAULT 1.000,
    rate_limit_qps     INT NOT NULL DEFAULT 2000,
    retention_days     INT NOT NULL DEFAULT 180,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE projects ADD COLUMN IF NOT EXISTS environment VARCHAR(16) NOT NULL DEFAULT 'prod';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS visibility VARCHAR(16) NOT NULL DEFAULT 'private';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_user_id VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_name VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS trace_url_template TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS event_schema_registry (
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    event_name         VARCHAR(128) NOT NULL,
    prop_key           VARCHAR(128) NOT NULL,
    value_type         VARCHAR(16) NOT NULL,
    last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, event_name, prop_key)
);

CREATE INDEX IF NOT EXISTS idx_event_schema_project_event
    ON event_schema_registry (project_id, event_name);

CREATE TABLE IF NOT EXISTS project_semantic_catalogs (
    project_id         VARCHAR(64) PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    catalog_json       JSONB NOT NULL,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
    id                 VARCHAR(64) PRIMARY KEY,
    provider           VARCHAR(128) NOT NULL,
    subject            VARCHAR(128) NOT NULL,
    tenant_key         VARCHAR(128) NOT NULL,
    name               VARCHAR(128) NOT NULL,
    avatar_url         TEXT NOT NULL DEFAULT '',
    role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'member', 'admin')),
    enabled            BOOLEAN NOT NULL DEFAULT true,
    last_login_at      TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, subject, tenant_key)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'users'
          AND c.conname = 'users_role_check'
          AND pg_get_constraintdef(c.oid) LIKE '%viewer%'
    ) THEN
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
        ALTER TABLE users
            ADD CONSTRAINT users_role_check
            CHECK (role IN ('viewer', 'member', 'admin'));
        ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer';
    END IF;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS user_sessions (
    digest             VARCHAR(64) PRIMARY KEY,
    user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token         VARCHAR(128) NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);

CREATE TABLE IF NOT EXISTS login_states (
    digest             VARCHAR(64) PRIMARY KEY,
    browser_digest     VARCHAR(64) NOT NULL,
    return_to          TEXT,
    expires_at         TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_states_expires ON login_states (expires_at);

CREATE TABLE IF NOT EXISTS user_api_tokens (
    id                  VARCHAR(64) PRIMARY KEY,
    user_id             VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                VARCHAR(128) NOT NULL,
    prefix              VARCHAR(32) NOT NULL,
    token_digest        VARCHAR(64) UNIQUE NOT NULL,
    scopes              TEXT[] NOT NULL DEFAULT ARRAY['read', 'write'],
    allowed_ips         TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    allowed_project_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    last_used_ip        VARCHAR(64) NOT NULL DEFAULT '',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at        TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens (user_id);
ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS allowed_ips TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS allowed_project_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE user_api_tokens ADD COLUMN IF NOT EXISTS last_used_ip VARCHAR(64) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS workspace_invites (
    id                 VARCHAR(64) PRIMARY KEY,
    token_digest       VARCHAR(64) UNIQUE NOT NULL,
    role               VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('viewer', 'member', 'admin')),
    note               VARCHAR(256) NOT NULL DEFAULT '',
    created_by         VARCHAR(64) NOT NULL DEFAULT '',
    created_by_name    VARCHAR(128) NOT NULL DEFAULT '',
    max_uses           INT NOT NULL DEFAULT 1,
    use_count          INT NOT NULL DEFAULT 0,
    expires_at         TIMESTAMPTZ NOT NULL,
    revoked_at         TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_invites_created ON workspace_invites (created_at DESC);

CREATE TABLE IF NOT EXISTS project_members (
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
    added_by           VARCHAR(64) NOT NULL DEFAULT '',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members (user_id);

CREATE TABLE IF NOT EXISTS project_invites (
    id                 VARCHAR(64) PRIMARY KEY,
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    token_digest       VARCHAR(64) UNIQUE NOT NULL,
    role               VARCHAR(16) NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
    created_by         VARCHAR(64) NOT NULL DEFAULT '',
    created_by_name    VARCHAR(128) NOT NULL DEFAULT '',
    max_uses           INT NOT NULL DEFAULT 10,
    use_count          INT NOT NULL DEFAULT 0,
    expires_at         TIMESTAMPTZ NOT NULL,
    revoked_at         TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_invites_project ON project_invites (project_id);

CREATE TABLE IF NOT EXISTS error_issues (
    project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    fingerprint          VARCHAR(128) NOT NULL,
    title                VARCHAR(256) NOT NULL DEFAULT '',
    culprit              VARCHAR(512) NOT NULL DEFAULT '',
    event_name           VARCHAR(64) NOT NULL DEFAULT '$js_error',
    status               VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored', 'regressed')),
    level                VARCHAR(16) NOT NULL DEFAULT 'error' CHECK (level IN ('fatal', 'error', 'warning')),
    assignee_user_id     VARCHAR(64) NOT NULL DEFAULT '',
    first_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    first_seen_release   VARCHAR(128) NOT NULL DEFAULT '',
    last_seen_release    VARCHAR(128) NOT NULL DEFAULT '',
    resolved_in_release  VARCHAR(128) NOT NULL DEFAULT '',
    resolved_at          TIMESTAMPTZ,
    ignored_until        TIMESTAMPTZ,
    sample_session_id    VARCHAR(128) NOT NULL DEFAULT '',
    sample_event_id      VARCHAR(128) NOT NULL DEFAULT '',
    note                 TEXT NOT NULL DEFAULT '',
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_error_issues_project_status_last_seen
    ON error_issues (project_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_error_issues_project_last_seen
    ON error_issues (project_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS release_sourcemaps (
    id                 VARCHAR(64) PRIMARY KEY,
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    release_version    VARCHAR(128) NOT NULL,
    file_name          VARCHAR(256) NOT NULL,
    url_path           VARCHAR(512) NOT NULL,
    debug_id           VARCHAR(128) NOT NULL DEFAULT '',
    object_key         VARCHAR(512) NOT NULL,
    byte_size          INT NOT NULL DEFAULT 0,
    sha256             VARCHAR(64) NOT NULL,
    uploaded_by        VARCHAR(128) NOT NULL DEFAULT '',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, release_version, url_path)
);
CREATE INDEX IF NOT EXISTS idx_release_sourcemaps_proj_rel
    ON release_sourcemaps (project_id, release_version);
CREATE INDEX IF NOT EXISTS idx_release_sourcemaps_debug_id
    ON release_sourcemaps (project_id, debug_id) WHERE debug_id != '';

CREATE TABLE IF NOT EXISTS symbolicated_frames_cache (
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    release_version    VARCHAR(128) NOT NULL,
    frame_hash         VARCHAR(64) NOT NULL,
    orig_file          VARCHAR(512) NOT NULL,
    orig_fn            VARCHAR(256) NOT NULL DEFAULT '',
    orig_line          INT NOT NULL DEFAULT 0,
    orig_col           INT NOT NULL DEFAULT 0,
    context_json       TEXT NOT NULL DEFAULT '',
    sourcemap_id       VARCHAR(64) NOT NULL DEFAULT '',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, release_version, frame_hash)
);

CREATE TABLE IF NOT EXISTS project_alert_rules (
    id                   VARCHAR(64) PRIMARY KEY,
    project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name                 VARCHAR(128) NOT NULL,
    rule_type            VARCHAR(32) NOT NULL CHECK (rule_type IN ('error_regression', 'error_spike', 'api_degradation', 'vitals_regression', 'security_incident_critical', 'supply_chain_anomaly', 'auth_attack_spike', 'api_abuse_spike')),
    enabled              BOOLEAN NOT NULL DEFAULT true,
    channel              VARCHAR(16) NOT NULL DEFAULT 'feishu' CHECK (channel IN ('feishu', 'webhook')),
    webhook_url          TEXT NOT NULL,
    window_minutes       INT NOT NULL DEFAULT 5,
    cooldown_minutes     INT NOT NULL DEFAULT 30,
    threshold_count      INT NOT NULL DEFAULT 20,
    threshold_rate_pct   DOUBLE PRECISION NOT NULL DEFAULT 5.0,
    threshold_latency_ms INT NOT NULL DEFAULT 2500,
    brand_filter         VARCHAR(128) NOT NULL DEFAULT '',
    module_filter        VARCHAR(256) NOT NULL DEFAULT '',
    api_route_filter     VARCHAR(256) NOT NULL DEFAULT '',
    last_triggered_at    TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_alert_rules_project
    ON project_alert_rules (project_id, enabled);

CREATE TABLE IF NOT EXISTS project_alert_events (
    id                 VARCHAR(64) PRIMARY KEY,
    rule_id            VARCHAR(64) NOT NULL,
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    rule_type          VARCHAR(32) NOT NULL,
    severity           VARCHAR(16) NOT NULL DEFAULT 'warning',
    title              VARCHAR(256) NOT NULL,
    message            TEXT NOT NULL,
    fingerprint        VARCHAR(128) NOT NULL DEFAULT '',
    metric_value       VARCHAR(128) NOT NULL DEFAULT '',
    threshold_value    VARCHAR(128) NOT NULL DEFAULT '',
    delivered          BOOLEAN NOT NULL DEFAULT false,
    delivery_error     TEXT NOT NULL DEFAULT '',
    triggered_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_alert_events_project_time
    ON project_alert_events (project_id, triggered_at DESC);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'project_alert_rules'
          AND c.conname = 'project_alert_rules_rule_type_check'
          AND pg_get_constraintdef(c.oid) LIKE '%security_incident_critical%'
    ) THEN
        ALTER TABLE project_alert_rules DROP CONSTRAINT IF EXISTS project_alert_rules_rule_type_check;
        ALTER TABLE project_alert_rules
            ADD CONSTRAINT project_alert_rules_rule_type_check
            CHECK (rule_type IN (
                'error_regression', 'error_spike', 'api_degradation', 'vitals_regression',
                'security_incident_critical', 'supply_chain_anomaly', 'auth_attack_spike', 'api_abuse_spike'
            ));
    END IF;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- ==================== Cybersecurity Control Plane Schema ====================

CREATE TABLE IF NOT EXISTS project_security_configs (
    project_id               VARCHAR(64) PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    enabled                  BOOLEAN NOT NULL DEFAULT true,
    collect_csp              BOOLEAN NOT NULL DEFAULT true,
    collect_dom_tamper       BOOLEAN NOT NULL DEFAULT true,
    collect_sri              BOOLEAN NOT NULL DEFAULT true,
    collect_phishing         BOOLEAN NOT NULL DEFAULT true,
    collect_exfil            BOOLEAN NOT NULL DEFAULT true,
    collect_bot_signals      BOOLEAN NOT NULL DEFAULT true,
    replay_on_security       BOOLEAN NOT NULL DEFAULT true,
    replay_min_severity      VARCHAR(16) NOT NULL DEFAULT 'high',
    allowed_hosts            TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    allowed_script_domains   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    allowed_connect_domains  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    allowed_frame_ancestors  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    sensitive_routes         TEXT[] NOT NULL DEFAULT ARRAY['/checkout', '/billing', '/settings', '/admin', '/account'],
    risk_thresholds_json     JSONB NOT NULL DEFAULT '{"observe":30,"challenge":60,"block":80}'::jsonb,
    soar_webhook_url         TEXT NOT NULL DEFAULT '',
    ip_hash_salt_version     INT NOT NULL DEFAULT 1,
    server_secret_key_hash   VARCHAR(64) NOT NULL DEFAULT '',
    server_secret_key_prefix VARCHAR(32) NOT NULL DEFAULT '',
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_security_secret_hash
    ON project_security_configs (server_secret_key_hash) WHERE server_secret_key_hash != '';

CREATE TABLE IF NOT EXISTS security_risk_rules (
    id                 VARCHAR(64) PRIMARY KEY,
    project_id         VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name               VARCHAR(128) NOT NULL,
    rule_type          VARCHAR(48) NOT NULL,
    enabled            BOOLEAN NOT NULL DEFAULT true,
    mode               VARCHAR(16) NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('dry_run', 'enforce')),
    window_seconds     INT NOT NULL DEFAULT 300,
    threshold_count    INT NOT NULL DEFAULT 10,
    distinct_threshold INT NOT NULL DEFAULT 1,
    score_weight       INT NOT NULL DEFAULT 60,
    action             VARCHAR(24) NOT NULL DEFAULT 'observe',
    cooldown_minutes   INT NOT NULL DEFAULT 15,
    filter_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_triggered_at  TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_security_risk_rules_project
    ON security_risk_rules (project_id, enabled);

CREATE TABLE IF NOT EXISTS security_incidents (
    project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    fingerprint       VARCHAR(128) NOT NULL,
    title             VARCHAR(256) NOT NULL DEFAULT '',
    category          VARCHAR(32) NOT NULL DEFAULT 'api_abuse',
    event_name        VARCHAR(64) NOT NULL DEFAULT '$sec_access_anomaly',
    severity          VARCHAR(16) NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    trust_tier        VARCHAR(24) NOT NULL DEFAULT 'client_advisory',
    status            VARCHAR(24) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'confirmed', 'false_positive', 'mitigated')),
    max_risk_score    DOUBLE PRECISION NOT NULL DEFAULT 0,
    target_host       VARCHAR(256) NOT NULL DEFAULT '',
    api_route         VARCHAR(256) NOT NULL DEFAULT '',
    assignee_user_id  VARCHAR(64) NOT NULL DEFAULT '',
    first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    sample_session_id VARCHAR(128) NOT NULL DEFAULT '',
    sample_event_id   VARCHAR(128) NOT NULL DEFAULT '',
    note              TEXT NOT NULL DEFAULT '',
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_security_incidents_project_status
    ON security_incidents (project_id, status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS security_policy_lists (
    id           VARCHAR(64) PRIMARY KEY,
    project_id   VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    list_type    VARCHAR(16) NOT NULL CHECK (list_type IN ('allow', 'watch', 'challenge', 'block')),
    entity_type  VARCHAR(24) NOT NULL CHECK (entity_type IN ('ip_hash', 'ip_prefix', 'asn', 'actor_id', 'domain')),
    entity_value VARCHAR(256) NOT NULL,
    reason       TEXT NOT NULL DEFAULT '',
    source       VARCHAR(64) NOT NULL DEFAULT 'manual',
    expires_at   TIMESTAMPTZ,
    created_by   VARCHAR(128) NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, list_type, entity_type, entity_value)
);
CREATE INDEX IF NOT EXISTS idx_security_policy_lists_project
    ON security_policy_lists (project_id, entity_type, entity_value);

CREATE TABLE IF NOT EXISTS security_enforcement_logs (
    id                VARCHAR(64) PRIMARY KEY,
    project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    event_id          VARCHAR(128) NOT NULL DEFAULT '',
    session_id        VARCHAR(128) NOT NULL DEFAULT '',
    actor_id          VARCHAR(128) NOT NULL DEFAULT '',
    ip_hash           VARCHAR(64) NOT NULL DEFAULT '',
    rule_id           VARCHAR(64) NOT NULL DEFAULT '',
    rule_type         VARCHAR(48) NOT NULL DEFAULT '',
    action            VARCHAR(24) NOT NULL DEFAULT 'observe',
    dry_run           BOOLEAN NOT NULL DEFAULT false,
    risk_score        DOUBLE PRECISION NOT NULL DEFAULT 0,
    reasons_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
    webhook_delivered BOOLEAN NOT NULL DEFAULT false,
    webhook_error     TEXT NOT NULL DEFAULT '',
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_security_enforcement_logs_project_time
    ON security_enforcement_logs (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS control_plane_audit_logs (
    id            VARCHAR(64) PRIMARY KEY,
    project_id    VARCHAR(64) NOT NULL DEFAULT '',
    actor_user_id VARCHAR(64) NOT NULL DEFAULT '',
    actor_name    VARCHAR(128) NOT NULL DEFAULT '',
    action        VARCHAR(64) NOT NULL,
    resource_type VARCHAR(64) NOT NULL,
    resource_id   VARCHAR(128) NOT NULL DEFAULT '',
    detail_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_control_plane_audit_project_time
    ON control_plane_audit_logs (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS access_audit_logs (
    id            VARCHAR(64) PRIMARY KEY,
    project_id    VARCHAR(64) NOT NULL DEFAULT '',
    actor_user_id VARCHAR(64) NOT NULL DEFAULT '',
    actor_name    VARCHAR(128) NOT NULL DEFAULT '',
    actor_role    VARCHAR(16) NOT NULL DEFAULT '',
    auth_method   VARCHAR(24) NOT NULL DEFAULT '',
    token_id      VARCHAR(64) NOT NULL DEFAULT '',
    token_name    VARCHAR(128) NOT NULL DEFAULT '',
    token_prefix  VARCHAR(32) NOT NULL DEFAULT '',
    client_ip     VARCHAR(64) NOT NULL DEFAULT '',
    user_agent    VARCHAR(256) NOT NULL DEFAULT '',
    channel       VARCHAR(24) NOT NULL DEFAULT 'api',
    action        VARCHAR(128) NOT NULL DEFAULT '',
    method        VARCHAR(16) NOT NULL DEFAULT '',
    route         VARCHAR(128) NOT NULL DEFAULT '',
    status_code   INT NOT NULL DEFAULT 200,
    outcome       VARCHAR(16) NOT NULL DEFAULT 'allowed',
    deny_reason   VARCHAR(128) NOT NULL DEFAULT '',
    duration_ms   INT NOT NULL DEFAULT 0,
    detail_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_access_audit_time
    ON access_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_audit_project_time
    ON access_audit_logs (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_audit_ip_time
    ON access_audit_logs (client_ip, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_audit_token_time
    ON access_audit_logs (token_id, created_at DESC);

CREATE TABLE IF NOT EXISTS security_agent_investigations (
    id                   VARCHAR(64) PRIMARY KEY,
    project_id           VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cluster_id           VARCHAR(128) NOT NULL,
    cluster_fingerprint  VARCHAR(128) NOT NULL DEFAULT '',
    trigger_source       VARCHAR(32) NOT NULL DEFAULT 'manual' CHECK (trigger_source IN ('manual', 'auto_scheduler', 'external_mcp')),
    status               VARCHAR(24) NOT NULL DEFAULT 'completed' CHECK (status IN ('running', 'completed', 'failed')),
    verdict              VARCHAR(32) NOT NULL DEFAULT 'inconclusive' CHECK (verdict IN ('malicious_automation', 'grey_scraping', 'benign_bot', 'product_bug', 'inconclusive')),
    threat_label         VARCHAR(160) NOT NULL DEFAULT '',
    confidence           DOUBLE PRECISION NOT NULL DEFAULT 0,
    what_script_is_doing TEXT NOT NULL DEFAULT '',
    evidence_chain_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
    ruled_out_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    actions_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
    tool_trace_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
    model_name           VARCHAR(128) NOT NULL DEFAULT '',
    prompt_tokens        INTEGER NOT NULL DEFAULT 0,
    completion_tokens    INTEGER NOT NULL DEFAULT 0,
    error_message        TEXT NOT NULL DEFAULT '',
    created_by           VARCHAR(128) NOT NULL DEFAULT '',
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_cluster
    ON security_agent_investigations (project_id, cluster_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sec_agent_inv_project_trigger_time
    ON security_agent_investigations (project_id, trigger_source, created_at DESC);

-- ==================== Ops Analyst Agent, Saved Analyses & Feishu DM ====================

CREATE TABLE IF NOT EXISTS agent_threads (
    id              VARCHAR(64) PRIMARY KEY,
    project_id      VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id         VARCHAR(64) NOT NULL DEFAULT '',
    user_name       VARCHAR(128) NOT NULL DEFAULT '',
    source          VARCHAR(24) NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'feishu_dm')),
    feishu_chat_id  VARCHAR(128) NOT NULL DEFAULT '',
    title           VARCHAR(160) NOT NULL DEFAULT '新分析对话',
    message_count   INT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_threads_project_user_updated
    ON agent_threads (project_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_messages (
    id                VARCHAR(64) PRIMARY KEY,
    thread_id         VARCHAR(64) NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
    project_id        VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role              VARCHAR(16) NOT NULL CHECK (role IN ('user', 'assistant')),
    content           TEXT NOT NULL DEFAULT '',
    blocks_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    tool_trace_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    model_name        VARCHAR(128) NOT NULL DEFAULT '',
    prompt_tokens     INT NOT NULL DEFAULT 0,
    completion_tokens INT NOT NULL DEFAULT 0,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_thread_time
    ON agent_messages (thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS saved_analyses (
    id               VARCHAR(64) PRIMARY KEY,
    project_id       VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name             VARCHAR(128) NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    kind             VARCHAR(24) NOT NULL CHECK (kind IN ('funnel', 'module_usage', 'cohort', 'sql')),
    spec_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_thread_id VARCHAR(64) NOT NULL DEFAULT '',
    pinned           BOOLEAN NOT NULL DEFAULT false,
    created_by       VARCHAR(64) NOT NULL DEFAULT '',
    created_by_name  VARCHAR(128) NOT NULL DEFAULT '',
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_saved_analyses_project_pinned
    ON saved_analyses (project_id, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS feishu_user_contexts (
    open_id           VARCHAR(128) NOT NULL,
    tenant_key        VARCHAR(128) NOT NULL,
    active_project_id VARCHAR(64) NOT NULL DEFAULT '',
    active_thread_id  VARCHAR(64) NOT NULL DEFAULT '',
    pending_question  TEXT NOT NULL DEFAULT '',
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (open_id, tenant_key)
);

CREATE TABLE IF NOT EXISTS feishu_processed_events (
    event_id     VARCHAR(128) PRIMARY KEY,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_feishu_processed_events_time
    ON feishu_processed_events (processed_at);

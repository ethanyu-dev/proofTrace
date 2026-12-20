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
    role               VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
    enabled            BOOLEAN NOT NULL DEFAULT true,
    last_login_at      TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, subject, tenant_key)
);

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
    id                 VARCHAR(64) PRIMARY KEY,
    user_id            VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name               VARCHAR(128) NOT NULL,
    prefix             VARCHAR(32) NOT NULL,
    token_digest       VARCHAR(64) UNIQUE NOT NULL,
    scopes             TEXT[] NOT NULL DEFAULT ARRAY['read', 'write'],
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at       TIMESTAMPTZ,
    expires_at         TIMESTAMPTZ,
    revoked_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens (user_id);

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

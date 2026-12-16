-- PostgreSQL Control Plane Schema

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS projects (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name               VARCHAR(128) NOT NULL,
    public_api_key     VARCHAR(64) UNIQUE NOT NULL,
    allowed_origins    TEXT[] NOT NULL DEFAULT ARRAY['*'],
    replay_mode        VARCHAR(32) NOT NULL DEFAULT 'on_error',
    replay_sample_rate NUMERIC(4,3) NOT NULL DEFAULT 0.200,
    rate_limit_qps     INT NOT NULL DEFAULT 1000,
    retention_days     INT NOT NULL DEFAULT 180,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_schema_registry (
    project_id         UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    event_name         VARCHAR(128) NOT NULL,
    prop_key           VARCHAR(128) NOT NULL,
    value_type         VARCHAR(16) NOT NULL,
    last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, event_name, prop_key)
);

CREATE INDEX IF NOT EXISTS idx_event_schema_project_event
    ON event_schema_registry (project_id, event_name);

/**
 * The app's own Postgres schema. Fresh start: no Supabase roles, RLS or
 * storage schemas. Applied automatically at boot by db.server.ts, in order,
 * inside one transaction guarded by an advisory lock.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: "0001_initial_schema",
    sql: `
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  title text NOT NULL,
  brief text NOT NULL DEFAULT '',
  language text NOT NULL DEFAULT 'en',
  status text NOT NULL DEFAULT 'recording' CHECK (status IN ('recording','processing','ready')),
  surface text,
  duration_ms integer NOT NULL DEFAULT 0,
  summary text,
  ai_checks integer NOT NULL DEFAULT 0,
  ai_input_tokens bigint NOT NULL DEFAULT 0,
  ai_output_tokens bigint NOT NULL DEFAULT 0,
  ai_speech_ms bigint NOT NULL DEFAULT 0,
  ai_cost_usd numeric(12,6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_created_idx ON sessions (user_id, created_at DESC, id);
CREATE TRIGGER sessions_touch BEFORE UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE media_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  track text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('video','audio')),
  label text NOT NULL,
  path text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  duration_ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, track)
);

CREATE TABLE transcript_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  start_ms integer NOT NULL,
  end_ms integer NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transcript_segments_session_idx ON transcript_segments (session_id, start_ms);

CREATE TABLE issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  steps text NOT NULL DEFAULT '',
  expected text NOT NULL DEFAULT '',
  actual text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  type text NOT NULL DEFAULT 'other'
    CHECK (type IN ('visual','functional','content','performance','sound','frustration','suggestion','other')),
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low')),
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user','speech','picture')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','dismissed','merged')),
  merged_into uuid REFERENCES issues(id) ON DELETE SET NULL,
  confidence real,
  at_ms integer NOT NULL DEFAULT 0,
  region jsonb,
  screenshot_path text,
  quote text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issues_session_idx ON issues (session_id, at_ms);
CREATE INDEX issues_merged_into_idx ON issues (merged_into);
CREATE TRIGGER issues_touch BEFORE UPDATE ON issues
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE issue_sightings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('user','speech','picture')),
  at_ms integer NOT NULL,
  quote text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  region jsonb,
  screenshot_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_sightings_session_idx ON issue_sightings (session_id, at_ms);
CREATE INDEX issue_sightings_issue_idx ON issue_sightings (issue_id);

CREATE TABLE questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  question text NOT NULL,
  candidate jsonb NOT NULL,
  at_ms integer NOT NULL DEFAULT 0,
  region jsonb,
  screenshot_path text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','skipped','yes','no')),
  answer text NOT NULL DEFAULT '',
  issue_id uuid REFERENCES issues(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX questions_session_idx ON questions (session_id, at_ms);
CREATE INDEX questions_issue_idx ON questions (issue_id);

CREATE TABLE markers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  at_ms integer NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX markers_session_idx ON markers (session_id, at_ms);

CREATE TABLE issue_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  target text NOT NULL CHECK (target IN ('github','linear')),
  destination text NOT NULL,
  destination_label text NOT NULL,
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed')),
  external_ref text,
  url text,
  error text,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issue_id, target)
);

CREATE TABLE tracker_connections (
  user_id text NOT NULL,
  target text NOT NULL CHECK (target IN ('github','linear')),
  encrypted_key text NOT NULL,
  account text NOT NULL,
  default_destination text,
  default_destination_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, target)
);
COMMENT ON COLUMN tracker_connections.encrypted_key IS 'AES-256-GCM, readable only with the server''s APP_ENCRYPTION_KEY.';
CREATE TRIGGER tracker_connections_touch BEFORE UPDATE ON tracker_connections
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
`,
  },
  {
    id: "0002_offline_idempotency",
    sql: `
ALTER TABLE markers ADD COLUMN IF NOT EXISTS client_key uuid;
CREATE UNIQUE INDEX IF NOT EXISTS markers_session_client_key_idx ON markers (session_id, client_key)
  WHERE client_key IS NOT NULL;

ALTER TABLE issues ADD COLUMN IF NOT EXISTS client_key uuid;
CREATE UNIQUE INDEX IF NOT EXISTS issues_session_client_key_idx ON issues (session_id, client_key)
  WHERE client_key IS NOT NULL;

ALTER TABLE transcript_segments ADD COLUMN IF NOT EXISTS client_key uuid;
CREATE UNIQUE INDEX IF NOT EXISTS transcript_segments_session_client_key_idx ON transcript_segments (session_id, client_key)
  WHERE client_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_key uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('transcribe','check','summary')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','done')),
  claim_token uuid NOT NULL DEFAULT gen_random_uuid(),
  result jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (session_id, kind, client_key)
);
CREATE INDEX IF NOT EXISTS ai_requests_session_idx ON ai_requests (session_id);
`,
  },
  {
    id: "0003_ai_request_claim_token",
    sql: `
ALTER TABLE ai_requests ADD COLUMN IF NOT EXISTS claim_token uuid NOT NULL DEFAULT gen_random_uuid();
`,
  },
  {
    id: "0002_mcp_oauth",
    sql: `
CREATE TABLE oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NOT NULL,
  redirect_uris jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_authorization_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scope text NOT NULL,
  resource text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_authorization_codes_expires_idx ON oauth_authorization_codes (expires_at);

CREATE TABLE oauth_access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  scope text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_access_tokens_user_client_idx ON oauth_access_tokens (user_id, client_id);

CREATE TABLE oauth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  scope text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  authorized_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_refresh_tokens_user_client_idx ON oauth_refresh_tokens (user_id, client_id);
`,
  },
  {
    id: "0003_drop_mcp_tokens",
    sql: `
DROP TABLE IF EXISTS mcp_tokens;
`,
  },
  {
    id: "0002_linear_settings",
    sql: `
ALTER TABLE tracker_connections
  ADD COLUMN IF NOT EXISTS linear_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
COMMENT ON COLUMN tracker_connections.linear_settings IS 'Per-user Linear AI toggle and per-team field defaults, normalized when read.';
`,
  },
  {
    id: "0004_session_logs",
    sql: `
CREATE TABLE ingest_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  label text NOT NULL DEFAULT '',
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX ingest_tokens_session_idx ON ingest_tokens (session_id, created_at DESC, id);

CREATE TABLE log_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source text NOT NULL,
  path text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  first_ts timestamptz,
  last_ts timestamptz,
  first_at_ms integer,
  last_at_ms integer,
  bytes integer NOT NULL,
  event_count integer NOT NULL,
  error_count integer NOT NULL DEFAULT 0
);
CREATE INDEX log_chunks_session_idx ON log_chunks (session_id, received_at DESC, id);

CREATE TABLE session_clock (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  stopped_at timestamptz,
  pauses jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER session_clock_touch BEFORE UPDATE ON session_clock
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
COMMENT ON COLUMN session_clock.pauses IS 'Array of {"pausedAt": ISO-8601 wall time, "resumedAt": ISO-8601 wall time or null}.';
`,
  },
  {
    id: "0005_log_issue_links",
    sql: `
CREATE TABLE log_issue_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  event_ref text NOT NULL,
  at_ms integer,
  source text NOT NULL,
  level text NOT NULL,
  excerpt text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issue_id, event_ref)
);
CREATE INDEX log_issue_links_session_idx ON log_issue_links (session_id, created_at DESC, id);
CREATE INDEX log_issue_links_issue_idx ON log_issue_links (issue_id, created_at, id);
`,
  },
  {
    id: "0006_session_logs_ai_opt_in",
    sql: `
ALTER TABLE sessions ADD COLUMN logs_ai_enabled boolean NOT NULL DEFAULT false;
`,
  },
  {
    id: "0007_session_clock_revision",
    sql: `
ALTER TABLE session_clock ADD COLUMN revision integer NOT NULL DEFAULT 0;
`,
  },
  {
    id: "0008_voice_answer_revisions",
    sql: `
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS answered_by text NOT NULL DEFAULT 'user'
    CHECK (answered_by IN ('user','voice','ai')),
  ADD COLUMN IF NOT EXISTS issue_created boolean NOT NULL DEFAULT false;

ALTER TABLE issue_sightings
  ADD COLUMN IF NOT EXISTS question_id uuid REFERENCES questions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS issue_sightings_question_idx ON issue_sightings (question_id);
`,
  },
];

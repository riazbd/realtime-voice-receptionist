CREATE TABLE IF NOT EXISTS idempotency_keys (
  key text PRIMARY KEY,
  tool text NOT NULL,
  request_hash text NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS confirmation_tokens (
  token text PRIMARY KEY,
  call_id text,
  tool text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false
);
ALTER TABLE confirmation_tokens ALTER COLUMN call_id TYPE text USING call_id::text;

CREATE TABLE IF NOT EXISTS calls (
  id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  caller_number text,
  outcome text,
  failure_count integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS turn_metrics (
  id bigserial PRIMARY KEY,
  call_id uuid,
  turn_index integer NOT NULL,
  transcript text,
  stt_ms integer,
  llm_ttft_ms integer,
  tts_first_audio_ms integer,
  total_ms integer,
  tool_calls integer NOT NULL DEFAULT 0,
  outcome text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id uuid,
  name text NOT NULL,
  phone text NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sms_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id uuid,
  phone text NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'queued_mock',
  created_at timestamptz NOT NULL DEFAULT now()
);

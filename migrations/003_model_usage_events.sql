-- 003_model_usage_events.sql: one row per Bedrock model invocation made by the intents service
-- (Titan embeddings and Nova disambiguation), for cost reporting.
--
-- Privacy: only the model id, the purpose, the outcome and numbers are stored. There is no
-- column for message text, example text or prompts, and the producer never sends any.
--
-- Idempotency: `source_id` is the producer's eventId (a UUID), so a replayed or DLQ-replayed
-- entry inserts nothing new (INSERT ... ON CONFLICT (source_id) DO NOTHING).
--
-- Cost semantics: token counts are NULL when Bedrock reported none. NULL means "unknown", never 0:
-- cost queries must count such rows separately instead of valuing them. Cost is computed at read
-- time against the versioned, append-only bedrock_prices table (migration 005).

-- migrate:up

CREATE TABLE model_usage_events (
  id            bigserial   PRIMARY KEY,
  source_id     text        NOT NULL UNIQUE,
  occurred_at   timestamptz NOT NULL,
  model_id      text        NOT NULL,
  purpose       text        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('ok', 'error')),
  input_tokens  integer     CHECK (input_tokens >= 0),
  output_tokens integer     CHECK (output_tokens >= 0),
  latency_ms    integer     CHECK (latency_ms >= 0),
  received_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX model_usage_events_occurred_at_idx ON model_usage_events (occurred_at);
CREATE INDEX model_usage_events_model_idx ON model_usage_events (model_id, occurred_at);

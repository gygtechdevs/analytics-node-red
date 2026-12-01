-- 001_message_events.sql: one row per message routed by the api-gateway.
--
-- Privacy: no message text and no personal identifiers are stored. `conversation_id` is a
-- SALTED SHA-256 hash computed by the gateway; it only allows counting distinct conversations.
--
-- Idempotency: `source_id` is the envelope eventId, or the stream entry id for legacy entries,
-- so replaying the same event inserts nothing (INSERT ... ON CONFLICT (source_id) DO NOTHING).

-- migrate:up

CREATE TABLE message_events (
  id              bigserial   PRIMARY KEY,
  source_id       text        NOT NULL UNIQUE,
  schema_version  smallint    NOT NULL DEFAULT 1,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  channel         text        NOT NULL,
  channel_name    text,
  conversation_id text        NOT NULL,
  intent          text,
  matched         boolean     NOT NULL,
  tags            text[]      NOT NULL DEFAULT '{}',
  routed_step     text,
  outcome         text        NOT NULL CHECK (outcome IN ('ok', 'no_intent', 'error')),
  node_red_status integer,
  duration_ms     integer     CHECK (duration_ms IS NULL OR duration_ms >= 0)
);

CREATE INDEX message_events_occurred_at_idx ON message_events (occurred_at);
CREATE INDEX message_events_channel_occurred_at_idx ON message_events (channel, occurred_at);
CREATE INDEX message_events_tags_idx ON message_events USING gin (tags);

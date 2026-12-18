-- 009_session_feedback.sql: end-of-session ratings and the per-medio opt-in for collecting them.
--
-- A rating stores no session id: sessions are computed at read time. It belongs to the session of
-- the latest non-anonymous message of the same (channel, source_key, conversation_id) at or before
-- `anchor_at` (and at most 24 hours before it). When several ratings land on one session, the one
-- with the latest `rated_at` counts. `feedback_key` is the idempotency key chosen by the gateway.
--
-- Additive and forward only: instances still running the previous code are unaffected.

-- migrate:up

ALTER TABLE medios ADD COLUMN feedback_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE session_feedback (
  feedback_key    text        PRIMARY KEY,
  channel         text        NOT NULL,
  source_key      text        NOT NULL,
  conversation_id text        NOT NULL,
  rating          text        NOT NULL CHECK (rating IN ('positive', 'negative')),
  anchor_at       timestamptz NOT NULL,
  rated_at        timestamptz NOT NULL
);

CREATE INDEX session_feedback_anchor_idx ON session_feedback (anchor_at);
-- The index on the populated message_events table is built concurrently in migration 011.

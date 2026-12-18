-- 011_message_events_conversation_idx.sql: lookup of the message a session rating belongs to (see 009).
--
-- message_events is populated and in use during the deploy, so the index is built CONCURRENTLY,
-- outside a transaction. Keep this file to that single statement.
-- migrate:concurrent-index message_events_conversation_idx

-- migrate:up

CREATE INDEX CONCURRENTLY IF NOT EXISTS message_events_conversation_idx
  ON message_events (conversation_id, occurred_at);

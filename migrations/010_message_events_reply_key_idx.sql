-- 010_message_events_reply_key_idx.sql: the ON CONFLICT (reply_key) target for tracked events (see 008).
--
-- message_events is populated and in use during the deploy, so the index is built CONCURRENTLY,
-- outside a transaction. Keep this file to that single statement.
-- migrate:concurrent-index message_events_reply_key_idx

-- migrate:up

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS message_events_reply_key_idx
  ON message_events (reply_key) WHERE reply_key IS NOT NULL;

-- 012_handoff_events.sql: derivation of conversations to a human advisor (handoff.* events).
--
-- Append only: one row per event, and episodes are assembled at read time, so events may arrive in
-- any order. `handoff_id` identifies an episode; a 'transferred' row also names the episode it
-- creates (`new_handoff_id`). Lifecycle rows carry no channel or conversation: they inherit them
-- from the 'requested' row of their chain. No free text and no personal data: ids and hashes only.
--
-- Messages exchanged with an advisor are kept apart from message_events: they keep sessions alive
-- but are never bot interactions.

-- migrate:up

CREATE TABLE handoff_events (
  id              bigserial   PRIMARY KEY,
  source_id       text        NOT NULL UNIQUE,
  type            text        NOT NULL CHECK (type IN
                    ('requested', 'rejected', 'assigned', 'first_response', 'transferred', 'closed', 'expired')),
  occurred_at     timestamptz NOT NULL,
  handoff_id      text,
  new_handoff_id  text,
  request_id      text,
  channel         text,
  source_key      text,
  conversation_id text,
  derivation_id   text,
  group_id        text,
  intent          text,
  tags            text[]      NOT NULL DEFAULT '{}',
  reason          text,
  advisor_key     text,
  mode            text
);

CREATE INDEX handoff_events_type_time_idx ON handoff_events (type, occurred_at);
CREATE INDEX handoff_events_handoff_idx ON handoff_events (handoff_id);
CREATE INDEX handoff_events_conversation_idx ON handoff_events (conversation_id, occurred_at);

CREATE TABLE handoff_messages (
  message_key     text        PRIMARY KEY,
  source_id       text        NOT NULL UNIQUE,
  occurred_at     timestamptz NOT NULL,
  channel         text        NOT NULL,
  source_key      text,
  conversation_id text        NOT NULL,
  sender          text        NOT NULL CHECK (sender IN ('client', 'advisor'))
);

CREATE INDEX handoff_messages_time_idx ON handoff_messages (occurred_at);

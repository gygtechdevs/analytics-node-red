-- 008_medios_and_reply_tracking.sql: attribution of events to medios, anonymous traffic and
-- real "answered" tracking.
--
-- Attribution: an event stores only the stable `source_key` (our WhatsApp business account number
-- id, or the public id of a web widget). The medio it belongs to is resolved at READ time by
-- (channel, source_key), so renames and tag edits are reflected, and registering a medio claims
-- the events already stored with its key. No match = unassigned. Rows from before this migration
-- keep NULL.
--
-- Answered: `reply_key` is a salted hash of the inbound message computed by the gateway. NULL = the
-- event was not tracked (historical rows, or tracking is off) and the outcome-based rule applies.
-- Otherwise the event is answered iff `message_replies` holds its key. The unique index (built
-- concurrently in migration 010) makes the retries of one inbound message collapse into a single row.
--
-- Additive and forward only: every new column is nullable or has a default, so instances still
-- running the previous code keep inserting.

-- migrate:up

-- The ALTER needs ACCESS EXCLUSIVE: fail (and let the hook retry) rather than queue live traffic behind it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_events
  ADD COLUMN source_key text,
  ADD COLUMN anonymous  boolean NOT NULL DEFAULT false,
  ADD COLUMN reply_key  text;

CREATE TABLE message_replies (
  reply_key    text        PRIMARY KEY,
  delivered_at timestamptz NOT NULL
);

CREATE TABLE medios (
  id         bigserial   PRIMARY KEY,
  name       text        NOT NULL,
  channel    text        NOT NULL,
  source_key text        NOT NULL,
  tags       text[]      NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, source_key)
);

CREATE UNIQUE INDEX medios_name_idx ON medios (lower(name));

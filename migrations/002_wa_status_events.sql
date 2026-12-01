-- 002_wa_status_events.sql: one row per outbound WhatsApp message, merged from its delivery
-- statuses (sent, delivered, read, failed).
--
-- Privacy: the gateway reduces the destination number to an ISO country code before publishing,
-- so no number (or anything derived from one beyond the country) is stored here.
--
-- Idempotency: the row is keyed by `wamid` and every column merges monotonically (higher status
-- rank wins, earliest timestamps win, first pricing wins, error codes are unioned). Replaying
-- or reordering the same events therefore always converges to the same row.
--
-- Cost semantics: pricing columns and `billable` are NULL when Meta sent no pricing. NULL means
-- "unknown", never "free": cost queries must count such rows separately instead of valuing them at 0.

-- migrate:up

CREATE TABLE wa_status_events (
  id               bigserial   PRIMARY KEY,
  wamid            text        NOT NULL UNIQUE,
  first_source_id  text        NOT NULL,
  latest_status    text        NOT NULL,
  status_rank      smallint    NOT NULL,
  first_status_at  timestamptz NOT NULL,
  billed_at        timestamptz,
  pricing_type     text,
  pricing_category text,
  pricing_model    text,
  billable         boolean,
  country          char(2),
  error_codes      text[]      NOT NULL DEFAULT '{}',
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX wa_status_events_first_status_at_idx ON wa_status_events (first_status_at);
CREATE INDEX wa_status_events_billed_at_idx ON wa_status_events (billed_at) WHERE billed_at IS NOT NULL;

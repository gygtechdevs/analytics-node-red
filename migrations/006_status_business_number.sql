-- 006_status_business_number.sql: which of OUR WhatsApp business numbers sent each message, and
-- Meta's pricing subtype (e.g. free_tier). Needed to count the monthly free service tier per number.
--
-- Privacy: business_number_id is Meta's numeric id of the sender account (value.metadata), never
-- the destination number.
--
-- Forward only. Both columns are nullable on purpose: rows stored before this migration (and events
-- from older producers) keep NULL, which reads as "unknown number" and is reported, never dropped.

-- migrate:up

ALTER TABLE wa_status_events
  ADD COLUMN business_number_id text,
  ADD COLUMN pricing_subtype    text;

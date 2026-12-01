-- 005_bedrock_prices.sql: versioned, append-only Bedrock on-demand token prices (USD per 1,000
-- tokens) plus the verified seed for the two models the intents service uses.
--
-- Same versioning rules as the Meta rate tables (migration 004): a new effective_from affects only
-- later usage, and a mistaken price is superseded by a newer import, never edited or deleted (the
-- prices_append_only trigger function from 004 enforces it).
--
-- Seed provenance: prices taken from the AWS Price List bulk offer for AmazonBedrock in us-east-1
-- (on-demand only; batch, provisioned and cross-region rows are excluded), effectiveDate
-- 2026-11-01:
--   https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json
--   amazon.nova-micro-v1:0        input 0.000035 / output 0.00014 USD per 1K tokens
--   amazon.titan-embed-text-v2:0  input 0.00002 USD per 1K tokens (no output price: embeddings)
-- Usage before 2026-11-01 has no price in force and is reported as unknown, never as 0.
-- Later price changes ship as a newer import (a new row set with its own effective_from).

-- migrate:up

CREATE TABLE bedrock_prices (
  import_id      bigint         NOT NULL REFERENCES price_imports (id),
  model_id       text           NOT NULL,
  region         text           NOT NULL,
  direction      text           NOT NULL CHECK (direction IN ('input', 'output')),
  usd_per_1k     numeric(14, 8) NOT NULL CHECK (usd_per_1k >= 0),
  effective_from date           NOT NULL,
  PRIMARY KEY (import_id, model_id, region, direction)
);

CREATE INDEX bedrock_prices_lookup_idx ON bedrock_prices (model_id, region, direction, effective_from);

CREATE TRIGGER bedrock_prices_append_only BEFORE UPDATE OR DELETE ON bedrock_prices
  FOR EACH ROW EXECUTE FUNCTION prices_append_only();

-- The file hash is derived from a stable label (there is no file): the same label and date can only
-- be seeded once by the (kind, file_sha256, effective_from) unique constraint.
WITH header AS (
  INSERT INTO price_imports (kind, source, file_sha256, filename, currency, effective_from, imported_by, row_count)
  VALUES (
    'bedrock', 'seed',
    encode(sha256(convert_to('seed:AmazonBedrock:us-east-1:2026-11-01', 'UTF8')), 'hex'),
    'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json',
    'USD', DATE '2026-11-01', 'seed', 3
  )
  RETURNING id
)
INSERT INTO bedrock_prices (import_id, model_id, region, direction, usd_per_1k, effective_from)
SELECT header.id, v.model_id, v.region, v.direction, v.usd_per_1k, DATE '2026-11-01'
  FROM header,
       (VALUES
         ('amazon.nova-micro-v1:0', 'us-east-1', 'input', 0.000035),
         ('amazon.nova-micro-v1:0', 'us-east-1', 'output', 0.00014),
         ('amazon.titan-embed-text-v2:0', 'us-east-1', 'input', 0.00002)
       ) AS v (model_id, region, direction, usd_per_1k);

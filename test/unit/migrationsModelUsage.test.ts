import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../../src/infrastructure/db/migrator';

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const read = (name: string): string => readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8');

describe('migration 003_model_usage_events.sql [R-MOD-1, R-MOD-8, S-MOD-5]', () => {
  const sql = read('003_model_usage_events.sql');

  it('is picked up by the runner and orders between 002 and 004', () => {
    const names = loadMigrations(MIGRATIONS_DIR).map((m) => m.name);
    expect(names).toContain('003_model_usage_events.sql');
    expect(names.indexOf('002_wa_status_events.sql')).toBeLessThan(names.indexOf('003_model_usage_events.sql'));
    expect(names.indexOf('003_model_usage_events.sql')).toBeLessThan(names.indexOf('004_prices.sql'));
  });

  it('is idempotent by source_id (the producer eventId)', () => {
    expect(sql).toMatch(/CREATE TABLE model_usage_events/);
    expect(sql).toMatch(/source_id\s+text\s+NOT NULL UNIQUE/);
  });

  it('stores only model, purpose, status, numbers and timestamps', () => {
    const columns = [...sql.matchAll(/^\s{2}([a-z_]+)\s+(?:bigserial|text|timestamptz|integer|smallint)/gm)].map((m) => m[1]);
    expect(columns.sort()).toEqual(
      ['id', 'input_tokens', 'latency_ms', 'model_id', 'occurred_at', 'output_tokens', 'purpose', 'received_at', 'source_id', 'status'].sort(),
    );
    const definitions = sql.split('\n').filter((line) => /^\s{2}[a-z_]+\s/.test(line)).join('\n');
    expect(definitions).toContain('model_id');
    expect(definitions).not.toMatch(/^\s+(text_content|message|prompt|content|body|example|text)\s/im);
  });

  it('keeps token counts nullable (NULL = unknown, never 0) and non-negative', () => {
    expect(sql).toMatch(/input_tokens\s+integer\s+CHECK \(input_tokens >= 0\)/);
    expect(sql).toMatch(/output_tokens\s+integer\s+CHECK \(output_tokens >= 0\)/);
    expect(sql).not.toMatch(/input_tokens\s+integer\s+NOT NULL/);
    expect(sql).toMatch(/status\s+text\s+NOT NULL CHECK \(status IN \('ok', 'error'\)\)/);
  });

  it('indexes the read path (time range, model)', () => {
    expect(sql).toMatch(/CREATE INDEX model_usage_events_occurred_at_idx ON model_usage_events \(occurred_at\)/);
    expect(sql).toMatch(/CREATE INDEX model_usage_events_model_idx ON model_usage_events \(model_id, occurred_at\)/);
  });
});

describe('migration 005_bedrock_prices.sql [R-MOD-5, S-MOD-5, S-MOD-8]', () => {
  const sql = read('005_bedrock_prices.sql');

  it('is picked up by the runner after 004 (it reuses the append-only trigger function)', () => {
    const names = loadMigrations(MIGRATIONS_DIR).map((m) => m.name);
    expect(names.indexOf('004_prices.sql')).toBeLessThan(names.indexOf('005_bedrock_prices.sql'));
    expect(sql).toMatch(/EXECUTE FUNCTION prices_append_only\(\)/);
    expect(sql).not.toMatch(/CREATE FUNCTION prices_append_only/);
  });

  it('versions prices by import, model, region and direction in USD per 1K tokens', () => {
    expect(sql).toMatch(/CREATE TABLE bedrock_prices/);
    expect(sql).toMatch(/import_id\s+bigint\s+NOT NULL REFERENCES price_imports \(id\)/);
    expect(sql).toMatch(/model_id\s+text\s+NOT NULL/);
    expect(sql).toMatch(/region\s+text\s+NOT NULL/);
    expect(sql).toMatch(/direction\s+text\s+NOT NULL CHECK \(direction IN \('input', 'output'\)\)/);
    expect(sql).toMatch(/usd_per_1k\s+numeric\(14, 8\)\s+NOT NULL CHECK \(usd_per_1k >= 0\)/);
    expect(sql).toMatch(/effective_from\s+date\s+NOT NULL/);
    expect(sql).toMatch(/PRIMARY KEY \(import_id, model_id, region, direction\)/);
    expect(sql).toMatch(/CREATE TRIGGER bedrock_prices_append_only BEFORE UPDATE OR DELETE ON bedrock_prices/);
  });

  it('seeds exactly the three verified us-east-1 on-demand prices as source seed (kind bedrock)', () => {
    expect(sql).toMatch(/INSERT INTO price_imports/);
    expect(sql).toMatch(/'bedrock', 'seed'/);
    expect(sql).toContain('https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json');
    const rows = [...sql.matchAll(/\('(amazon\.[a-z0-9.:-]+)', '(us-east-1)', '(input|output)', ([0-9.]+)\)/g)].map((m) => [m[1], m[2], m[3], m[4]]);
    expect(rows).toEqual([
      ['amazon.nova-micro-v1:0', 'us-east-1', 'input', '0.000035'],
      ['amazon.nova-micro-v1:0', 'us-east-1', 'output', '0.00014'],
      ['amazon.titan-embed-text-v2:0', 'us-east-1', 'input', '0.00002'],
    ]);
  });

  it('dates the seed 2026-11-01 (the Price List effectiveDate) and counts its rows', () => {
    expect(sql).toMatch(/DATE '2026-11-01'/);
    expect(sql).toMatch(/\b3\b\s*\)/); // row_count 3
  });

  it('derives the file hash in SQL from a stable seed label instead of a made-up digest', () => {
    expect(sql).toMatch(/encode\(sha256\(convert_to\('[^']+', 'UTF8'\)\), 'hex'\)/);
    const label = /convert_to\('([^']+)', 'UTF8'\)/.exec(sql)?.[1] ?? '';
    expect(createHash('sha256').update(label).digest('hex')).toHaveLength(64); // label is plain text, hashed by PG
  });
});

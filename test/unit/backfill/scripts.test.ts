import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => readFileSync(join(__dirname, '../../..', file), 'utf8');

describe('backfill and parity scripts (thin glue, statically guarded)', () => {
  it('open the intents database read-only', () => {
    expect(read('scripts/backfill-from-intents.ts')).toMatch(/default_transaction_read_only=on/);
    expect(read('scripts/compare-counts.ts')).toMatch(/default_transaction_read_only=on/);
  });

  it('the backfill writes only through the adapter and never switches to apply by default', () => {
    const script = read('scripts/backfill-from-intents.ts');
    expect(script).toMatch(/apply: options\.apply/);
    expect(script).not.toMatch(/apply: true/);
    expect(script).not.toMatch(/\.query\(/); // no raw SQL in the script itself
  });

  it('are exposed as npm scripts', () => {
    const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
    expect(scripts['backfill:intents']).toMatch(/scripts\/backfill-from-intents\.ts/);
    expect(scripts['parity:counts']).toMatch(/scripts\/compare-counts\.ts/);
  });
});

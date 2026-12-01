import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const FORBIDDEN = /phone|recipient/i;

describe('analytics DB privacy [R-ING-7]', () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));

  it('has migrations to check', () => {
    expect(files).toContain('001_message_events.sql');
  });

  it.each(files)('%s never mentions phone or recipient columns', (file) => {
    const offending = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
      .split('\n')
      .filter((line) => FORBIDDEN.test(line));
    expect(offending).toEqual([]);
  });

  it('the pattern catches the identifiers it guards against', () => {
    expect(FORBIDDEN.test('recipient_id text')).toBe(true);
    expect(FORBIDDEN.test('Phone_Number text')).toBe(true);
    expect(FORBIDDEN.test('conversation_id text')).toBe(false);
  });
});

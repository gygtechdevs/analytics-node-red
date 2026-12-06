import { describe, expect, it } from 'vitest';
import { mergeStatus, statusRank, type NewStatusEvent } from '../../src/domain/statusMerge';

const base = (overrides: Partial<NewStatusEvent> = {}): NewStatusEvent => ({
  sourceId: 'e1',
  wamid: 'wamid.1',
  status: 'sent',
  occurredAt: new Date('2026-11-05T10:00:00.000Z'),
  billedAt: null,
  errorCodes: [],
  pricingType: null,
  pricingCategory: null,
  pricingModel: null,
  billable: null,
  country: null,
  businessNumberId: null,
  pricingSubtype: null,
  ...overrides,
});

/** A status carrying pricing: `billedAt` is the instant of that status. */
const priced = (overrides: Partial<NewStatusEvent> = {}) =>
  base({
    pricingType: 'regular',
    pricingCategory: 'utility',
    pricingModel: 'PMP',
    billable: true,
    country: 'AR',
    billedAt: overrides.occurredAt ?? new Date('2026-11-05T10:00:00.000Z'),
    ...overrides,
  });

describe('statusRank', () => {
  it('orders sent < delivered < read < failed and ranks unknown statuses lowest', () => {
    expect(statusRank('sent')).toBeLessThan(statusRank('delivered'));
    expect(statusRank('delivered')).toBeLessThan(statusRank('read'));
    expect(statusRank('read')).toBeLessThan(statusRank('failed'));
    expect(statusRank('deleted')).toBe(0);
  });
});

describe('mergeStatus [S-MSG-12]', () => {
  it('keeps the higher-ranked status regardless of arrival order', () => {
    const delivered = base({ sourceId: 'e2', status: 'delivered' });
    const sent = base({ sourceId: 'e1', status: 'sent' });
    expect(mergeStatus(sent, delivered).status).toBe('delivered');
    expect(mergeStatus(delivered, sent).status).toBe('delivered');
    expect(mergeStatus(base({ status: 'read' }), base({ status: 'delivered' })).status).toBe('read');
  });

  it('failed is terminal: a late delivered/read does not overwrite it', () => {
    const failed = base({ status: 'failed', errorCodes: ['131026'] });
    expect(mergeStatus(failed, base({ status: 'read' })).status).toBe('failed');
    expect(mergeStatus(base({ status: 'read' }), failed).status).toBe('failed');
  });

  it('keeps pricing, country and billable from whichever side carries them (COALESCE)', () => {
    const merged = mergeStatus(base({ status: 'delivered' }), priced({ status: 'sent' }));
    expect(merged).toMatchObject({
      status: 'delivered',
      pricingType: 'regular',
      pricingCategory: 'utility',
      pricingModel: 'PMP',
      billable: true,
      country: 'AR',
    });
    expect(mergeStatus(priced(), base({ status: 'read' }))).toMatchObject({ status: 'read', pricingCategory: 'utility', country: 'AR' });
  });

  it('keeps the first pricing seen: a later, different pricing never rewrites it', () => {
    const first = priced({ pricingCategory: 'utility' });
    const later = priced({ pricingCategory: 'marketing', billable: false, country: 'MX', occurredAt: new Date('2026-11-05T10:00:09.000Z'), sourceId: 'later' });
    for (const merged of [mergeStatus(first, later), mergeStatus(later, first)]) {
      expect(merged).toMatchObject({
        pricingCategory: 'utility',
        billable: true,
        country: 'AR',
        billedAt: new Date('2026-11-05T10:00:00.000Z'),
      });
    }
  });

  it('keeps the earliest timestamp and the sourceId of the earliest event', () => {
    const early = base({ sourceId: 'early', occurredAt: new Date('2026-11-05T09:00:00.000Z') });
    const late = base({ sourceId: 'late', occurredAt: new Date('2026-11-05T11:00:00.000Z') });
    for (const merged of [mergeStatus(early, late), mergeStatus(late, early)]) {
      expect(merged.occurredAt).toEqual(new Date('2026-11-05T09:00:00.000Z'));
      expect(merged.sourceId).toBe('early');
    }
  });

  it('unions error codes without duplicates, sorted', () => {
    const merged = mergeStatus(base({ errorCodes: ['131047', '131026'] }), base({ errorCodes: ['131026', '130429'] }));
    expect(merged.errorCodes).toEqual(['130429', '131026', '131047']);
  });

  it('is commutative, associative and idempotent (replay safe)', () => {
    const a = priced({ sourceId: 'a', status: 'sent', occurredAt: new Date('2026-11-05T10:00:00Z'), country: null });
    const b = base({ sourceId: 'b', status: 'delivered', occurredAt: new Date('2026-11-05T10:00:05Z'), country: 'AR' });
    const c = base({ sourceId: 'c', status: 'read', occurredAt: new Date('2026-11-05T10:01:00Z'), errorCodes: ['1'] });
    const left = mergeStatus(mergeStatus(a, b), c);
    expect(mergeStatus(a, mergeStatus(b, c))).toEqual(left);
    expect(mergeStatus(c, mergeStatus(b, a))).toEqual(left);
    expect(mergeStatus(left, left)).toEqual(left);
    expect(mergeStatus(left, a)).toEqual(left);
    expect(left).toMatchObject({ status: 'read', pricingCategory: 'utility', country: 'AR', errorCodes: ['1'] });
  });
});

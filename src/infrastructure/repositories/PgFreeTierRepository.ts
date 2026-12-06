import type { Pool } from 'pg';
import type { ServiceGroup } from '../../domain/freeTier';
import type { FreeTierRepository } from '../../domain/repositories/FreeTierRepository';
import type { MetaCostRange } from '../../domain/repositories/MetaCostRepository';

interface Row {
  business_number_id: string | null;
  pricing_category: string | null;
  pricing_type: string | null;
  pricing_subtype: string | null;
  billable: boolean | null;
  messages: number | string;
}

/**
 * wa_status_events holds one row per wamid, so repeated sent/delivered/read statuses count once.
 * A message belongs to the month of its pricing status (`billed_at`), else of its first status.
 */
const AGGREGATE_SQL = `
  SELECT business_number_id, pricing_category, pricing_type, pricing_subtype, billable, count(*)::int AS messages
    FROM wa_status_events
   WHERE ((billed_at >= $1 AND billed_at < $2)
          OR (billed_at IS NULL AND first_status_at >= $1 AND first_status_at < $2))
     AND latest_status <> 'failed'
     AND (pricing_category IS NULL OR lower(btrim(pricing_category)) = 'service')
   GROUP BY 1, 2, 3, 4, 5`;

export class PgFreeTierRepository implements FreeTierRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async aggregate(range: MetaCostRange): Promise<ServiceGroup[]> {
    const { rows } = await this.pool.query<Row>(AGGREGATE_SQL, [range.from, range.to]);
    return rows.map((r) => ({
      numberId: r.business_number_id,
      category: r.pricing_category,
      pricingType: r.pricing_type,
      pricingSubtype: r.pricing_subtype,
      billable: r.billable,
      messages: Number(r.messages),
    }));
  }
}

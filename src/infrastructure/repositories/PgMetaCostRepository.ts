import type { Pool } from 'pg';
import type { CostGroup } from '../../domain/metaCost';
import type { MetaCostRange, MetaCostRepository } from '../../domain/repositories/MetaCostRepository';

interface Row {
  day: string;
  country: string | null;
  pricing_category: string | null;
  pricing_type: string | null;
  billable: boolean | null;
  messages: number | string;
}

/**
 * A message is placed on the UTC day of its pricing status (`billed_at`), else of its first status.
 * The range is written as two index-friendly branches instead of one COALESCE expression.
 */
const AGGREGATE_SQL = `
  SELECT to_char((COALESCE(billed_at, first_status_at) AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
         country, pricing_category, pricing_type, billable, count(*)::int AS messages
    FROM wa_status_events
   WHERE (billed_at >= $1 AND billed_at < $2)
      OR (billed_at IS NULL AND first_status_at >= $1 AND first_status_at < $2)
   GROUP BY 1, 2, 3, 4, 5`;

export class PgMetaCostRepository implements MetaCostRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async aggregate(range: MetaCostRange): Promise<CostGroup[]> {
    const { rows } = await this.pool.query<Row>(AGGREGATE_SQL, [range.from, range.to]);
    return rows.map((r) => ({
      day: r.day,
      country: r.country,
      category: r.pricing_category,
      pricingType: r.pricing_type,
      billable: r.billable,
      messages: Number(r.messages),
    }));
  }
}

import type { Pool } from 'pg';
import type { StatusEventRepository } from '../../domain/repositories/StatusEventRepository';
import { statusRank, type NewStatusEvent } from '../../domain/statusMerge';

const COLUMNS = [
  'wamid',
  'first_source_id',
  'latest_status',
  'status_rank',
  'first_status_at',
  'billed_at',
  'pricing_type',
  'pricing_category',
  'pricing_model',
  'billable',
  'country',
  'error_codes',
  'business_number_id',
  'pricing_subtype',
] as const;

const T = 'wa_status_events';

/** Pricing comes from the earliest status that carries it; the stored row wins a tie. */
const TAKE_INCOMING_PRICING = `(EXCLUDED.billed_at IS NOT NULL AND (${T}.billed_at IS NULL OR EXCLUDED.billed_at < ${T}.billed_at))`;
const pricingColumn = (column: string): string =>
  `${column} = CASE WHEN ${TAKE_INCOMING_PRICING} THEN EXCLUDED.${column} ELSE ${T}.${column} END`;

/** Mirrors `mergeStatus` (src/domain/statusMerge.ts) as a single atomic upsert. */
const MERGE = [
  `latest_status = CASE WHEN EXCLUDED.status_rank > ${T}.status_rank THEN EXCLUDED.latest_status ELSE ${T}.latest_status END`,
  `status_rank = GREATEST(${T}.status_rank, EXCLUDED.status_rank)`,
  `first_source_id = CASE WHEN EXCLUDED.first_status_at < ${T}.first_status_at THEN EXCLUDED.first_source_id ELSE ${T}.first_source_id END`,
  `first_status_at = LEAST(${T}.first_status_at, EXCLUDED.first_status_at)`,
  `billed_at = LEAST(${T}.billed_at, EXCLUDED.billed_at)`,
  pricingColumn('pricing_type'),
  pricingColumn('pricing_category'),
  pricingColumn('pricing_model'),
  pricingColumn('billable'),
  pricingColumn('pricing_subtype'),
  `business_number_id = COALESCE(${T}.business_number_id, EXCLUDED.business_number_id)`,
  `country = CASE WHEN ${TAKE_INCOMING_PRICING} THEN COALESCE(EXCLUDED.country, ${T}.country) ELSE COALESCE(${T}.country, EXCLUDED.country) END`,
  `error_codes = ARRAY(SELECT DISTINCT code FROM unnest(${T}.error_codes || EXCLUDED.error_codes) AS code ORDER BY code)`,
  'updated_at = now()',
].join(',\n         ');

export class PgStatusEventRepository implements StatusEventRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async upsertMany(events: NewStatusEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const values: unknown[] = [];
    const rows = events.map((e, row) => {
      values.push(
        e.wamid,
        e.sourceId,
        e.status,
        statusRank(e.status),
        e.occurredAt,
        e.billedAt,
        e.pricingType,
        e.pricingCategory,
        e.pricingModel,
        e.billable,
        e.country,
        e.errorCodes,
        e.businessNumberId,
        e.pricingSubtype
      );
      return `(${COLUMNS.map((_, col) => `$${row * COLUMNS.length + col + 1}`).join(', ')})`;
    });
    const result = await this.pool.query<{ inserted: boolean }>(
      `INSERT INTO ${T} (${COLUMNS.join(', ')}) VALUES ${rows.join(', ')}
       ON CONFLICT (wamid) DO UPDATE SET
         ${MERGE}
       RETURNING (xmax = 0) AS inserted`,
      values
    );
    return result.rows.filter((r) => r.inserted).length;
  }
}

import type { Pool } from 'pg';
import type { BedrockPriceRepository, BedrockPriceRow } from '../../domain/repositories/BedrockPriceRepository';

/** `effective_from` is read as text: a `date` column would otherwise be shifted by the server time zone. */
export class PgBedrockPriceRepository implements BedrockPriceRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async listPrices(): Promise<BedrockPriceRow[]> {
    const { rows } = await this.pool.query<{
      import_id: string;
      model_id: string;
      region: string;
      direction: 'input' | 'output';
      usd_per_1k: string;
      effective_from: string;
    }>('SELECT import_id, model_id, region, direction, usd_per_1k, effective_from::text AS effective_from FROM bedrock_prices');
    return rows.map((r) => ({
      importId: Number(r.import_id),
      modelId: r.model_id,
      region: r.region,
      direction: r.direction,
      usdPer1k: Number(r.usd_per_1k),
      effectiveFrom: r.effective_from,
    }));
  }
}

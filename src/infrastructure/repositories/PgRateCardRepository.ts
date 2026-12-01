import type { Pool } from 'pg';
import type {
  NewRateImport,
  RateCardRepository,
  RateImportRecord,
  RateRow,
  SaveImportResult,
} from '../../domain/repositories/RateCardRepository';

const RATE_COLUMNS = ['import_id', 'market', 'category', 'currency', 'rate_usd', 'effective_from'] as const;

/** `effective_from` is read as text: a `date` column would otherwise be shifted by the server time zone. */
export class PgRateCardRepository implements RateCardRepository {
  constructor(private readonly pool: Pick<Pool, 'query' | 'connect'>) {}

  async listMarkets(): Promise<string[]> {
    const { rows } = await this.pool.query<{ market: string }>('SELECT DISTINCT market FROM country_market ORDER BY market');
    return rows.map((r) => r.market);
  }

  async listCountryMarkets(): Promise<Map<string, string>> {
    const { rows } = await this.pool.query<{ country: string; market: string }>('SELECT country, market FROM country_market');
    return new Map(rows.map((r) => [r.country, r.market]));
  }

  async saveImport(input: NewRateImport): Promise<SaveImportResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const header = await client.query<{ id: string }>(
        `INSERT INTO price_imports (kind, source, file_sha256, filename, currency, effective_from, imported_by, row_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (kind, file_sha256, effective_from) DO NOTHING
         RETURNING id`,
        ['meta', 'upload', input.sha256, input.filename, input.currency, input.effectiveFrom, input.importedBy, input.rates.length],
      );
      const created = header.rows[0];
      if (!created) {
        await client.query('ROLLBACK');
        return { status: 'duplicate' };
      }
      const importId = Number(created.id);
      const values: unknown[] = [];
      const rows = input.rates.map((rate, row) => {
        values.push(importId, rate.market, rate.category, input.currency, rate.rateUsd, input.effectiveFrom);
        return `(${RATE_COLUMNS.map((_, col) => `$${row * RATE_COLUMNS.length + col + 1}`).join(', ')})`;
      });
      await client.query(`INSERT INTO wa_rates (${RATE_COLUMNS.join(', ')}) VALUES ${rows.join(', ')}`, values);
      await client.query('COMMIT');
      return { status: 'created', importId };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listImports(): Promise<RateImportRecord[]> {
    const { rows } = await this.pool.query<{
      id: string;
      filename: string;
      file_sha256: string;
      currency: 'USD';
      effective_from: string;
      imported_by: string;
      imported_at: Date;
      row_count: number;
    }>(
      `SELECT id, filename, file_sha256, currency, effective_from::text AS effective_from, imported_by, imported_at, row_count
         FROM price_imports WHERE kind = 'meta' ORDER BY imported_at DESC, id DESC`,
    );
    return rows.map((r) => ({
      id: Number(r.id),
      filename: r.filename,
      sha256: r.file_sha256,
      currency: r.currency,
      effectiveFrom: r.effective_from,
      importedBy: r.imported_by,
      importedAt: r.imported_at.toISOString(),
      rowCount: r.row_count,
    }));
  }

  async listRates(): Promise<RateRow[]> {
    const { rows } = await this.pool.query<{
      import_id: string;
      market: string;
      category: string;
      rate_usd: string;
      effective_from: string;
    }>('SELECT import_id, market, category, rate_usd, effective_from::text AS effective_from FROM wa_rates');
    return rows.map((r) => ({
      importId: Number(r.import_id),
      market: r.market,
      category: r.category,
      rateUsd: Number(r.rate_usd),
      effectiveFrom: r.effective_from,
    }));
  }
}

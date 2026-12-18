import type { Pool } from 'pg';
import {
  MedioConflictError,
  type Medio,
  type MedioInput,
  type MedioRepository,
} from '../../domain/repositories/MedioRepository';

const COLUMNS = `id::text AS id, name, channel, source_key AS "sourceKey", tags, feedback_enabled AS "feedbackEnabled"`;
const UNIQUE_VIOLATION = '23505';

async function withConflicts<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === UNIQUE_VIOLATION) throw new MedioConflictError();
    throw error;
  }
}

export class PgMedioRepository implements MedioRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async list(): Promise<Medio[]> {
    const result = await this.pool.query<Medio>(`SELECT ${COLUMNS} FROM medios ORDER BY lower(name), id`);
    return result.rows;
  }

  create(input: MedioInput): Promise<Medio> {
    return withConflicts(async () => {
      const result = await this.pool.query<Medio>(
        `INSERT INTO medios (name, channel, source_key, tags, feedback_enabled) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
        [input.name, input.channel, input.sourceKey, input.tags, input.feedbackEnabled ?? false]
      );
      return result.rows[0] as Medio;
    });
  }

  update(id: string, input: MedioInput): Promise<Medio | null> {
    return withConflicts(async () => {
      const result = await this.pool.query<Medio>(
        `UPDATE medios SET name = $2, channel = $3, source_key = $4, tags = $5,
                feedback_enabled = coalesce($6::boolean, feedback_enabled), updated_at = now()
          WHERE id = $1::bigint RETURNING ${COLUMNS}`,
        [id, input.name, input.channel, input.sourceKey, input.tags, input.feedbackEnabled ?? null]
      );
      return result.rows[0] ?? null;
    });
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM medios WHERE id = $1::bigint', [id]);
    return (result.rowCount ?? 0) > 0;
  }
}

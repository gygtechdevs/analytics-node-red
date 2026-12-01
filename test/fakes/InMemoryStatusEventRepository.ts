import type { StatusEventRepository } from '../../src/domain/repositories/StatusEventRepository';
import { mergeStatus, type NewStatusEvent } from '../../src/domain/statusMerge';

/** In-memory repository with the same UNIQUE(wamid) + monotonic-merge semantics as Postgres. */
export class InMemoryStatusEventRepository implements StatusEventRepository {
  readonly rows = new Map<string, NewStatusEvent>();
  /** When set, upsertMany rejects (simulates the database being down). */
  failWith: Error | null = null;

  async upsertMany(events: NewStatusEvent[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const event of events) {
      const existing = this.rows.get(event.wamid);
      if (existing) {
        this.rows.set(event.wamid, mergeStatus(existing, event));
      } else {
        this.rows.set(event.wamid, event);
        inserted += 1;
      }
    }
    return inserted;
  }
}

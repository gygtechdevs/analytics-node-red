import type { NewStatusEvent } from '../statusMerge';

export interface StatusEventRepository {
  /**
   * Upserts statuses keyed by wamid with the monotonic merge of `mergeStatus`. The batch must hold
   * at most one event per wamid. Returns the number of rows newly created (merges do not count).
   */
  upsertMany(events: NewStatusEvent[]): Promise<number>;
}

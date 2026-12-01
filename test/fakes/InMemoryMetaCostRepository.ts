import type { CostGroup } from '../../src/domain/metaCost';
import type { MetaCostRange, MetaCostRepository } from '../../src/domain/repositories/MetaCostRepository';

/** Holds pre-aggregated groups and applies the same [from, to) day window as the SQL. */
export class InMemoryMetaCostRepository implements MetaCostRepository {
  constructor(private readonly groups: CostGroup[] = []) {}

  async aggregate(range: MetaCostRange): Promise<CostGroup[]> {
    const from = range.from.toISOString().slice(0, 10);
    const to = range.to.toISOString().slice(0, 10);
    return this.groups.filter((g) => g.day >= from && g.day < to);
  }
}

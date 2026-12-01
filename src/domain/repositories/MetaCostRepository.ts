import type { CostGroup } from '../metaCost';

/** Half-open [from, to) instants (UTC day boundaries). */
export interface MetaCostRange {
  from: Date;
  to: Date;
}

/** Read side of wa_status_events. Pricing is applied by the domain, never in SQL or at ingest. */
export interface MetaCostRepository {
  aggregate(range: MetaCostRange): Promise<CostGroup[]>;
}

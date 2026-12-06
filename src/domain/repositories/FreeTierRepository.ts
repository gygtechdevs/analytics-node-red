import type { ServiceGroup } from '../freeTier';
import type { MetaCostRange } from './MetaCostRepository';

/** Read side of wa_status_events for the free tier: service and unpriced messages, failed ones excluded. */
export interface FreeTierRepository {
  aggregate(range: MetaCostRange): Promise<ServiceGroup[]>;
}

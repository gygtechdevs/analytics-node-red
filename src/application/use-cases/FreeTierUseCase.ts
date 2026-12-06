import { summarizeFreeTier, type FreeTierLimits } from '../../domain/freeTier';
import type { FreeTierRepository } from '../../domain/repositories/FreeTierRepository';
import { monthInTimeZone } from '../monthWindow';

export interface FreeTierConfig extends FreeTierLimits {
  /** Timezone of the Meta messaging account: the tier resets at 00:00 there. */
  timeZone: string;
}

/** Free service messages used in the current billing month, per business number. */
export class FreeTierUseCase {
  constructor(
    private readonly repository: FreeTierRepository,
    private readonly config: FreeTierConfig,
    private readonly now: () => Date,
  ) {}

  async execute() {
    const { timeZone, limit, warningPercent } = this.config;
    const window = monthInTimeZone(this.now(), timeZone);
    const groups = await this.repository.aggregate({ from: window.start, to: window.end });
    return {
      month: window.month,
      timeZone,
      limit,
      warningPercent,
      numbers: summarizeFreeTier(groups, { limit, warningPercent }),
    };
  }
}

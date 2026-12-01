/**
 * Parity check for the cutover (S-ING-8): per-UTC-day event counts must be IDENTICAL in the intents
 * and analytics databases (zero tolerance). Read-only on both sides; pure diff over two ports.
 */
export interface DailyCountSource {
  /** UTC day (YYYY-MM-DD) -> number of message_events with occurred_at in [from, toExclusive). */
  dailyCounts(from: Date, toExclusive: Date): Promise<Map<string, number>>;
}

export interface DayComparison {
  day: string;
  intents: number;
  analytics: number;
  /** analytics - intents */
  diff: number;
}

export interface ComparisonResult {
  ok: boolean;
  mismatches: number;
  days: DayComparison[];
}

export function diffDailyCounts(intents: Map<string, number>, analytics: Map<string, number>): ComparisonResult {
  const days = [...new Set([...intents.keys(), ...analytics.keys()])].sort().map((day) => {
    const a = intents.get(day) ?? 0;
    const b = analytics.get(day) ?? 0;
    return { day, intents: a, analytics: b, diff: b - a };
  });
  const mismatches = days.filter((d) => d.diff !== 0).length;
  return { ok: mismatches === 0, mismatches, days };
}

const DAY_MS = 86_400_000;

export async function compareDailyCounts(options: {
  intents: DailyCountSource;
  analytics: DailyCountSource;
  from: Date;
  toExclusive: Date;
}): Promise<ComparisonResult> {
  const { from, toExclusive } = options;
  if (from.getTime() % DAY_MS !== 0 || toExclusive.getTime() % DAY_MS !== 0) {
    throw new Error('The range must be whole UTC days (00:00:00Z boundaries)');
  }
  if (from.getTime() >= toExclusive.getTime()) {
    throw new Error('from must be before the exclusive end of the range');
  }
  const [intents, analytics] = await Promise.all([
    options.intents.dailyCounts(from, toExclusive),
    options.analytics.dailyCounts(from, toExclusive),
  ]);
  return diffDailyCounts(intents, analytics);
}

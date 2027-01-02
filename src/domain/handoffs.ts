/** A closed episode followed by another advisor request (accepted or not) within this time is a recontact. */
export const RECONTACT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Hours of the handoff reports are local to the advisors. */
export const HANDOFF_TIME_ZONE = 'America/Argentina/Buenos_Aires';

/** Linear interpolation between closest ranks, as Postgres percentile_cont. Null without samples. */
export function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const low = sorted[Math.floor(position)] as number;
  const high = sorted[Math.ceil(position)] as number;
  return low + (high - low) * (position - Math.floor(position));
}

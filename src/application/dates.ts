import { ApplicationError } from './errors/ApplicationError';

export const DAY_MS = 86_400_000;

/** Strict YYYY-MM-DD (a real calendar day) -> UTC midnight; anything else is a 400. */
export const parseDay = (value: unknown, field: string): Date => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ApplicationError(`${field} must be a date in YYYY-MM-DD format`, 400);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new ApplicationError(`${field} is not a valid date`, 400);
  }
  return date;
};

export const startOfUtcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 30;

export interface DateWindow {
  /** First UTC day (00:00Z). */
  start: Date;
  /** Day after the last UTC day (exclusive). */
  end: Date;
  days: number;
}

/** from/to (YYYY-MM-DD, inclusive) -> window; defaults to the last 30 days ending today (UTC). Shared by every read endpoint. */
export function resolveDateWindow(query: { from?: unknown; to?: unknown }, now: Date): DateWindow {
  const today = startOfUtcDay(now);
  const hasFrom = query.from !== undefined && query.from !== '';
  const hasTo = query.to !== undefined && query.to !== '';
  const lastDay = hasTo ? parseDay(query.to, 'to') : today;
  const firstDay = hasFrom ? parseDay(query.from, 'from') : new Date(lastDay.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  if (firstDay > lastDay) throw new ApplicationError('from must not be after to', 400);
  const days = Math.round((lastDay.getTime() - firstDay.getTime()) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) throw new ApplicationError(`date range must not exceed ${MAX_RANGE_DAYS} days`, 400);
  return { start: firstDay, end: new Date(lastDay.getTime() + DAY_MS), days };
}

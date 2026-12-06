/** A calendar month as a half-open [start, end) range of instants. */
export interface MonthWindow {
  /** YYYY-MM. */
  month: string;
  start: Date;
  end: Date;
}

const label = (year: number, month: number): string => `${year}-${String(month).padStart(2, '0')}`;

export function utcMonth(now: Date): MonthWindow {
  const year = now.getUTCFullYear();
  const index = now.getUTCMonth();
  return { month: label(year, index + 1), start: new Date(Date.UTC(year, index, 1)), end: new Date(Date.UTC(year, index + 1, 1)) };
}

/** Wall-clock fields of an instant in a timezone. Throws RangeError for an unknown timezone. */
function wallClock(instant: number, timeZone: string): Record<string, number> {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, Number(part.value)]));
}

function offsetAt(instant: number, timeZone: string): number {
  const w = wallClock(instant, timeZone);
  return Date.UTC(w.year!, w.month! - 1, w.day!, w.hour!, w.minute!, w.second!) - instant;
}

/** The instant of 00:00 on the first day of a month (`monthIndex` may overflow into the next year). */
function monthStart(year: number, monthIndex: number, timeZone: string): Date {
  const wall = Date.UTC(year, monthIndex, 1);
  // Second pass corrects a daylight-saving change between the guess and the real instant.
  const guess = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(guess, timeZone));
}

export function monthInTimeZone(now: Date, timeZone: string): MonthWindow {
  const { year, month } = wallClock(now.getTime(), timeZone);
  return {
    month: label(year!, month!),
    start: monthStart(year!, month! - 1, timeZone),
    end: monthStart(year!, month!, timeZone),
  };
}

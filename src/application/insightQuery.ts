import {
  FEEDBACK_FILTERS,
  UNASSIGNED_MEDIO,
  type FeedbackFilter,
  type InsightFilter,
} from '../domain/repositories/MessageEventRepository';
import { DAY_MS, resolveDateWindow, type DateWindow } from './dates';
import { ApplicationError } from './errors/ApplicationError';
import { CHANNEL_PATTERN } from './handlers/RoutedHandler';
import { MAX_TAG_LENGTH, MEDIO_ID } from './use-cases/MediosUseCases';

export interface RawQuery {
  from?: unknown;
  to?: unknown;
  channel?: unknown;
  medio?: unknown;
  condicion?: unknown;
  feedback?: unknown;
  limit?: unknown;
}

export interface Window extends DateWindow {
  channel?: string | undefined;
}

/** The date range and channel every read endpoint takes. */
export function parseWindow(query: RawQuery, now: Date): Window {
  const { start, end, days } = resolveDateWindow(query, now);
  let channel: string | undefined;
  if (query.channel !== undefined && query.channel !== '') {
    if (typeof query.channel !== 'string' || !CHANNEL_PATTERN.test(query.channel)) {
      throw new ApplicationError('channel is invalid', 400);
    }
    channel = query.channel;
  }
  return { start, end, days, channel };
}

/** The window plus the medio, condicion and feedback filters of the insight endpoints. */
export function parseInsightWindow(query: RawQuery, now: Date) {
  const w = parseWindow(query, now);
  let medio: string | undefined;
  if (query.medio !== undefined && query.medio !== '') {
    if (typeof query.medio !== 'string' || (query.medio !== UNASSIGNED_MEDIO && !MEDIO_ID.test(query.medio))) {
      throw new ApplicationError('medio is invalid', 400);
    }
    medio = query.medio;
  }
  let condicion: string | undefined;
  if (query.condicion !== undefined && query.condicion !== '') {
    if (typeof query.condicion !== 'string' || query.condicion.length > MAX_TAG_LENGTH || /[\u0000-\u001f]/.test(query.condicion)) {
      throw new ApplicationError('condicion is invalid', 400);
    }
    condicion = query.condicion;
  }
  let feedback: FeedbackFilter | undefined;
  if (query.feedback !== undefined && query.feedback !== '') {
    if (!(FEEDBACK_FILTERS as readonly unknown[]).includes(query.feedback)) {
      throw new ApplicationError(`feedback must be one of ${FEEDBACK_FILTERS.join(', ')}`, 400);
    }
    feedback = query.feedback as FeedbackFilter;
  }
  const current: InsightFilter = { from: w.start, to: w.end, channel: w.channel, medio, condicion, feedback };
  const previous: InsightFilter = { ...current, from: new Date(w.start.getTime() - w.days * DAY_MS), to: w.start };
  const dates = Array.from({ length: w.days }, (_, i) =>
    new Date(w.start.getTime() + i * DAY_MS).toISOString().slice(0, 10),
  );
  return { current, previous, dates };
}

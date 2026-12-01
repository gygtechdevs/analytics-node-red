import { parseEnvelope, type Envelope } from '../../domain/envelope';
import { logError, logInfo, logWarn } from '../../shared/logger';
import type { EventHandler } from '../handlers/EventHandler';
import type { IStreamBus, StreamEntry } from '../ports/IStreamBus';
import type { EntryOutcome } from '../streams/StreamConsumer';
import { ANALYTICS_DLQ_STREAM } from '../streams/streamNames';

export interface IngestBatchDeps {
  bus: IStreamBus;
  /** Registry keyed by `type@schemaVersion`. */
  handlers: Record<string, EventHandler>;
  deadLetterStream?: string;
}

/**
 * Dispatches a batch by `type@schemaVersion` to its handler. Bad entries are dead-lettered with
 * their raw fields and a reason, and acked; a failing handler leaves only its own entries pending.
 */
export class IngestBatchUseCase {
  private readonly deadLetterStream: string;

  constructor(private readonly deps: IngestBatchDeps) {
    this.deadLetterStream = deps.deadLetterStream ?? ANALYTICS_DLQ_STREAM;
  }

  async handle(entries: StreamEntry[]): Promise<EntryOutcome[]> {
    const outcomes: EntryOutcome[] = entries.map(() => 'ack');
    const groups = new Map<string, Array<{ index: number; envelope: Envelope }>>();
    const counts = { inserted: 0, dead: 0, retry: 0 };

    for (const [index, entry] of entries.entries()) {
      const parsed = parseEnvelope(entry);
      if (!parsed.ok) {
        await this.deadLetter(entry, parsed.reason, outcomes, index, counts);
        continue;
      }
      const key = `${parsed.envelope.type}@${parsed.envelope.schemaVersion}`;
      if (!this.deps.handlers[key]) {
        await this.deadLetter(entry, 'no handler registered', outcomes, index, counts);
        continue;
      }
      groups.set(key, [...(groups.get(key) ?? []), { index, envelope: parsed.envelope }]);
    }

    for (const [key, items] of groups) {
      try {
        const result = await (this.deps.handlers[key] as EventHandler).handle(items.map((i) => i.envelope));
        counts.inserted += result.inserted;
        for (const [position, item] of items.entries()) {
          const outcome = result.outcomes[position];
          if (outcome?.outcome === 'dead') {
            await this.deadLetter(entries[item.index] as StreamEntry, outcome.reason, outcomes, item.index, counts);
          }
        }
      } catch (error) {
        logError('ingest.handler_failed', error, { handler: key, entries: items.length });
        for (const item of items) outcomes[item.index] = 'retry';
        counts.retry += items.length;
      }
    }

    const acked = outcomes.filter((o) => o === 'ack').length - counts.dead;
    logInfo('ingest.batch', {
      entries: entries.length,
      inserted: counts.inserted,
      duplicates: Math.max(0, acked - counts.inserted),
      dead: counts.dead,
      retry: counts.retry,
    });
    return outcomes;
  }

  private async deadLetter(
    entry: StreamEntry,
    reason: string,
    outcomes: EntryOutcome[],
    index: number,
    counts: { dead: number; retry: number }
  ): Promise<void> {
    try {
      await this.deps.bus.add(this.deadLetterStream, {
        ...entry.fields,
        _originalId: entry.id,
        _reason: reason,
        _deliveries: String(entry.deliveries),
      });
      logWarn('ingest.dead_letter', { id: entry.id, reason });
      outcomes[index] = 'ack';
      counts.dead += 1;
    } catch (error) {
      // The DLQ write failed: keep the entry pending rather than losing it.
      logError('ingest.dead_letter_failed', error, { id: entry.id, reason });
      outcomes[index] = 'retry';
      counts.retry += 1;
    }
  }
}

import { logError, logWarn } from '../../shared/logger';
import type { IStreamBus, StreamEntry } from '../ports/IStreamBus';
import { DLQ_SUFFIX } from './streamNames';

/** What to do with a processed entry. `retry` leaves it pending for redelivery. */
export type EntryOutcome = 'ack' | 'retry' | 'dead';

export interface StreamConsumerOptions {
  bus: IStreamBus;
  stream: string;
  group: string;
  consumer: string;
  /** Returns one outcome per entry, in the same order. A throw retries the whole batch. */
  handle: (entries: StreamEntry[]) => Promise<EntryOutcome[]>;
  /** Id the group is created at when missing (default "0"). Ignored for an existing group. */
  groupStartId?: string;
  /** Entries per read (default 10). */
  batchSize?: number;
  /** Max wait on an empty stream (default 1000). */
  blockMs?: number;
  /** Pending entries idle this long are reclaimed (default 30000). */
  claimMinIdleMs?: number;
  /** After this many deliveries a failing entry moves to the DLQ (default 5). */
  maxDeliveries?: number;
  deadLetterStream?: string;
  /** Pause after an empty poll / a bus error (default 0 / 1000). */
  idleDelayMs?: number;
  errorDelayMs?: number;
}

/** Adapts a per-entry handler: entries run sequentially (order kept); a throw means retry. */
export function perEntry(
  handler: (entry: StreamEntry) => Promise<EntryOutcome>
): (entries: StreamEntry[]) => Promise<EntryOutcome[]> {
  return async (entries) => {
    const outcomes: EntryOutcome[] = [];
    for (const entry of entries) {
      try {
        outcomes.push(await handler(entry));
      } catch (error) {
        logError('stream.handler_failed', error, { id: entry.id });
        outcomes.push('retry');
      }
    }
    return outcomes;
  };
}

/**
 * At-least-once consumer-group loop: reclaims stale pending entries, reads new ones, acks
 * only after the handler succeeds, and dead-letters entries that reach `maxDeliveries`.
 */
export class StreamConsumer {
  private running = false;
  private loop: Promise<void> | null = null;
  private ready = false;

  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly claimMinIdleMs: number;
  private readonly maxDeliveries: number;
  private readonly deadLetterStream: string;
  private readonly idleDelayMs: number;
  private readonly errorDelayMs: number;

  constructor(private readonly options: StreamConsumerOptions) {
    this.batchSize = options.batchSize ?? 10;
    this.blockMs = options.blockMs ?? 1000;
    this.claimMinIdleMs = options.claimMinIdleMs ?? 30000;
    this.maxDeliveries = options.maxDeliveries ?? 5;
    this.deadLetterStream =
      options.deadLetterStream ?? `${options.stream}${DLQ_SUFFIX}`;
    this.idleDelayMs = options.idleDelayMs ?? 0;
    this.errorDelayMs = options.errorDelayMs ?? 1000;
  }

  /** Processes one round (stale pending first, then new entries). Returns entries seen. */
  async poll(): Promise<number> {
    const { bus, stream, group, consumer } = this.options;
    if (!this.ready) {
      await bus.ensureGroup(stream, group, this.options.groupStartId);
      this.ready = true;
    }

    const stale = await bus.claimStale(stream, group, consumer, {
      minIdleMs: this.claimMinIdleMs,
      count: this.batchSize,
    });
    const fresh = await bus.readGroup(stream, group, consumer, {
      count: this.batchSize,
      blockMs: stale.length > 0 ? 0 : this.blockMs,
    });

    const toAck: string[] = [];
    const work: StreamEntry[] = [];
    for (const entry of [...stale, ...fresh]) {
      if (entry.deliveries > this.maxDeliveries) {
        await this.deadLetter(entry, 'max_deliveries_exceeded');
        toAck.push(entry.id);
      } else {
        work.push(entry);
      }
    }

    if (work.length > 0) {
      let outcomes: EntryOutcome[];
      try {
        outcomes = await this.options.handle(work);
      } catch (error) {
        logError('stream.batch_failed', error, { stream });
        outcomes = work.map(() => 'retry' as const);
      }
      for (const [index, entry] of work.entries()) {
        const outcome = outcomes[index] ?? 'retry';
        if (outcome === 'ack') {
          toAck.push(entry.id);
        } else if (outcome === 'dead') {
          await this.deadLetter(entry, 'rejected');
          toAck.push(entry.id);
        } else if (entry.deliveries >= this.maxDeliveries) {
          await this.deadLetter(entry, 'max_deliveries_exceeded');
          toAck.push(entry.id);
        }
      }
    }

    if (toAck.length > 0) await bus.ack(stream, group, toAck);
    return stale.length + fresh.length;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    this.loop = null;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        const seen = await this.poll();
        if (seen === 0 && this.idleDelayMs > 0) await sleep(this.idleDelayMs);
      } catch (error) {
        logError('stream.poll_failed', error, { stream: this.options.stream });
        await sleep(this.errorDelayMs);
      }
    }
  }

  private async deadLetter(entry: StreamEntry, reason: string): Promise<void> {
    logWarn('stream.dead_letter', {
      stream: this.options.stream,
      id: entry.id,
      reason,
      deliveries: entry.deliveries,
    });
    await this.options.bus.add(this.deadLetterStream, {
      ...entry.fields,
      _originalId: entry.id,
      _reason: reason,
      _deliveries: String(entry.deliveries),
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import type { IStreamBus, StreamEntry } from '../../application/ports/IStreamBus';

/** The subset of ioredis used here: raw commands, so no overload gymnastics. */
export interface RedisCaller {
  call(command: string, ...args: Array<string | number>): Promise<unknown>;
}

type RawEntry = [string, string[] | null];

function toFields(flat: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    fields[flat[i] as string] = flat[i + 1] as string;
  }
  return fields;
}

/**
 * IStreamBus over Redis Streams. Blocking reads use a dedicated connection (`reader`) so they
 * never stall regular commands; give each consumer its own reader.
 */
export class RedisStreamBus implements IStreamBus {
  constructor(
    private readonly commands: RedisCaller,
    private readonly reader: RedisCaller = commands
  ) {}

  async add(
    stream: string,
    fields: Record<string, string>,
    options?: { maxLen?: number }
  ): Promise<string> {
    const trim =
      options?.maxLen !== undefined ? ['MAXLEN', '~', options.maxLen] : [];
    const flat = Object.entries(fields).flat();
    return String(await this.commands.call('XADD', stream, ...trim, '*', ...flat));
  }

  async ensureGroup(stream: string, group: string, startId = '0'): Promise<void> {
    try {
      await this.commands.call('XGROUP', 'CREATE', stream, group, startId, 'MKSTREAM');
    } catch (error) {
      if (!String((error as Error)?.message).includes('BUSYGROUP')) throw error;
    }
  }

  async readGroup(
    stream: string,
    group: string,
    consumer: string,
    options: { count: number; blockMs: number }
  ): Promise<StreamEntry[]> {
    // BLOCK 0 means "forever" in Redis, so it is only sent for a positive wait.
    const block = options.blockMs > 0 ? ['BLOCK', options.blockMs] : [];
    const reply = (await this.reader.call(
      'XREADGROUP',
      'GROUP',
      group,
      consumer,
      'COUNT',
      options.count,
      ...block,
      'STREAMS',
      stream,
      '>'
    )) as Array<[string, RawEntry[]]> | null;
    const raw = reply?.[0]?.[1] ?? [];
    return raw.flatMap(([id, flat]) =>
      flat ? [{ id, fields: toFields(flat), deliveries: 1 }] : []
    );
  }

  async claimStale(
    stream: string,
    group: string,
    consumer: string,
    options: { minIdleMs: number; count: number }
  ): Promise<StreamEntry[]> {
    const reply = (await this.commands.call(
      'XAUTOCLAIM',
      stream,
      group,
      consumer,
      options.minIdleMs,
      '0-0',
      'COUNT',
      options.count
    )) as [string, RawEntry[], string[]?];
    const entries: StreamEntry[] = [];
    const trimmed: string[] = [];
    for (const [id, flat] of reply[1] ?? []) {
      if (!flat) {
        trimmed.push(id); // entry was trimmed from the stream: nothing left to process
        continue;
      }
      entries.push({ id, fields: toFields(flat), deliveries: await this.deliveries(stream, group, id) });
    }
    if (trimmed.length > 0) await this.ack(stream, group, trimmed);
    return entries;
  }

  async ack(stream: string, group: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.commands.call('XACK', stream, group, ...ids);
  }

  /** XAUTOCLAIM already counted this claim, so XPENDING holds the current delivery count. */
  private async deliveries(stream: string, group: string, id: string): Promise<number> {
    const rows = (await this.commands.call('XPENDING', stream, group, id, id, 1)) as Array<
      [string, string, number, number]
    >;
    return Number(rows?.[0]?.[3] ?? 2);
  }
}

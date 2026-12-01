import type { RedisCaller } from './RedisStreamBus';

export type IngestStatus =
  | { stream: string; group: string; exists: false }
  | {
      stream: string;
      group: string;
      exists: true;
      consumers: number;
      pending: number;
      lag: number | null;
      lastDeliveredId: string;
    };

export interface IngestStatusReader {
  read(stream: string, group: string): Promise<IngestStatus>;
}

/** Flat XINFO reply (`['name', 'g', 'pending', 3, ...]`) into a lookup. */
function toRecord(flat: unknown[]): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) record[String(flat[i])] = flat[i + 1];
  return record;
}

/** Group lag and pending counts from XINFO GROUPS: the signal that ingestion is keeping up. */
export class RedisIngestStatusReader implements IngestStatusReader {
  constructor(private readonly commands: RedisCaller) {}

  async read(stream: string, group: string): Promise<IngestStatus> {
    let reply: unknown[][];
    try {
      reply = (await this.commands.call('XINFO', 'GROUPS', stream)) as unknown[][];
    } catch (error) {
      if (String((error as Error)?.message).includes('no such key')) return { stream, group, exists: false };
      throw error;
    }
    const row = reply.map(toRecord).find((info) => info.name === group);
    if (!row) return { stream, group, exists: false };
    return {
      stream,
      group,
      exists: true,
      consumers: Number(row.consumers),
      pending: Number(row.pending),
      lag: row.lag === null || row.lag === undefined ? null : Number(row.lag),
      lastDeliveredId: String(row['last-delivered-id']),
    };
  }
}

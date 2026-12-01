import type { IStreamBus, StreamEntry } from '../../src/application/ports/IStreamBus';

interface Pending {
  consumer: string;
  deliveredAt: number;
  deliveries: number;
}

interface GroupState {
  nextIndex: number;
  pending: Map<string, Pending>;
}

interface StreamState {
  entries: Array<{ id: string; fields: Record<string, string> }>;
  groups: Map<string, GroupState>;
}

/** In-memory IStreamBus with consumer-group semantics and a controllable clock. */
export class FakeStreamBus implements IStreamBus {
  private readonly streams = new Map<string, StreamState>();
  private counter = 0;
  private clock = 0;
  /** When set, add() rejects with this error (simulates Redis being down). */
  failAdd: Error | null = null;

  advance(ms: number): void {
    this.clock += ms;
  }

  private stream(name: string): StreamState {
    let state = this.streams.get(name);
    if (!state) {
      state = { entries: [], groups: new Map() };
      this.streams.set(name, state);
    }
    return state;
  }

  private group(stream: string, group: string): GroupState {
    const state = this.stream(stream);
    let g = state.groups.get(group);
    if (!g) {
      g = { nextIndex: 0, pending: new Map() };
      state.groups.set(group, g);
    }
    return g;
  }

  /** All entries ever added to a stream (test inspection). */
  entries(stream: string): Array<{ id: string; fields: Record<string, string> }> {
    return [...this.stream(stream).entries];
  }

  pendingCount(stream: string, group: string): number {
    return this.group(stream, group).pending.size;
  }

  async add(
    stream: string,
    fields: Record<string, string>,
    options?: { maxLen?: number }
  ): Promise<string> {
    if (this.failAdd) throw this.failAdd;
    const state = this.stream(stream);
    const id = `${++this.counter}-0`;
    state.entries.push({ id, fields: { ...fields } });
    void options;
    return id;
  }

  async ensureGroup(stream: string, group: string, startId = '0'): Promise<void> {
    const state = this.stream(stream);
    if (state.groups.has(group)) return;
    const created = this.group(stream, group);
    if (startId === '$') {
      created.nextIndex = state.entries.length;
    } else if (startId !== '0') {
      // Fake ids are `<counter>-0`: skip every entry at or before the start id.
      const startCounter = Number.parseInt(startId, 10);
      created.nextIndex = state.entries.filter((e) => Number.parseInt(e.id, 10) <= startCounter).length;
    }
  }

  async readGroup(
    stream: string,
    group: string,
    consumer: string,
    options: { count: number; blockMs: number }
  ): Promise<StreamEntry[]> {
    const state = this.stream(stream);
    const g = this.group(stream, group);
    const slice = state.entries.slice(g.nextIndex, g.nextIndex + options.count);
    g.nextIndex += slice.length;
    return slice.map((entry) => {
      g.pending.set(entry.id, { consumer, deliveredAt: this.clock, deliveries: 1 });
      return { id: entry.id, fields: { ...entry.fields }, deliveries: 1 };
    });
  }

  async claimStale(
    stream: string,
    group: string,
    consumer: string,
    options: { minIdleMs: number; count: number }
  ): Promise<StreamEntry[]> {
    const state = this.stream(stream);
    const g = this.group(stream, group);
    const claimed: StreamEntry[] = [];
    for (const [id, pending] of g.pending) {
      if (claimed.length >= options.count) break;
      if (this.clock - pending.deliveredAt < options.minIdleMs) continue;
      pending.consumer = consumer;
      pending.deliveredAt = this.clock;
      pending.deliveries += 1;
      const entry = state.entries.find((e) => e.id === id);
      if (entry) {
        claimed.push({ id, fields: { ...entry.fields }, deliveries: pending.deliveries });
      }
    }
    return claimed;
  }

  async ack(stream: string, group: string, ids: string[]): Promise<void> {
    const g = this.group(stream, group);
    for (const id of ids) g.pending.delete(id);
  }
}

import { describe, expect, it } from 'vitest';
import { StreamConsumer, perEntry, type EntryOutcome } from '../../src/application/streams/StreamConsumer';
import { RedisStreamBus, type RedisCaller } from '../../src/infrastructure/streams/RedisStreamBus';
import { FakeStreamBus } from '../fakes/FakeStreamBus';

const STREAM = 'analytics:events';
const GROUP = 'analytics-ingest';

class RecordingRedis implements RedisCaller {
  calls: Array<Array<string | number>> = [];
  constructor(private readonly reply: (command: string) => unknown = () => 'OK') {}
  async call(command: string, ...args: Array<string | number>): Promise<unknown> {
    this.calls.push([command, ...args]);
    return this.reply(command);
  }
}

describe('RedisStreamBus', () => {
  it('creates the group at the default start id 0', async () => {
    const redis = new RecordingRedis();
    await new RedisStreamBus(redis).ensureGroup(STREAM, GROUP);
    expect(redis.calls[0]).toEqual(['XGROUP', 'CREATE', STREAM, GROUP, '0', 'MKSTREAM']);
  });

  it('creates the group at an explicit start id', async () => {
    const redis = new RecordingRedis();
    await new RedisStreamBus(redis).ensureGroup(STREAM, GROUP, '1700000000000-0');
    expect(redis.calls[0]).toEqual(['XGROUP', 'CREATE', STREAM, GROUP, '1700000000000-0', 'MKSTREAM']);
  });

  it('treats BUSYGROUP as success and rethrows other errors', async () => {
    const busy = new RedisStreamBus({
      call: async () => {
        throw new Error('BUSYGROUP Consumer Group name already exists');
      },
    });
    await expect(busy.ensureGroup(STREAM, GROUP)).resolves.toBeUndefined();
    const broken = new RedisStreamBus({
      call: async () => {
        throw new Error('ECONNRESET');
      },
    });
    await expect(broken.ensureGroup(STREAM, GROUP)).rejects.toThrow('ECONNRESET');
  });

  it('parses XREADGROUP replies into entries and omits BLOCK when blockMs is 0', async () => {
    const redis = new RecordingRedis(() => [[STREAM, [['1-0', ['type', 'message.routed', 'payload', '{}']]]]]);
    const entries = await new RedisStreamBus(redis).readGroup(STREAM, GROUP, 'c1', { count: 5, blockMs: 0 });
    expect(entries).toEqual([{ id: '1-0', fields: { type: 'message.routed', payload: '{}' }, deliveries: 1 }]);
    expect(redis.calls[0]).not.toContain('BLOCK');
  });

  it('adds with an approximate MAXLEN when requested', async () => {
    const redis = new RecordingRedis(() => '9-0');
    const id = await new RedisStreamBus(redis).add(STREAM, { a: '1' }, { maxLen: 100 });
    expect(id).toBe('9-0');
    expect(redis.calls[0]).toEqual(['XADD', STREAM, 'MAXLEN', '~', 100, '*', 'a', '1']);
  });
});

describe('FakeStreamBus start id', () => {
  it('start id 0 delivers entries added before the group existed', async () => {
    const bus = new FakeStreamBus();
    await bus.add(STREAM, { n: '1' });
    await bus.ensureGroup(STREAM, GROUP, '0');
    const entries = await bus.readGroup(STREAM, GROUP, 'c', { count: 10, blockMs: 0 });
    expect(entries.map((e) => e.fields.n)).toEqual(['1']);
  });

  it('an explicit start id skips entries at or before it', async () => {
    const bus = new FakeStreamBus();
    const first = await bus.add(STREAM, { n: '1' });
    await bus.add(STREAM, { n: '2' });
    await bus.ensureGroup(STREAM, GROUP, first);
    const entries = await bus.readGroup(STREAM, GROUP, 'c', { count: 10, blockMs: 0 });
    expect(entries.map((e) => e.fields.n)).toEqual(['2']);
  });
});

describe('StreamConsumer', () => {
  const setup = (outcome: EntryOutcome, extra: Record<string, unknown> = {}) => {
    const bus = new FakeStreamBus();
    const consumer = new StreamConsumer({
      bus,
      stream: STREAM,
      group: GROUP,
      consumer: 'c1',
      handle: perEntry(async () => outcome),
      blockMs: 0,
      ...extra,
    });
    return { bus, consumer };
  };

  it('acks entries the handler accepts', async () => {
    const { bus, consumer } = setup('ack');
    await bus.add(STREAM, { n: '1' });
    expect(await consumer.poll()).toBe(1);
    expect(bus.pendingCount(STREAM, GROUP)).toBe(0);
  });

  it('dead outcome moves the entry to the DLQ stream and acks it', async () => {
    const { bus, consumer } = setup('dead', { deadLetterStream: 'analytics:events:dlq:analytics' });
    await bus.add(STREAM, { n: '1' });
    await consumer.poll();
    const dlq = bus.entries('analytics:events:dlq:analytics');
    expect(dlq).toHaveLength(1);
    expect(dlq[0]?.fields).toMatchObject({ n: '1', _reason: 'rejected', _originalId: '1-0' });
    expect(bus.pendingCount(STREAM, GROUP)).toBe(0);
  });

  it('retry leaves the entry pending and a stale reclaim redelivers it', async () => {
    const { bus, consumer } = setup('retry', { claimMinIdleMs: 1000 });
    await bus.add(STREAM, { n: '1' });
    await consumer.poll();
    expect(bus.pendingCount(STREAM, GROUP)).toBe(1);
    bus.advance(2000);
    expect(await consumer.poll()).toBe(1);
  });

  it('dead-letters a retrying entry once maxDeliveries is reached', async () => {
    const { bus, consumer } = setup('retry', { claimMinIdleMs: 1000, maxDeliveries: 2 });
    await bus.add(STREAM, { n: '1' });
    await consumer.poll();
    bus.advance(2000);
    await consumer.poll();
    expect(bus.entries(`${STREAM}:dlq`)[0]?.fields._reason).toBe('max_deliveries_exceeded');
    expect(bus.pendingCount(STREAM, GROUP)).toBe(0);
  });

  it('creates the group at the configured start id', async () => {
    const { bus, consumer } = setup('ack', { groupStartId: '$' });
    await bus.add(STREAM, { n: 'old' });
    await consumer.poll();
    await bus.add(STREAM, { n: 'new' });
    expect(await consumer.poll()).toBe(1);
  });
});

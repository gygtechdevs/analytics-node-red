import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { createHandoffHandlers } from '../../src/application/handlers/HandoffHandler';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { HandoffUseCases } from '../../src/application/use-cases/HandoffUseCases';
import { MediosUseCases } from '../../src/application/use-cases/MediosUseCases';
import type { AnalyticsEventType } from '../../src/domain/envelope';
import type { HandoffRepository } from '../../src/domain/repositories/HandoffRepository';
import type { MedioRepository } from '../../src/domain/repositories/MedioRepository';
import type { MessageEventRepository, NewMessageEvent } from '../../src/domain/repositories/MessageEventRepository';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgHandoffRepository } from '../../src/infrastructure/repositories/PgHandoffRepository';
import { PgMedioRepository } from '../../src/infrastructure/repositories/PgMedioRepository';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';
import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

const JWT_SECRET = 'test-jwt-secret';
const token = jwt.sign({ email: 'u@example.com', permissions: [] }, JWT_SECRET, {
  algorithm: 'HS256',
  subject: 'u1',
  expiresIn: 900,
});
const RANGE = 'from=2026-06-08&to=2026-06-10';
const ANA = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const at = (time: string, day = '08'): string => `2026-06-${day}T${time}Z`;

let sequence = 0;
function bot(time: string, conversationId: string, over: Partial<NewMessageEvent> = {}): NewMessageEvent {
  sequence += 1;
  return {
    sourceId: `bot-${sequence}`,
    schemaVersion: 1,
    occurredAt: new Date(time),
    channel: 'whatsapp',
    channelName: 'WhatsApp',
    sourceKey: '111111',
    anonymous: false,
    replyKey: null,
    conversationId,
    intent: 'saldo',
    matched: true,
    tags: [],
    routedStep: 'stepin/saldo',
    outcome: 'ok',
    nodeRedStatus: 200,
    durationMs: 10,
    ...over,
  };
}

type Ev = [type: string, payload: Record<string, unknown>];
const origin = (conversationId: string) => ({ channel: 'whatsapp', sourceKey: '111111', conversationId });
const requested = (handoffId: string, occurredAt: string, over: Record<string, unknown> = {}): Ev => [
  'handoff.requested',
  { handoffId, occurredAt, ...origin(ANA), groupId: 'claims', intent: 'reclamo', ...over },
];
const rejected = (requestId: string, occurredAt: string, over: Record<string, unknown> = {}): Ev => [
  'handoff.rejected',
  { requestId, occurredAt, ...origin(ANA), reason: 'out_of_hours', ...over },
];
const assigned = (handoffId: string, occurredAt: string): Ev => [
  'handoff.assigned',
  { handoffId, occurredAt, advisorKey: 'adv-1', mode: 'manual' },
];
const firstResponse = (handoffId: string, occurredAt: string): Ev => [
  'handoff.first_response',
  { handoffId, occurredAt, advisorKey: 'adv-1' },
];
const transferred = (handoffId: string, newHandoffId: string, occurredAt: string, groupId: string): Ev => [
  'handoff.transferred',
  { handoffId, newHandoffId, occurredAt, groupId },
];
const closed = (handoffId: string, occurredAt: string): Ev => [
  'handoff.closed',
  { handoffId, occurredAt, resolution: 'finished' },
];
const expired = (handoffId: string, occurredAt: string): Ev => ['handoff.expired', { handoffId, occurredAt }];
const human = (messageKey: string, occurredAt: string, over: Record<string, unknown> = {}): Ev => [
  'handoff.message',
  { messageKey, occurredAt, ...origin(ANA), sender: 'client', ...over },
];

interface Repos {
  messages: MessageEventRepository;
  handoffs: HandoffRepository;
  medios: MedioRepository;
}

function runSuite(name: string, setup: () => Promise<Repos>) {
  const get = async (path: string, events: Ev[], botEvents: NewMessageEvent[] = [], auth = true) => {
    const { messages, handoffs, medios } = await setup();
    await medios.create({ name: 'WhatsApp', channel: 'whatsapp', sourceKey: '111111', tags: ['vip'] });
    await medios.create({ name: 'Web chat', channel: 'web', sourceKey: 'widget-main', tags: [] });
    await messages.insertMany(botEvents);
    const handlers = createHandoffHandlers(handoffs);
    for (const [index, [type, payload]] of events.entries()) {
      sequence += 1;
      const result = await handlers[`${type}@1`]!.handle([
        { type: type as AnalyticsEventType, schemaVersion: 1, sourceId: `h-${sequence}-${index}`, payload },
      ]);
      expect(result.outcomes).toEqual([{ outcome: 'ack' }]);
    }
    const app = createApp({
      internalSecret: 'test-internal-secret',
      statusReader: { read: async () => ({}) as never },
      jwtSecret: JWT_SECRET,
      analytics: new AnalyticsUseCases(messages, () => new Date(at('12:00:00', '10'))),
      ...priceDeps().deps,
      medios: new MediosUseCases(medios),
      handoffs: new HandoffUseCases(handoffs, () => new Date(at('12:00:00', '10'))),
    });
    const req = request(app).get(path);
    return auth ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  describe(`${name}: sessions insight with handoffs`, () => {
    const sessions = (events: Ev[], botEvents: NewMessageEvent[], query = RANGE) =>
      get(`/analytics/sessions?${query}`, events, botEvents);
    const interactions = (events: Ev[], botEvents: NewMessageEvent[]) =>
      get(`/analytics/interactions?${RANGE}`, events, botEvents);

    it('counts a session once however many accepted requests it had', async () => {
      const res = await sessions(
        [requested('h1', at('10:01:00')), requested('h2', at('10:05:00'))],
        [bot(at('10:00:00'), ANA), bot(at('10:00:00'), BOB)],
      );
      expect(res.body.rows).toMatchObject([{ sessions: 2, transferredSessions: 1, transferredRate: 0.5 }]);
    });

    it('does not count rejected requests or transfers as transferred', async () => {
      const res = await sessions(
        [rejected('r1', at('10:01:00')), transferred('h0', 'h9', at('10:02:00'), 'sales')],
        [bot(at('10:00:00'), ANA)],
      );
      expect(res.body.rows).toMatchObject([{ sessions: 1, transferredSessions: 0, transferredRate: 0 }]);
    });

    it('keeps the session alive with human messages, which are never interactions', async () => {
      const events = [
        requested('h1', at('10:01:00')),
        human('m1', at('10:25:00')),
        human('m2', at('10:50:00'), { sender: 'advisor' }),
      ];
      const bots = [bot(at('10:00:00'), ANA), bot(at('11:15:00'), ANA)];
      const res = await sessions(events, bots);
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.avgDurationSeconds.value).toBe(75 * 60);
      expect((await interactions(events, bots)).body.interactions.total).toBe(2);
    });

    it('does not open a session for human messages alone', async () => {
      const res = await sessions([human('m1', at('14:00:00'))], [bot(at('10:00:00'), ANA)]);
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.avgDurationSeconds.value).toBe(0);
    });

    it('attributes handoff traffic without a sourceKey to the session of the conversation', async () => {
      const res = await sessions(
        [
          requested('h1', at('10:01:00'), { sourceKey: undefined }),
          human('m1', at('10:20:00'), { sourceKey: undefined, sender: 'advisor' }),
        ],
        [bot(at('10:00:00'), ANA)],
      );
      expect(res.body.rows).toMatchObject([{ medio: 'WhatsApp', sessions: 1, transferredSessions: 1 }]);
      expect(res.body.avgDurationSeconds.value).toBe(20 * 60);
    });
  });

  describe(`${name}: GET /analytics/handoffs`, () => {
    const handoffs = (events: Ev[], query = RANGE, botEvents: NewMessageEvent[] = []) =>
      get(`/analytics/handoffs?${query}`, events, botEvents);
    const none = { p50: null, p90: null };

    it('requires a JWT', async () => {
      expect((await get(`/analytics/handoffs?${RANGE}`, [], [], false)).status).toBe(401);
    });

    it('answers zeros without data', async () => {
      const res = await handoffs([]);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        totals: {
          requested: 0,
          rejected: { total: 0, out_of_hours: 0, unavailable: 0 },
          assigned: 0,
          firstResponded: 0,
          closed: 0,
          expired: 0,
          transfers: 0,
          waitingToAssign: none,
          firstResponse: none,
          handlingTime: none,
          advisorMessages: 0,
          clientMessages: 0,
          recontact24h: 0,
          liveUnavailable: { closed: 0, expired: 0 },
        },
        byIntent: [],
        byGroup: [],
        byHour: Array.from({ length: 24 }, (_, hour) => ({ hour, requested: 0, rejected: 0 })),
      });
    });

    // h1: claims, waits 60s, answered after 30s, transferred to sales after 600s -> h2: waits 120s,
    // handled 300s, closed. h3: expires. Events deliberately out of order.
    const scenario = (): Ev[] => [
      closed('h2', at('10:18:00')),
      assigned('h2', at('10:13:00')),
      transferred('h1', 'h2', at('10:11:00'), 'sales'),
      firstResponse('h1', at('10:01:30')),
      assigned('h1', at('10:01:00')),
      requested('h1', at('10:00:00')),
      requested('h3', at('15:00:00'), { conversationId: BOB, groupId: 'sales', intent: undefined }),
      expired('h3', at('15:30:00')),
      rejected('r1', at('02:00:00', '09')),
      rejected('r2', at('15:00:00', '09'), { reason: 'unavailable' }),
      human('m1', at('10:02:00')),
      human('m2', at('10:03:00'), { sender: 'advisor' }),
      human('m3', at('10:04:00'), { sender: 'advisor' }),
    ];

    it('measures episodes, not conversations, and keeps transfers out of the request count', async () => {
      const res = await handoffs(scenario());
      expect(res.body.totals).toEqual({
        requested: 2,
        rejected: { total: 2, out_of_hours: 1, unavailable: 1 },
        assigned: 2,
        firstResponded: 1,
        closed: 1,
        expired: 1,
        transfers: 1,
        waitingToAssign: { p50: 90, p90: 114 },
        firstResponse: { p50: 30, p90: 30 },
        handlingTime: { p50: 450, p90: 570 },
        advisorMessages: 2,
        clientMessages: 1,
        recontact24h: 1,
        liveUnavailable: { closed: 0, expired: 0 },
      });
    });

    it('breaks down by intent, group and Buenos Aires hour', async () => {
      const res = await handoffs(scenario());
      expect(res.body.byIntent).toEqual([
        { intent: 'reclamo', requested: 1, assigned: 2, closed: 1, expired: 0, transfers: 1 },
        { intent: null, requested: 1, assigned: 0, closed: 0, expired: 1, transfers: 0 },
      ]);
      expect(res.body.byGroup).toEqual([
        { groupId: 'sales', requested: 1, transfersIn: 1, assigned: 1, closed: 1, expired: 1, waitingToAssign: { p50: 120, p90: 120 } },
        { groupId: 'claims', requested: 1, transfersIn: 0, assigned: 1, closed: 0, expired: 0, waitingToAssign: { p50: 60, p90: 60 } },
      ]);
      expect(res.body.byHour.filter((h: { requested: number; rejected: number }) => h.requested + h.rejected > 0)).toEqual([
        { hour: 7, requested: 1, rejected: 0 },
        { hour: 12, requested: 1, rejected: 1 },
        { hour: 23, requested: 0, rejected: 1 },
      ]);
    });

    it('selects episodes by the instant of the request, keeping their later events', async () => {
      const res = await handoffs([
        requested('old', at('23:00:00', '07')),
        assigned('old', at('10:00:00')),
        requested('late', at('23:59:00', '10')),
        assigned('late', at('00:09:00', '11')),
      ]);
      expect(res.body.totals).toMatchObject({ requested: 1, assigned: 1, waitingToAssign: { p50: 600, p90: 600 } });
    });

    it('counts a recontact only within 24 hours of the close, for the same conversation', async () => {
      const res = await handoffs([
        requested('h1', at('10:00:00')),
        closed('h1', at('11:00:00')),
        requested('h2', at('11:00:01', '09')),
        requested('h3', at('12:00:00'), { conversationId: BOB }),
      ]);
      expect(res.body.totals.recontact24h).toBe(0);
    });

    it('reports episodes cut short because Live was unavailable apart from closed and expired ones', async () => {
      const res = await handoffs([
        requested('h1', at('10:00:00')),
        assigned('h1', at('10:01:00')),
        ['handoff.closed', { handoffId: 'h1', occurredAt: at('10:05:00'), resolution: 'live_unavailable' }],
        requested('h2', at('11:00:00')),
        ['handoff.expired', { handoffId: 'h2', occurredAt: at('11:05:00'), reason: 'live_unavailable' }],
      ]);
      expect(res.body.totals).toMatchObject({
        requested: 2,
        assigned: 1,
        closed: 0,
        expired: 0,
        handlingTime: none,
        recontact24h: 0,
        liveUnavailable: { closed: 1, expired: 1 },
      });
      expect(res.body.byIntent).toMatchObject([{ assigned: 1, closed: 0, expired: 0 }]);
      expect(res.body.byGroup).toMatchObject([{ assigned: 1, closed: 0, expired: 0 }]);
    });

    it('filters by channel, medio and condicion', async () => {
      const web = { channel: 'web', sourceKey: 'widget-main' };
      const events = [
        requested('h1', at('10:00:00')),
        requested('h2', at('10:00:00'), web),
        rejected('r1', at('10:00:00'), web),
        human('m1', at('10:01:00'), web),
      ];
      const pick = async (query: string) => (await handoffs(events, `${RANGE}&${query}`)).body.totals;
      expect(await pick('channel=web')).toMatchObject({ requested: 1, rejected: { total: 1 }, clientMessages: 1 });
      expect(await pick('medio=1')).toMatchObject({ requested: 1, rejected: { total: 0 }, clientMessages: 0 });
      expect(await pick('condicion=vip')).toMatchObject({ requested: 1, rejected: { total: 0 } });
      expect(await pick('medio=unassigned')).toMatchObject({ requested: 0 });
    });

    it('resolves the medio of traffic without a sourceKey from the conversation', async () => {
      const res = await handoffs(
        [requested('h1', at('10:01:00'), { sourceKey: undefined })],
        `${RANGE}&medio=1`,
        [bot(at('10:00:00'), ANA)],
      );
      expect(res.body.totals.requested).toBe(1);
    });

    it('rejects invalid filters and never exposes conversation or advisor ids', async () => {
      expect((await handoffs([], 'from=nope')).status).toBe(400);
      expect((await handoffs([], `${RANGE}&medio=WhatsApp`)).status).toBe(400);
      const res = await handoffs(scenario());
      expect(res.text).not.toContain(ANA);
      expect(res.text).not.toContain('adv-1');
    });
  });
}

runSuite('in-memory', async () => {
  const medios = new InMemoryMedioRepository();
  const handoffs = new InMemoryHandoffRepository(medios);
  return { messages: new InMemoryMessageEventRepository(medios, handoffs), handoffs, medios };
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('real Postgres', () => {
  const schema = 'handoff_routes_test';
  let pool: Pool;
  beforeAll(async () => {
    const admin = new Pool({ connectionString: url });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());
  runSuite('Pg', async () => {
    await pool.query('TRUNCATE message_events, message_replies, medios, handoff_events, handoff_messages RESTART IDENTITY');
    return {
      messages: new PgMessageEventRepository(pool),
      handoffs: new PgHandoffRepository(pool),
      medios: new PgMedioRepository(pool),
    };
  });
});

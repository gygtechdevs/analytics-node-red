import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import type { MessageEventRepository, NewMessageEvent } from '../../src/domain/repositories/MessageEventRepository';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';
import { MediosUseCases } from '../../src/application/use-cases/MediosUseCases';
import type { MedioInput, MedioRepository } from '../../src/domain/repositories/MedioRepository';
import { PgMedioRepository } from '../../src/infrastructure/repositories/PgMedioRepository';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

/**
 * GET /analytics/sessions and /analytics/interactions, run end to end against the in-memory fake
 * and (when TEST_DATABASE_URL is set) against the real SQL, so both must agree on every case.
 */
const JWT_SECRET = 'test-jwt-secret';
const token = jwt.sign({ email: 'u@example.com', permissions: [] }, JWT_SECRET, {
  algorithm: 'HS256',
  subject: 'u1',
  expiresIn: 900,
});

/** Feedback columns of a row whose sessions were never rated. */
const unrated = (sessions: number) => ({ sessions, positive: 0, positivePct: 0, negative: 0, negativePct: 0, none: sessions, nonePct: 100 });
let sequence = 0;
function ev(at: string, conversationId: string, over: Partial<NewMessageEvent> = {}): NewMessageEvent {
  sequence += 1;
  return {
    sourceId: `e-${sequence}`,
    schemaVersion: 1,
    occurredAt: new Date(at),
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
const web = { channel: 'web', channelName: 'Web chat', sourceKey: 'widget-main' };
const unassigned = { sourceKey: null };
const key = (digit: string): string => digit.repeat(64);

// Ids are assigned in this order: WhatsApp = 1, Web chat = 2.
const MEDIOS: MedioInput[] = [
  { name: 'WhatsApp', channel: 'whatsapp', sourceKey: '111111', tags: [] },
  { name: 'Web chat', channel: 'web', sourceKey: 'widget-main', tags: [] },
];

interface Seed {
  medios?: MedioInput[];
  replies?: string[];
}

// Range under test: Mon 2026-06-08 .. Wed 2026-06-10. Previous period: Fri 06-05 .. Sun 06-07.
const RANGE = 'from=2026-06-08&to=2026-06-10';

function runSuite(
  name: string,
  setup: () => Promise<{ repository: MessageEventRepository; medios: MedioRepository }>,
) {
  const get = async (path: string, events: NewMessageEvent[], auth = true, seed: Seed = {}) => {
    const { repository, medios } = await setup();
    for (const medio of seed.medios ?? MEDIOS) await medios.create(medio);
    await repository.insertMany(events);
    await repository.insertReplies(
      (seed.replies ?? []).map((replyKey) => ({ replyKey, deliveredAt: new Date('2026-06-08T10:00:01Z') })),
    );
    const app = createApp({
      internalSecret: 'test-internal-secret',
      statusReader: { read: async () => ({}) as never },
      jwtSecret: JWT_SECRET,
      analytics: new AnalyticsUseCases(repository, () => new Date('2026-06-10T12:00:00Z')),
      ...priceDeps().deps,
      medios: new MediosUseCases(medios),
    });
    const req = request(app).get(path);
    return auth ? req.set('Authorization', `Bearer ${token}`) : req;
  };
  const sessions = (events: NewMessageEvent[], query = RANGE, seed: Seed = {}) =>
    get(`/analytics/sessions?${query}`, events, true, seed);
  const interactions = (events: NewMessageEvent[], query = RANGE, seed: Seed = {}) =>
    get(`/analytics/interactions?${query}`, events, true, seed);

  describe(`${name}: GET /analytics/sessions`, () => {
    it('requires a JWT', async () => {
      expect((await get(`/analytics/sessions?${RANGE}`, [], false)).status).toBe(401);
    });

    it('answers zeros and a zero-filled daily series without data', async () => {
      const res = await sessions([]);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessions: { total: 0, previous: 0, deltaPct: null },
        avgDurationSeconds: { value: 0, previous: 0, deltaPct: null },
        users: { total: 0, unique: 0, recurrent: 0, uniquePct: 0, recurrentPct: 0 },
        byWeekday: [0, 0, 0, 0, 0, 0, 0],
        daily: [
          { date: '2026-06-08', sessions: 0 },
          { date: '2026-06-09', sessions: 0 },
          { date: '2026-06-10', sessions: 0 },
        ],
        rows: [],
        options: { channels: [], medios: [], condiciones: [] },
      });
    });

    it('keeps events under 30 minutes apart in one session and splits at exactly 30 minutes', async () => {
      const res = await sessions([
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:29:59Z', 'a'),
        ev('2026-06-08T10:59:58Z', 'a'), // 29m59s after the previous one: same session
        ev('2026-06-08T11:29:58Z', 'a'), // exactly 30m: new session
      ]);
      expect(res.body.sessions.total).toBe(2);
      // Durations: 59m58s and 0s.
      expect(res.body.avgDurationSeconds.value).toBe(1799);
    });

    it('does not merge the same conversation id across channels', async () => {
      const res = await sessions([ev('2026-06-08T10:00:00Z', 'a'), ev('2026-06-08T10:05:00Z', 'a', web)]);
      expect(res.body.sessions.total).toBe(2);
    });

    it('does not count a session that started before `from`, however close', async () => {
      const res = await sessions([ev('2026-06-07T23:45:00Z', 'a'), ev('2026-06-08T00:10:00Z', 'a')]);
      expect(res.body.sessions.total).toBe(0);
      expect(res.body.sessions.previous).toBe(1);
    });

    it('counts a session started exactly at `from`', async () => {
      const res = await sessions([ev('2026-06-08T00:00:00Z', 'a')]);
      expect(res.body.sessions.total).toBe(1);
    });

    it('attributes a session crossing `to` to its first day and measures its full duration', async () => {
      const res = await sessions([
        ev('2026-06-10T23:50:00Z', 'a'),
        ev('2026-06-11T00:10:00Z', 'a'),
        ev('2026-06-11T00:20:00Z', 'a'),
        ev('2026-06-11T02:00:00Z', 'a'), // a later session, outside the range
      ]);
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.avgDurationSeconds.value).toBe(1800);
      expect(res.body.daily[2]).toEqual({ date: '2026-06-10', sessions: 1 });
    });

    it('compares sessions and average duration with the previous period of equal length', async () => {
      const res = await sessions([
        ev('2026-06-05T10:00:00Z', 'p1'),
        ev('2026-06-05T10:10:00Z', 'p1'),
        ev('2026-06-07T10:00:00Z', 'p2'),
        ev('2026-06-07T10:10:00Z', 'p2'),
        ev('2026-06-04T10:00:00Z', 'too-old'),
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:05:00Z', 'a'),
        ev('2026-06-09T10:00:00Z', 'b'),
        ev('2026-06-09T10:05:00Z', 'b'),
        ev('2026-06-10T10:00:00Z', 'c'),
        ev('2026-06-10T10:05:00Z', 'c'),
      ]);
      expect(res.body.sessions).toEqual({ total: 3, previous: 2, deltaPct: 50 });
      expect(res.body.avgDurationSeconds).toEqual({ value: 300, previous: 600, deltaPct: -50 });
    });

    it('classifies conversations as unique (one session in the period) or recurrent (more)', async () => {
      const res = await sessions([
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-09T10:00:00Z', 'a'),
        ev('2026-06-09T11:00:00Z', 'b'),
        ev('2026-06-10T11:00:00Z', 'c'),
        ev('2026-06-07T11:00:00Z', 'c'), // previous period: does not make c recurrent
      ]);
      expect(res.body.users).toEqual({ total: 3, unique: 2, recurrent: 1, uniquePct: 66.67, recurrentPct: 33.33 });
    });

    it('counts sessions by UTC weekday of their first event, Sunday first', async () => {
      const res = await sessions([
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T12:00:00Z', 'b'),
        ev('2026-06-10T23:59:00Z', 'c'),
      ]);
      expect(res.body.byWeekday).toEqual([0, 2, 0, 1, 0, 0, 0]);
    });

    it('groups rows by date, channel and medio, classifying users within each row', async () => {
      const res = await sessions([
        ev('2026-06-08T08:00:00Z', 'a'),
        ev('2026-06-08T12:00:00Z', 'a'),
        ev('2026-06-08T13:00:00Z', 'b'),
        ev('2026-06-08T13:00:00Z', 'w', web),
        ev('2026-06-09T13:00:00Z', 'a'),
        ev('2026-06-09T14:00:00Z', 'n', unassigned),
      ]);
      expect(res.body.rows).toEqual([
        { date: '2026-06-08', channel: 'web', medio: 'Web chat', condiciones: [], sessions: 1, uniquePct: 100, recurrentPct: 0, transferredSessions: 0, transferredRate: 0 },
        { date: '2026-06-08', channel: 'whatsapp', medio: 'WhatsApp', condiciones: [], sessions: 3, uniquePct: 50, recurrentPct: 50, transferredSessions: 0, transferredRate: 0 },
        { date: '2026-06-09', channel: 'whatsapp', medio: 'WhatsApp', condiciones: [], sessions: 1, uniquePct: 100, recurrentPct: 0, transferredSessions: 0, transferredRate: 0 },
        { date: '2026-06-09', channel: 'whatsapp', medio: null, condiciones: [], sessions: 1, uniquePct: 100, recurrentPct: 0, transferredSessions: 0, transferredRate: 0 },
      ]);
    });

    it('filters by channel', async () => {
      const res = await sessions(
        [ev('2026-06-08T10:00:00Z', 'a'), ev('2026-06-08T10:00:00Z', 'w', web)],
        `${RANGE}&channel=web`,
      );
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.rows.map((r: { channel: string }) => r.channel)).toEqual(['web']);
    });

    it('filters by medio id and by unassigned traffic', async () => {
      const events = [
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:10:00Z', 'a'),
        ev('2026-06-09T10:00:00Z', 'w', web),
        ev('2026-06-09T11:00:00Z', 'legacy', unassigned),
        ev('2026-06-09T12:00:00Z', 'other', { sourceKey: '999999' }),
      ];
      const whatsapp = await sessions(events, `${RANGE}&medio=1`);
      expect(whatsapp.body.sessions.total).toBe(1);
      expect(whatsapp.body.avgDurationSeconds.value).toBe(600);
      expect((await sessions(events, `${RANGE}&medio=2`)).body.sessions.total).toBe(1);
      expect((await sessions(events, `${RANGE}&medio=unassigned`)).body.sessions.total).toBe(2);
      expect((await sessions(events, `${RANGE}&medio=4242`)).body.sessions.total).toBe(0);
    });

    it('does not merge one conversation across two business numbers', async () => {
      const res = await sessions([
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:05:00Z', 'a', { sourceKey: '222222' }),
      ]);
      expect(res.body.sessions.total).toBe(2);
      expect(res.body.users.total).toBe(1);
    });

    it('matches a medio by channel as well as by source key', async () => {
      const res = await sessions([ev('2026-06-08T10:00:00Z', 'a', { channel: 'telegram' })]);
      expect(res.body.rows[0].medio).toBeNull();
    });

    it('shows the current name and tags of the medio, whatever the event was stored with', async () => {
      const res = await sessions([ev('2026-06-08T10:00:00Z', 'a', { channelName: 'Old name' })], RANGE, {
        medios: [{ name: 'Ventas', channel: 'whatsapp', sourceKey: '111111', tags: ['cliente', 'vip'] }],
      });
      expect(res.body.rows).toEqual([
        { date: '2026-06-08', channel: 'whatsapp', medio: 'Ventas', condiciones: ['cliente', 'vip'], sessions: 1, uniquePct: 100, recurrentPct: 0, transferredSessions: 0, transferredRate: 0 },
      ]);
    });

    it('filters by condicion through the tags of the medio', async () => {
      const medios: MedioInput[] = [
        { name: 'Ventas', channel: 'whatsapp', sourceKey: '111111', tags: ['cliente', 'vip'] },
        { name: 'Sitio', channel: 'web', sourceKey: 'widget-main', tags: ['prospecto'] },
      ];
      const events = [
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:00:00Z', 'w', web),
        ev('2026-06-08T10:00:00Z', 'x', unassigned),
      ];
      const res = await sessions(events, `${RANGE}&condicion=vip`, { medios });
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.rows[0].medio).toBe('Ventas');
      expect((await sessions(events, `${RANGE}&condicion=nope`, { medios })).body.sessions.total).toBe(0);
      expect((await sessions(events, `${RANGE}&condicion=vip&medio=2`, { medios })).body.sessions.total).toBe(0);
    });

    it('lists the channels, medios and condiciones of the period, ignoring the filters', async () => {
      const res = await sessions(
        [
          ev('2026-06-08T10:00:00Z', 'a'),
          ev('2026-06-08T10:00:00Z', 'w', web),
          ev('2026-06-08T10:00:00Z', 'n', unassigned),
          ev('2026-06-01T10:00:00Z', 'old', { channel: 'telegram', sourceKey: 'bot' }),
        ],
        `${RANGE}&channel=web&medio=2`,
        {
          medios: [
            { name: 'WhatsApp', channel: 'whatsapp', sourceKey: '111111', tags: ['vip', 'cliente'] },
            { name: 'Web chat', channel: 'web', sourceKey: 'widget-main', tags: ['cliente'] },
            { name: 'Telegram', channel: 'telegram', sourceKey: 'bot', tags: ['out-of-range'] },
          ],
        },
      );
      expect(res.body.options).toEqual({
        channels: ['web', 'whatsapp'],
        medios: [{ id: '2', name: 'Web chat' }, { id: '1', name: 'WhatsApp' }],
        condiciones: ['cliente', 'vip'],
      });
    });

    it('treats the condicion value as data, not SQL', async () => {
      const res = await sessions([ev('2026-06-08T10:00:00Z', 'a')], `${RANGE}&condicion=${encodeURIComponent("' OR 1=1 --")}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions.total).toBe(0);
    });

    describe('traffic without a user id', () => {
      const anon = { ...web, anonymous: true };
      const events = () => [
        ev('2026-06-08T10:00:00Z', 'same', anon),
        ev('2026-06-08T10:01:00Z', 'same', anon),
        ev('2026-06-08T10:02:00Z', 'same', anon),
        ev('2026-06-08T11:00:00Z', 'known', web),
        ev('2026-06-08T11:10:00Z', 'known', web),
      ];

      it('counts each event as its own session', async () => {
        expect((await sessions(events())).body.sessions.total).toBe(4);
      });

      it('leaves it out of unique and recurrent users', async () => {
        const res = await sessions(events());
        expect(res.body.users).toEqual({ total: 1, unique: 1, recurrent: 0, uniquePct: 100, recurrentPct: 0 });
        expect(res.body.rows).toEqual([
          { date: '2026-06-08', channel: 'web', medio: 'Web chat', condiciones: [], sessions: 4, uniquePct: 100, recurrentPct: 0, transferredSessions: 0, transferredRate: 0 },
        ]);
      });

      it('leaves it out of the average duration', async () => {
        expect((await sessions(events())).body.avgDurationSeconds.value).toBe(600);
      });

      it('still counts its interactions', async () => {
        expect((await interactions(events())).body.interactions.total).toBe(5);
      });
    });

    it.each([
      ['from=nope', 'invalid date'],
      ['from=2026-06-10&to=2026-06-08', 'inverted range'],
      [`${RANGE}&channel=NOT%20VALID`, 'invalid channel'],
      [`${RANGE}&medio=1&medio=2`, 'repeated medio'],
      [`${RANGE}&medio=WhatsApp`, 'medio that is not an id'],
      [`${RANGE}&medio=${'9'.repeat(30)}`, 'oversized medio'],
      [`${RANGE}&condicion=a&condicion=b`, 'repeated condicion'],
      [`${RANGE}&condicion=${'x'.repeat(41)}`, 'oversized condicion'],
      [`${RANGE}&condicion=a%00b`, 'condicion with a NUL byte'],
    ])('rejects %s (%s) with 400', async (query) => {
      expect((await sessions([], query)).status).toBe(400);
    });

    it('never exposes conversation ids', async () => {
      const res = await sessions([ev('2026-06-08T10:00:00Z', 'secret-conversation-hash')]);
      expect(res.text).not.toContain('secret-conversation-hash');
      expect(res.text).not.toMatch(/conversation/i);
    });
  });

  describe(`${name}: GET /analytics/interactions`, () => {
    it('requires a JWT', async () => {
      expect((await get(`/analytics/interactions?${RANGE}`, [], false)).status).toBe(401);
    });

    it('answers zeros and a zero-filled daily series without data', async () => {
      const res = await interactions([]);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        interactions: { total: 0, previous: 0, deltaPct: null },
        answered: { count: 0, pct: 0 },
        sessions: { total: 0, previous: 0, deltaPct: null },
        daily: [
          { date: '2026-06-08', interactions: 0, answered: 0, unanswered: 0 },
          { date: '2026-06-09', interactions: 0, answered: 0, unanswered: 0 },
          { date: '2026-06-10', interactions: 0, answered: 0, unanswered: 0 },
        ],
        rows: [],
        options: { channels: [], medios: [], condiciones: [] },
      });
    });

    it.each([
      ['ok through an intent', { outcome: 'ok' }, 1],
      ['no_intent handled by the fallback flow', { outcome: 'no_intent', intent: null, matched: false, routedStep: 'stepin/fallback' }, 1],
      ['no_intent without any flow', { outcome: 'no_intent', intent: null, matched: false, routedStep: null, nodeRedStatus: null }, 0],
      ['Node-RED error status', { outcome: 'error', nodeRedStatus: 500 }, 0],
      ['internal error before routing', { outcome: 'error', routedStep: null, nodeRedStatus: null }, 0],
    ] as const)('%s counts as %i answered', async (_label, over, expected) => {
      const res = await interactions([ev('2026-06-08T10:00:00Z', 'a', over as Partial<NewMessageEvent>)]);
      expect(res.body.interactions.total).toBe(1);
      expect(res.body.answered.count).toBe(expected);
    });

    it('computes totals, answered percentage and both deltas', async () => {
      const res = await interactions([
        ev('2026-06-06T10:00:00Z', 'p'),
        ev('2026-06-06T10:05:00Z', 'p'),
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:05:00Z', 'a', { outcome: 'error', nodeRedStatus: 500 }),
        ev('2026-06-09T10:00:00Z', 'b'),
      ]);
      expect(res.body.interactions).toEqual({ total: 3, previous: 2, deltaPct: 50 });
      expect(res.body.answered).toEqual({ count: 2, pct: 66.67 });
      expect(res.body.sessions).toEqual({ total: 2, previous: 1, deltaPct: 100 });
      expect(res.body.daily).toEqual([
        { date: '2026-06-08', interactions: 2, answered: 1, unanswered: 1 },
        { date: '2026-06-09', interactions: 1, answered: 1, unanswered: 0 },
        { date: '2026-06-10', interactions: 0, answered: 0, unanswered: 0 },
      ]);
    });

    it('counts an event by its own day even when its session started before `from`', async () => {
      const res = await interactions([ev('2026-06-07T23:45:00Z', 'a'), ev('2026-06-08T00:10:00Z', 'a')]);
      expect(res.body.interactions.total).toBe(1);
      expect(res.body.sessions.total).toBe(0);
    });

    it('groups rows by date, channel and medio', async () => {
      const res = await interactions([
        ev('2026-06-08T08:00:00Z', 'a'),
        ev('2026-06-08T08:01:00Z', 'a', { outcome: 'error', nodeRedStatus: 502 }),
        ev('2026-06-08T08:02:00Z', 'a'),
        ev('2026-06-08T13:00:00Z', 'w', web),
        ev('2026-06-09T14:00:00Z', 'n', unassigned),
      ]);
      expect(res.body.rows).toEqual([
        { date: '2026-06-08', channel: 'web', medio: 'Web chat', condiciones: [], interactions: 1, answered: 1, answeredPct: 100, unanswered: 0, unansweredPct: 0, feedback: unrated(1) },
        { date: '2026-06-08', channel: 'whatsapp', medio: 'WhatsApp', condiciones: [], interactions: 3, answered: 2, answeredPct: 66.67, unanswered: 1, unansweredPct: 33.33, feedback: unrated(1) },
        { date: '2026-06-09', channel: 'whatsapp', medio: null, condiciones: [], interactions: 1, answered: 1, answeredPct: 100, unanswered: 0, unansweredPct: 0, feedback: unrated(1) },
      ]);
    });

    it('filters by channel and by the event medio', async () => {
      const events = [
        ev('2026-06-08T10:00:00Z', 'a'),
        ev('2026-06-08T10:05:00Z', 'a', unassigned),
        ev('2026-06-08T10:00:00Z', 'w', web),
      ];
      expect((await interactions(events, `${RANGE}&channel=whatsapp`)).body.interactions.total).toBe(2);
      expect((await interactions(events, `${RANGE}&medio=1`)).body.interactions.total).toBe(1);
      expect((await interactions(events, `${RANGE}&medio=unassigned`)).body.interactions.total).toBe(1);
    });

    it('filters by condicion and reports the tags on each row', async () => {
      const medios: MedioInput[] = [{ name: 'Ventas', channel: 'whatsapp', sourceKey: '111111', tags: ['vip'] }];
      const res = await interactions(
        [ev('2026-06-08T10:00:00Z', 'a'), ev('2026-06-08T10:00:00Z', 'w', web)],
        `${RANGE}&condicion=vip`,
        { medios },
      );
      expect(res.body.rows).toEqual([
        { date: '2026-06-08', channel: 'whatsapp', medio: 'Ventas', condiciones: ['vip'], interactions: 1, answered: 1, answeredPct: 100, unanswered: 0, unansweredPct: 0, feedback: unrated(1) },
      ]);
    });

    describe('answered, from reply delivery', () => {
      const tracked = () => ev('2026-06-08T10:00:00Z', 'a', { replyKey: key('a') });

      it('counts a tracked event with a delivered reply as answered', async () => {
        expect((await interactions([tracked()], RANGE, { replies: [key('a')] })).body.answered.count).toBe(1);
      });

      it('counts a tracked event without a delivered reply as unanswered, even if the flow was ok', async () => {
        expect((await interactions([tracked()])).body.answered.count).toBe(0);
      });

      it('does not borrow the delivery of another message', async () => {
        expect((await interactions([tracked()], RANGE, { replies: [key('b')] })).body.answered.count).toBe(0);
      });

      it('keeps the phase 1 rule for untracked (historical) events', async () => {
        expect((await interactions([ev('2026-06-08T10:00:00Z', 'a')], RANGE, { replies: [key('a')] })).body.answered.count).toBe(1);
      });
    });

    it('rejects an invalid medio with 400', async () => {
      expect((await interactions([], `${RANGE}&medio=1&medio=2`)).status).toBe(400);
    });

    it('never exposes conversation ids', async () => {
      const res = await interactions([ev('2026-06-08T10:00:00Z', 'secret-conversation-hash')]);
      expect(res.text).not.toContain('secret-conversation-hash');
      expect(res.text).not.toMatch(/conversation/i);
    });
  });
}

runSuite('in-memory', async () => {
  const medios = new InMemoryMedioRepository();
  return { repository: new InMemoryMessageEventRepository(medios), medios };
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('real Postgres', () => {
  // Own schema: other Pg test files truncate public.message_events and run in parallel with this one.
  const schema = 'sessions_interactions_test';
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
    await pool.query('TRUNCATE message_events, message_replies, medios RESTART IDENTITY');
    return { repository: new PgMessageEventRepository(pool), medios: new PgMedioRepository(pool) };
  });
});

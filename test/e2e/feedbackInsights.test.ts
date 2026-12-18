import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { MediosUseCases } from '../../src/application/use-cases/MediosUseCases';
import type { MedioRepository } from '../../src/domain/repositories/MedioRepository';
import type {
  MessageEventRepository,
  NewFeedback,
  NewMessageEvent,
  Rating,
} from '../../src/domain/repositories/MessageEventRepository';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgMedioRepository } from '../../src/infrastructure/repositories/PgMedioRepository';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

/**
 * Attribution of session ratings and the Feedback filter/columns of both insight endpoints, run
 * against the in-memory fake and (with TEST_DATABASE_URL) the real SQL: both must agree.
 */
const JWT_SECRET = 'test-jwt-secret';
const token = jwt.sign({ email: 'u@example.com', permissions: [] }, JWT_SECRET, {
  algorithm: 'HS256',
  subject: 'u1',
  expiresIn: 900,
});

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
function rating(value: Rating, conversationId: string, anchor: string, over: Partial<NewFeedback> = {}): NewFeedback {
  sequence += 1;
  return {
    feedbackKey: `k-${sequence}`,
    channel: 'whatsapp',
    sourceKey: '111111',
    conversationId,
    rating: value,
    anchorAt: new Date(anchor),
    ratedAt: new Date(new Date(anchor).getTime() + 60_000),
    ...over,
  };
}

const RANGE = 'from=2026-06-08&to=2026-06-10';

// Four sessions on 06-08: a (2 interactions, positive), b (1, negative), c (3, unrated),
// and a second session of a in the afternoon (1, unrated).
const events = () => [
  ev('2026-06-08T10:00:00Z', 'a'),
  ev('2026-06-08T10:10:00Z', 'a'),
  ev('2026-06-08T11:00:00Z', 'b'),
  ev('2026-06-08T12:00:00Z', 'c'),
  ev('2026-06-08T12:05:00Z', 'c'),
  ev('2026-06-08T12:10:00Z', 'c'),
  ev('2026-06-08T16:00:00Z', 'a'),
];
const ratings = () => [rating('positive', 'a', '2026-06-08T10:40:00Z'), rating('negative', 'b', '2026-06-08T11:31:00Z')];

function runSuite(
  name: string,
  setup: () => Promise<{ repository: MessageEventRepository; medios: MedioRepository }>,
) {
  const get = async (path: string, seedEvents = events(), seedRatings = ratings()) => {
    const { repository, medios } = await setup();
    await medios.create({ name: 'WhatsApp', channel: 'whatsapp', sourceKey: '111111', tags: [] });
    await repository.insertMany(seedEvents);
    await repository.insertFeedback(seedRatings);
    const app = createApp({
      internalSecret: 'test-internal-secret',
      statusReader: { read: async () => ({}) as never },
      jwtSecret: JWT_SECRET,
      analytics: new AnalyticsUseCases(repository, () => new Date('2026-06-10T12:00:00Z')),
      ...priceDeps().deps,
      medios: new MediosUseCases(medios),
    });
    return request(app).get(path).set('Authorization', `Bearer ${token}`);
  };
  const interactions = (query = '', e = events(), r = ratings()) => get(`/analytics/interactions?${RANGE}${query}`, e, r);
  const sessions = (query = '', e = events(), r = ratings()) => get(`/analytics/sessions?${RANGE}${query}`, e, r);

  describe(`${name}: session feedback`, () => {
    it('reports the feedback of the sessions that started in each row', async () => {
      const res = await interactions();
      expect(res.status).toBe(200);
      expect(res.body.rows).toHaveLength(1);
      expect(res.body.rows[0].interactions).toBe(7);
      expect(res.body.rows[0].feedback).toEqual({
        sessions: 4,
        positive: 1,
        positivePct: 25,
        negative: 1,
        negativePct: 25,
        none: 2,
        nonePct: 50,
      });
    });

    it('reports zero sessions on a day that only has the tail of an earlier session', async () => {
      const crossing = [ev('2026-06-08T23:50:00Z', 'a'), ev('2026-06-09T00:05:00Z', 'a')];
      const res = await interactions('', crossing, [rating('positive', 'a', '2026-06-09T00:40:00Z')]);
      const [first, second] = res.body.rows;
      expect(first.feedback).toMatchObject({ sessions: 1, positive: 1 });
      expect(second.feedback).toEqual({
        sessions: 0, positive: 0, positivePct: 0, negative: 0, negativePct: 0, none: 0, nonePct: 0,
      });
    });

    it.each<[string, number, number]>([
      ['positive', 1, 2],
      ['negative', 1, 1],
      ['none', 2, 4],
    ])('feedback=%s keeps %i sessions and their %i interactions', async (value, sessionCount, interactionCount) => {
      const s = await sessions(`&feedback=${value}`);
      expect(s.status).toBe(200);
      expect(s.body.sessions.total).toBe(sessionCount);
      const i = await interactions(`&feedback=${value}`);
      expect(i.body.interactions.total).toBe(interactionCount);
      expect(i.body.sessions.total).toBe(sessionCount);
    });

    it('computes users over the filtered sessions', async () => {
      const res = await sessions('&feedback=none');
      expect(res.body.users).toMatchObject({ total: 2, unique: 2 });
    });

    it('applies the filter to the previous period too', async () => {
      const older = [ev('2026-06-06T10:00:00Z', 'd'), ev('2026-06-06T15:00:00Z', 'e')];
      const res = await sessions('&feedback=negative', [...events(), ...older], [
        ...ratings(),
        rating('negative', 'd', '2026-06-06T10:40:00Z'),
      ]);
      expect(res.body.sessions.previous).toBe(1);
    });

    it('rejects an unknown feedback value', async () => {
      expect((await sessions('&feedback=meh')).status).toBe(400);
      expect((await interactions('&feedback=meh')).status).toBe(400);
    });

    it('gives a rating to the session of the last message before the anchor, not to later ones', async () => {
      const res = await sessions('&feedback=positive', events(), [rating('positive', 'a', '2026-06-08T17:00:00Z')]);
      expect(res.body.sessions.total).toBe(1);
      expect(res.body.avgDurationSeconds.value).toBe(0); // the one-message afternoon session
    });

    it('keeps the latest rating when a session was rated more than once', async () => {
      const twice = [
        rating('positive', 'b', '2026-06-08T11:05:00Z'),
        rating('negative', 'b', '2026-06-08T11:06:00Z'),
      ];
      expect((await sessions('&feedback=negative', events(), twice)).body.sessions.total).toBe(1);
      expect((await sessions('&feedback=positive', events(), twice)).body.sessions.total).toBe(0);
    });

    it('ignores a rating with no message before it, or only one older than 24 hours', async () => {
      const orphans = [rating('positive', 'b', '2026-06-08T10:59:00Z'), rating('positive', 'c', '2026-06-09T13:00:00Z')];
      expect((await sessions('&feedback=positive', events(), orphans)).body.sessions.total).toBe(0);
    });

    it('never matches another conversation, channel or source', async () => {
      const foreign = [
        rating('positive', 'zz', '2026-06-08T11:31:00Z'),
        rating('positive', 'b', '2026-06-08T11:31:00Z', { channel: 'web' }),
        rating('positive', 'b', '2026-06-08T11:31:00Z', { sourceKey: '222222' }),
      ];
      expect((await sessions('&feedback=positive', events(), foreign)).body.sessions.total).toBe(0);
    });

    it('never rates anonymous traffic', async () => {
      const anonymous = [ev('2026-06-08T10:00:00Z', 'a', { anonymous: true })];
      const res = await sessions('&feedback=none', anonymous, [rating('positive', 'a', '2026-06-08T10:05:00Z')]);
      expect(res.body.sessions.total).toBe(1);
    });

    it('stores one rating per feedbackKey', async () => {
      const { repository } = await setup();
      const one = rating('positive', 'a', '2026-06-08T10:40:00Z');
      expect(await repository.insertFeedback([one, { ...one, rating: 'negative' }])).toBe(1);
      expect(await repository.insertFeedback([one])).toBe(0);
    });
  });
}

runSuite('in-memory', async () => {
  const medios = new InMemoryMedioRepository();
  return { repository: new InMemoryMessageEventRepository(medios), medios };
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('real Postgres', () => {
  const schema = 'feedback_insights_test';
  let pool: Pool;
  beforeAll(async () => {
    const setup = new Pool({ connectionString: url });
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await setup.end();
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());
  runSuite('Pg', async () => {
    await pool.query('TRUNCATE message_events, message_replies, medios, session_feedback RESTART IDENTITY');
    return { repository: new PgMessageEventRepository(pool), medios: new PgMedioRepository(pool) };
  });
});

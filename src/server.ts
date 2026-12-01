import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { createApp } from './app';
import { createHandlerRegistry } from './application/handlers/createHandlerRegistry';
import { createIngestConsumer } from './application/streams/createIngestConsumer';
import { AnalyticsUseCases } from './application/use-cases/AnalyticsUseCases';
import { ImportRateCardUseCase } from './application/use-cases/ImportRateCardUseCase';
import { CostsUseCases } from './application/use-cases/CostsUseCases';
import { ModelUsagePricer } from './application/use-cases/ModelUsagePricer';
import { IngestBatchUseCase } from './application/use-cases/IngestBatchUseCase';
import { loadEnv } from './infrastructure/config/env';
import { PgBedrockPriceRepository } from './infrastructure/repositories/PgBedrockPriceRepository';
import { PgMessageEventRepository } from './infrastructure/repositories/PgMessageEventRepository';
import { PgMetaCostRepository } from './infrastructure/repositories/PgMetaCostRepository';
import { PgModelUsageRepository } from './infrastructure/repositories/PgModelUsageRepository';
import { PgRateCardRepository } from './infrastructure/repositories/PgRateCardRepository';
import { PgStatusEventRepository } from './infrastructure/repositories/PgStatusEventRepository';
import { parseRateCardFile } from './infrastructure/ratecards/parseRateCardFile';
import { RedisIngestStatusReader } from './infrastructure/streams/RedisIngestStatusReader';
import { RedisStreamBus } from './infrastructure/streams/RedisStreamBus';
import { logError, logInfo } from './shared/logger';

dotenv.config();

const bootstrap = async (): Promise<void> => {
  const env = loadEnv();
  const pool = new Pool(env.pgSsl ? { ssl: { rejectUnauthorized: false } } : {});

  // Blocking XREADGROUP gets its own connection so it never stalls regular commands.
  const commands = new Redis(env.redisUrl);
  const reader = new Redis(env.redisUrl);
  const bus = new RedisStreamBus(commands, reader);

  const messageEvents = new PgMessageEventRepository(pool);
  const statusEvents = new PgStatusEventRepository(pool);
  const usageEvents = new PgModelUsageRepository(pool);
  const rateCards = new PgRateCardRepository(pool);
  const useCase = new IngestBatchUseCase({
    bus,
    handlers: createHandlerRegistry({ messageEvents, statusEvents, usageEvents, now: () => new Date() }),
  });
  const consumer = createIngestConsumer({
    bus,
    useCase,
    consumer: env.consumerName,
    groupStartId: env.groupStartId,
  });
  consumer.start();

  const app = createApp({
    internalSecret: env.internalSecret,
    jwtSecret: env.jwtSecret,
    analytics: new AnalyticsUseCases(messageEvents, () => new Date()),
    costs: new CostsUseCases(
      new PgMetaCostRepository(pool),
      rateCards,
      new ModelUsagePricer(usageEvents, new PgBedrockPriceRepository(pool)),
      () => new Date(),
    ),
    rateCards: { importer: new ImportRateCardUseCase(rateCards, parseRateCardFile), imports: rateCards },
    statusReader: new RedisIngestStatusReader(commands),
  });
  const server = app.listen(env.port, () => {
    logInfo('server.started', { port: env.port, groupStartId: env.groupStartId });
  });

  const shutdown = async (): Promise<void> => {
    server.close();
    await consumer.stop();
    reader.disconnect();
    commands.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
};

bootstrap().catch((error) => {
  logError('server.start_failed', error);
  process.exit(1);
});

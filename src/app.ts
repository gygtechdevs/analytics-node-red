import { timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { ANALYTICS_INGEST_GROUP, ANALYTICS_STREAM } from './application/streams/streamNames';
import type { IngestStatusReader } from './infrastructure/streams/RedisIngestStatusReader';
import type { BudgetUseCase } from './application/use-cases/BudgetUseCase';
import type { FreeTierUseCase } from './application/use-cases/FreeTierUseCase';
import type { UpdateBudgetUseCase } from './application/use-cases/UpdateBudgetUseCase';
import type { AnalyticsUseCases } from './application/use-cases/AnalyticsUseCases';
import type { HandoffUseCases } from './application/use-cases/HandoffUseCases';
import type { CostsUseCases } from './application/use-cases/CostsUseCases';
import type { MediosUseCases } from './application/use-cases/MediosUseCases';
import type { ImportRateCardUseCase } from './application/use-cases/ImportRateCardUseCase';
import type { RateCardRepository } from './domain/repositories/RateCardRepository';
import { AnalyticsController } from './interfaces/http/controllers/AnalyticsController';
import { HandoffController } from './interfaces/http/controllers/HandoffController';
import { MediosController } from './interfaces/http/controllers/MediosController';
import { createMediosRoutes } from './interfaces/http/routes/mediosRoutes';
import { createAuthMiddleware } from './interfaces/http/middlewares/authMiddleware';
import { errorHandler } from './interfaces/http/middlewares/errorHandler';
import { CostAlertsController } from './interfaces/http/controllers/CostAlertsController';
import { CostsController } from './interfaces/http/controllers/CostsController';
import { RateCardsController } from './interfaces/http/controllers/RateCardsController';
import { createAnalyticsRoutes } from './interfaces/http/routes/analyticsRoutes';
import { createCostRoutes } from './interfaces/http/routes/costRoutes';
import { logError } from './shared/logger';

export interface AppDeps {
  internalSecret: string;
  statusReader: Pick<IngestStatusReader, 'read'>;
  /** HS256 secret shared with auth-service (AUTH_JWT_SECRET); verifies the read endpoints' JWT. */
  jwtSecret: string;
  analytics: AnalyticsUseCases;
  /** GET /analytics/handoffs. */
  handoffs: Pick<HandoffUseCases, 'summary'>;
  /** ADMIN-only CRUD under /analytics/medios. */
  medios: MediosUseCases;
  /** Cost reads (/costs/summary, /costs/daily, /costs/by-category, /costs/by-model). */
  costs: Pick<CostsUseCases, 'summary' | 'daily' | 'byCategory' | 'byModel'>;
  /** Current-month reads: /costs/free-tier and /costs/budget. */
  freeTier: Pick<FreeTierUseCase, 'execute'>;
  budget: Pick<BudgetUseCase, 'execute'>;
  /** ADMIN-only PUT /costs/budget. */
  updateBudget: Pick<UpdateBudgetUseCase, 'execute'>;
  /** Rate-card administration (ADMIN-only routes under /costs/rate-cards). */
  rateCards: { importer: Pick<ImportRateCardUseCase, 'execute'>; imports: Pick<RateCardRepository, 'listImports'> };
}

function secretMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.get('/internal/ingest/status', async (req: Request, res: Response) => {
    if (!secretMatches(req.header('x-internal-secret'), deps.internalSecret)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    try {
      res.json(await deps.statusReader.read(ANALYTICS_STREAM, ANALYTICS_INGEST_GROUP));
    } catch (error) {
      logError('ingest.status_failed', error);
      res.status(503).json({ error: 'redis unavailable' });
    }
  });

  const authenticate = createAuthMiddleware(deps.jwtSecret);
  app.use(
    createAnalyticsRoutes(new AnalyticsController(deps.analytics), new HandoffController(deps.handoffs), authenticate),
  );
  app.use(createMediosRoutes(new MediosController(deps.medios), authenticate));
  app.use(
    createCostRoutes(
      new CostsController(deps.costs),
      new RateCardsController(deps.rateCards.importer, deps.rateCards.imports),
      new CostAlertsController(deps.freeTier, deps.budget, deps.updateBudget),
      authenticate,
    ),
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use(errorHandler);

  return app;
}

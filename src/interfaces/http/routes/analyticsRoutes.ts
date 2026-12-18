import { Router, type RequestHandler } from 'express';
import type { AnalyticsController } from '../controllers/AnalyticsController';

/** Read-only aggregates: any valid JWT (same bar as intents). Five parity endpoints plus sessions and interactions, which only exist here. */
export function createAnalyticsRoutes(controller: AnalyticsController, authenticate: RequestHandler): Router {
  const router = Router();
  router.get('/analytics/summary', authenticate, controller.summary);
  router.get('/analytics/by-channel', authenticate, controller.byChannel);
  router.get('/analytics/top-tags', authenticate, controller.topTags);
  router.get('/analytics/daily', authenticate, controller.daily);
  router.get('/analytics/top-intents', authenticate, controller.topIntents);
  router.get('/analytics/sessions', authenticate, controller.sessions);
  router.get('/analytics/interactions', authenticate, controller.interactions);
  return router;
}

import express, { Router, type RequestHandler } from 'express';
import { requirePermission } from '../middlewares/authMiddleware';
import type { CostsController } from '../controllers/CostsController';
import type { RateCardsController } from '../controllers/RateCardsController';

/** Matches the gateway's `express.raw({ limit: '2mb' })` on the upload route. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

const FILE_TYPES = [
  'application/octet-stream',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];

/**
 * Cost reads accept any valid JWT (parity with the analytics reads); rate-card administration is
 * ADMIN only, checked before the upload body is buffered.
 */
export function createCostRoutes(costs: CostsController, rateCards: RateCardsController, authenticate: RequestHandler): Router {
  const router = Router();
  router.get('/costs/summary', authenticate, costs.summary);
  router.get('/costs/daily', authenticate, costs.daily);
  router.get('/costs/by-category', authenticate, costs.byCategory);
  router.get('/costs/by-model', authenticate, costs.byModel);
  const admin = [authenticate, requirePermission('ADMIN')];
  router.post('/costs/rate-cards', ...admin, express.raw({ type: FILE_TYPES, limit: MAX_UPLOAD_BYTES }), rateCards.upload);
  router.get('/costs/rate-cards', ...admin, rateCards.list);
  return router;
}

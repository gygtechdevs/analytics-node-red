import express, { Router, type RequestHandler } from 'express';
import { requirePermission } from '../middlewares/authMiddleware';
import type { MediosController } from '../controllers/MediosController';

/** Administration of medios: ADMIN only, checked before the body is parsed. */
export function createMediosRoutes(controller: MediosController, authenticate: RequestHandler): Router {
  const router = Router();
  const admin = [authenticate, requirePermission('ADMIN')];
  const json = express.json({ limit: '4kb' });
  router.get('/analytics/medios', ...admin, controller.list);
  router.post('/analytics/medios', ...admin, json, controller.create);
  router.put('/analytics/medios/:id', ...admin, json, controller.update);
  router.delete('/analytics/medios/:id', ...admin, controller.delete);
  return router;
}

import type { Request, Response } from 'express';
import type { CostsQuery, CostsUseCases } from '../../../application/use-cases/CostsUseCases';

const query = (req: Request): CostsQuery => ({ from: req.query.from, to: req.query.to });

/** Meta and model cost reads (USD). Additive to the five analytics endpoints. */
export class CostsController {
  constructor(private readonly costs: Pick<CostsUseCases, 'summary' | 'daily' | 'byCategory' | 'byModel'>) {}

  summary = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.costs.summary(query(req)));
  };

  daily = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.costs.daily(query(req)));
  };

  byCategory = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.costs.byCategory(query(req)));
  };

  byModel = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.costs.byModel(query(req)));
  };
}

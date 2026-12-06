import type { Request, Response } from 'express';
import type { BudgetUseCase } from '../../../application/use-cases/BudgetUseCase';
import type { FreeTierUseCase } from '../../../application/use-cases/FreeTierUseCase';
import type { UpdateBudgetUseCase } from '../../../application/use-cases/UpdateBudgetUseCase';

/** Current-month reads: the free service tier per business number and the monthly budget. */
export class CostAlertsController {
  constructor(
    private readonly freeTierUseCase: Pick<FreeTierUseCase, 'execute'>,
    private readonly budgetUseCase: Pick<BudgetUseCase, 'execute'>,
    private readonly updateBudgetUseCase: Pick<UpdateBudgetUseCase, 'execute'>,
  ) {}

  setBudget = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.updateBudgetUseCase.execute({ body: req.body, changedBy: req.auth?.sub ?? 'unknown' }));
  };

  freeTier = async (_req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.freeTierUseCase.execute());
  };

  budget = async (_req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.budgetUseCase.execute());
  };
}

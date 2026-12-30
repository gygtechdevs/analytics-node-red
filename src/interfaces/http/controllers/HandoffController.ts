import type { Request, Response } from 'express';
import type { HandoffUseCases } from '../../../application/use-cases/HandoffUseCases';

export class HandoffController {
  constructor(private readonly handoffs: Pick<HandoffUseCases, 'summary'>) {}

  summary = async (req: Request, res: Response): Promise<void> => {
    const { from, to, channel, medio, condicion } = req.query;
    res.status(200).json(await this.handoffs.summary({ from, to, channel, medio, condicion }));
  };
}

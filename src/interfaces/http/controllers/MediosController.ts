import type { Request, Response } from 'express';
import type { MediosUseCases } from '../../../application/use-cases/MediosUseCases';

export class MediosController {
  constructor(private readonly medios: MediosUseCases) {}

  list = async (_req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.medios.list());
  };

  create = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.medios.create(req.body));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.medios.update(req.params.id, req.body));
  };

  delete = async (req: Request, res: Response): Promise<void> => {
    await this.medios.delete(req.params.id);
    res.status(204).end();
  };
}

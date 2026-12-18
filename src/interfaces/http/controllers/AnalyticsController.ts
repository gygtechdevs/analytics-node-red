import type { Request, Response } from 'express';
import type { AnalyticsUseCases, RawQuery } from '../../../application/use-cases/AnalyticsUseCases';

const query = (req: Request): RawQuery => ({
  from: req.query.from,
  to: req.query.to,
  channel: req.query.channel,
  medio: req.query.medio,
  condicion: req.query.condicion,
  feedback: req.query.feedback,
  limit: req.query.limit,
});

export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsUseCases) {}

  summary = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.summary(query(req)));
  };

  byChannel = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.byChannel(query(req)));
  };

  topTags = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.topTags(query(req)));
  };

  daily = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.daily(query(req)));
  };

  sessions = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.sessions(query(req)));
  };

  interactions = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.interactions(query(req)));
  };

  topIntents = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.analytics.topIntents(query(req)));
  };
}

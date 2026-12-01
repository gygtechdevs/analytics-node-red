import type { Request, Response } from 'express';
import { ApplicationError } from '../../../application/errors/ApplicationError';
import type { ImportRateCardUseCase } from '../../../application/use-cases/ImportRateCardUseCase';
import type { RateCardRepository } from '../../../domain/repositories/RateCardRepository';

const DEFAULT_FILENAME = 'rate-card';
const MAX_FILENAME_LENGTH = 255;

/** The header is operator-supplied: keep only a plain file name (no path, no control characters). */
export function cleanFileName(header: string | undefined): string {
  const base = (header ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const name = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_FILENAME_LENGTH);
  return name === '' ? DEFAULT_FILENAME : name;
}

export class RateCardsController {
  constructor(
    private readonly importer: Pick<ImportRateCardUseCase, 'execute'>,
    private readonly imports: Pick<RateCardRepository, 'listImports'>,
  ) {}

  upload = async (req: Request, res: Response): Promise<void> => {
    if (!Buffer.isBuffer(req.body)) {
      throw new ApplicationError('A file body is required (Content-Type: application/octet-stream, text/csv or XLSX)', 400);
    }
    const result = await this.importer.execute({
      file: req.body,
      filename: cleanFileName(req.header('x-file-name')),
      effectiveFrom: req.query.effectiveFrom,
      currency: req.query.currency,
      importedBy: req.auth?.sub ?? 'unknown',
    });
    res.status(201).json(result);
  };

  list = async (_req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.imports.listImports());
  };
}

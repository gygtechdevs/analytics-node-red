import { createHash } from 'node:crypto';
import { RateCardError, type ParsedRateCard } from '../../domain/rateCard';
import { OTHER_MARKET } from '../../domain/metaCost';
import type { RateCardRepository } from '../../domain/repositories/RateCardRepository';
import { parseDay } from '../dates';
import { ApplicationError } from '../errors/ApplicationError';
import { logInfo } from '../../shared/logger';

const MAX_LISTED_MARKETS = 10;

export interface ImportRateCardInput {
  file: Buffer;
  filename: string;
  effectiveFrom: unknown;
  currency: unknown;
  /** JWT subject of the admin performing the upload. */
  importedBy: string;
}

export interface ImportRateCardResult {
  importId: number;
  rows: number;
  sha256: string;
}

export type RateCardParser = (file: Buffer) => Promise<ParsedRateCard>;

/** "Rest of Central & Eastern Europe" and "rest of central and eastern  europe" are the same market. */
export const marketKey = (name: string): string => name.replace(/&/g, ' and ').replace(/\s+/g, ' ').trim().toLowerCase();

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new ApplicationError(`${field} is required`, 400);
  return value.trim();
}

export class ImportRateCardUseCase {
  constructor(
    private readonly repository: RateCardRepository,
    private readonly parse: RateCardParser,
  ) {}

  async execute(input: ImportRateCardInput): Promise<ImportRateCardResult> {
    // Cheap request validation first: nothing is parsed or stored for a bad request.
    const effectiveFrom = requireText(input.effectiveFrom, 'effectiveFrom');
    parseDay(effectiveFrom, 'effectiveFrom');
    const currency = requireText(input.currency, 'currency').toUpperCase();
    if (currency !== 'USD') {
      throw new ApplicationError(`currency ${currency} is not supported: only USD rate cards can be imported`, 400);
    }

    const card = await this.parseFile(input.file);
    const rates = await this.canonicalRates(card);

    const sha256 = createHash('sha256').update(input.file).digest('hex');
    const saved = await this.repository.saveImport({
      filename: input.filename,
      sha256,
      currency: 'USD',
      effectiveFrom,
      importedBy: input.importedBy,
      rates,
    });
    if (saved.status === 'duplicate') {
      throw new ApplicationError('This rate card (same file and effective date) was already imported', 409);
    }
    logInfo('prices.import', { kind: 'meta', sha256, rows: rates.length, effectiveFrom, actor: input.importedBy });
    return { importId: saved.importId, rows: rates.length, sha256 };
  }

  private async parseFile(file: Buffer): Promise<ParsedRateCard> {
    try {
      return await this.parse(file);
    } catch (error) {
      if (error instanceof RateCardError) throw new ApplicationError(error.message, 422);
      throw error;
    }
  }

  /** Rejects markets we cannot map and rewrites the rest to the canonical names used by country_market. */
  private async canonicalRates(card: ParsedRateCard) {
    const known = new Map<string, string>();
    for (const market of [...(await this.repository.listMarkets()), OTHER_MARKET]) known.set(marketKey(market), market);

    const unknown = card.markets.filter((market) => !known.has(marketKey(market)));
    if (unknown.length > 0) {
      const listed = unknown.slice(0, MAX_LISTED_MARKETS).join(', ');
      const more = unknown.length > MAX_LISTED_MARKETS ? ` (+${unknown.length - MAX_LISTED_MARKETS} more)` : '';
      throw new ApplicationError(
        `Rate card has markets that are not in the country/market mapping: ${listed}${more}. Check the file layout or extend country_market.`,
        422,
      );
    }
    return card.rates.map((rate) => ({ ...rate, market: known.get(marketKey(rate.market)) as string }));
  }
}

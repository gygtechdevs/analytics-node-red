import type {
  NewRateImport,
  RateCardRepository,
  RateImportRecord,
  RateRow,
  SaveImportResult,
} from '../../src/domain/repositories/RateCardRepository';

/** In-memory price tables with the same duplicate rule as the unique constraint. */
export class InMemoryRateCardRepository implements RateCardRepository {
  readonly imports: RateImportRecord[] = [];
  readonly rates: RateRow[] = [];
  failNextSave: Error | null = null;

  constructor(
    private readonly countryMarkets: Record<string, string> = {},
    private readonly extraMarkets: string[] = [],
  ) {}

  async listMarkets(): Promise<string[]> {
    return [...new Set([...Object.values(this.countryMarkets), ...this.extraMarkets])];
  }

  async saveImport(input: NewRateImport): Promise<SaveImportResult> {
    if (this.failNextSave) {
      const error = this.failNextSave;
      this.failNextSave = null;
      throw error; // nothing was stored: the "transaction" rolled back
    }
    if (this.imports.some((i) => i.sha256 === input.sha256 && i.effectiveFrom === input.effectiveFrom)) {
      return { status: 'duplicate' };
    }
    const id = this.imports.length + 1;
    this.imports.push({
      id,
      filename: input.filename,
      sha256: input.sha256,
      currency: input.currency,
      effectiveFrom: input.effectiveFrom,
      importedBy: input.importedBy,
      importedAt: '2026-11-22T12:00:00.000Z',
      rowCount: input.rates.length,
    });
    for (const rate of input.rates) this.rates.push({ importId: id, ...rate, effectiveFrom: input.effectiveFrom });
    return { status: 'created', importId: id };
  }

  async listImports(): Promise<RateImportRecord[]> {
    return [...this.imports].reverse();
  }

  async listRates(): Promise<RateRow[]> {
    return [...this.rates];
  }

  async listCountryMarkets(): Promise<Map<string, string>> {
    return new Map(Object.entries(this.countryMarkets));
  }
}

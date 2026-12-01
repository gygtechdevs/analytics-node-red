import type { RateCategory } from '../rateCard';

export interface RateInput {
  market: string;
  category: RateCategory;
  rateUsd: number;
}

export interface NewRateImport {
  filename: string;
  sha256: string;
  currency: 'USD';
  /** YYYY-MM-DD. */
  effectiveFrom: string;
  importedBy: string;
  rates: RateInput[];
}

export type SaveImportResult = { status: 'created'; importId: number } | { status: 'duplicate' };

export interface RateImportRecord {
  id: number;
  filename: string;
  sha256: string;
  currency: 'USD';
  effectiveFrom: string;
  importedBy: string;
  importedAt: string;
  rowCount: number;
}

/** One stored rate with the version it belongs to. */
export interface RateRow {
  importId: number;
  market: string;
  category: string;
  rateUsd: number;
  /** YYYY-MM-DD. */
  effectiveFrom: string;
}

/** Price tables (append-only, versioned) plus the country -> Meta market mapping. */
export interface RateCardRepository {
  /** Market names the country mapping knows about; imported rate cards may only price these (+ Other). */
  listMarkets(): Promise<string[]>;
  /** All-or-nothing: the import row and every rate are stored together or not at all. */
  saveImport(input: NewRateImport): Promise<SaveImportResult>;
  /** Newest first. */
  listImports(): Promise<RateImportRecord[]>;
  listRates(): Promise<RateRow[]>;
  /** ISO-3166 alpha-2 -> market name. */
  listCountryMarkets(): Promise<Map<string, string>>;
}

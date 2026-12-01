/**
 * Meta "List rates" grid -> rates. Pure: it works on a grid of cell values (XLSX and CSV are decoded
 * elsewhere). It is deliberately strict: any layout it does not recognise is rejected with a message
 * that tells the operator what to fix, so a changed Meta layout can never be priced silently.
 *
 * NOTE: the layout (title rows, line-break header, extra per-token column) is taken from a public
 * description of Meta's file. It has not been validated against a real download.
 */
export const RATE_CATEGORIES = ['marketing', 'utility', 'authentication', 'authentication_international', 'service'] as const;
export type RateCategory = (typeof RATE_CATEGORIES)[number];

/** The header row is searched in this many leading rows (Meta puts ~5 title rows above it). */
export const HEADER_SCAN_ROWS = 15;
export const MAX_RATE_ROWS = 300;
/** Sanity bound: a per-message rate above this is a misread column, not a price. */
export const MAX_RATE_USD = 10;
const MAX_DECIMALS = 8;

/** Column label -> category. `required: false` columns may be absent from the file. */
const COLUMNS: ReadonlyArray<{ key: string; label: string; category: RateCategory; required: boolean }> = [
  { key: 'marketing', label: 'Marketing', category: 'marketing', required: true },
  { key: 'utility', label: 'Utility', category: 'utility', required: true },
  { key: 'authentication', label: 'Authentication', category: 'authentication', required: true },
  { key: 'authentication international', label: 'Authentication-International', category: 'authentication_international', required: false },
  { key: 'service', label: 'Service', category: 'service', required: true },
];

const NO_RATE = new Set(['', 'n/a', 'na', '-', '–', '—']);

export class RateCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateCardError';
  }
}

export interface ParsedRate {
  market: string;
  category: RateCategory;
  rateUsd: number;
}

export interface ParsedRateCard {
  rates: ParsedRate[];
  /** Markets that contribute at least one rate, in file order. */
  markets: string[];
  /** 1-based sheet row of the header. */
  headerRow: number;
  /** Rows that named a market but carried no rate (notes). */
  skippedRows: number;
}

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();

function text(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  return collapse(typeof cell === 'string' ? cell : String(cell));
}

/** "Authentication-\nInternational (USD)" -> { key: 'authentication international', currency: 'USD' }. */
function headerKey(cell: unknown): { key: string; currency: string | null } {
  let label = text(cell);
  let currency: string | null = null;
  const parenthetical = /\(([^)]*)\)\s*$/.exec(label);
  if (parenthetical) {
    const inner = (parenthetical[1] ?? '').trim();
    if (/^[A-Za-z]{3}$/.test(inner)) currency = inner.toUpperCase();
    label = label.slice(0, parenthetical.index);
  }
  return { key: label.toLowerCase().replace(/[-\s]+/g, ' ').trim(), currency };
}

const isBlankRow = (row: unknown[]): boolean => row.every((cell) => text(cell) === '');

function findHeader(grid: unknown[][]): { index: number; marketColumn: number } {
  for (let i = 0; i < Math.min(grid.length, HEADER_SCAN_ROWS); i += 1) {
    const marketColumn = (grid[i] ?? []).findIndex((cell) => headerKey(cell).key === 'market');
    if (marketColumn !== -1) return { index: i, marketColumn };
  }
  throw new RateCardError(
    `Unrecognized rate card layout: no header row containing "Market" was found in the first ${HEADER_SCAN_ROWS} rows. ` +
      'Upload the Meta "List rates" file for USD.',
  );
}

function mapColumns(header: unknown[], marketColumn: number): Map<number, (typeof COLUMNS)[number]> {
  const byColumn = new Map<number, (typeof COLUMNS)[number]>();
  const seen = new Set<string>();
  header.forEach((cell, column) => {
    if (column === marketColumn) return;
    const { key, currency } = headerKey(cell);
    const definition = COLUMNS.find((c) => c.key === key);
    if (!definition) return; // e.g. the per-token "Meta Business Agent" column: intentionally ignored
    if (seen.has(key)) {
      throw new RateCardError(`Unrecognized rate card layout: column "${definition.label}" appears more than once in the header.`);
    }
    if (currency && currency !== 'USD') {
      throw new RateCardError(`Rate card column "${definition.label}" is in ${currency}; only USD rate cards are supported.`);
    }
    seen.add(key);
    byColumn.set(column, definition);
  });
  const missing = COLUMNS.filter((c) => c.required && !seen.has(c.key)).map((c) => c.label);
  if (missing.length > 0) {
    throw new RateCardError(`Unrecognized rate card layout: the header is missing required column(s): ${missing.join(', ')}.`);
  }
  return byColumn;
}

function parseRate(cell: unknown, row: number, label: string): number | null {
  const where = `row ${row}, column "${label}"`;
  let amount: number;
  if (typeof cell === 'number') {
    amount = cell;
  } else {
    const raw = text(cell);
    if (NO_RATE.has(raw.toLowerCase())) return null;
    const cleaned = raw.replace(/[$\s,]/g, '');
    if (!/^(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) {
      throw new RateCardError(`Invalid rate at ${where}: "${raw}" is not a non-negative amount.`);
    }
    amount = Number(cleaned);
  }
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_RATE_USD) {
    throw new RateCardError(`Invalid rate at ${where}: ${String(cell)} is outside 0..${MAX_RATE_USD} USD.`);
  }
  if (Math.abs(Math.round(amount * 10 ** MAX_DECIMALS) / 10 ** MAX_DECIMALS - amount) > 1e-12) {
    throw new RateCardError(`Invalid rate at ${where}: ${String(cell)} has more than ${MAX_DECIMALS} decimals.`);
  }
  return amount;
}

export function parseRateGrid(grid: unknown[][]): ParsedRateCard {
  const { index, marketColumn } = findHeader(grid);
  const columns = mapColumns(grid[index] ?? [], marketColumn);

  const rates: ParsedRate[] = [];
  const markets: string[] = [];
  const seenMarkets = new Map<string, string>();
  let dataRows = 0;
  let skippedRows = 0;

  for (let i = index + 1; i < grid.length; i += 1) {
    const row = grid[i] ?? [];
    const sheetRow = i + 1;
    if (isBlankRow(row)) {
      if (dataRows > 0) break; // end of the table: anything below is footnotes
      continue;
    }
    const market = text(row[marketColumn]);
    if (market === '') {
      throw new RateCardError(`Unrecognized rate card layout: row ${sheetRow} has values but no market name.`);
    }
    dataRows += 1;
    if (dataRows > MAX_RATE_ROWS) {
      throw new RateCardError(`Rate card has too many rows (maximum ${MAX_RATE_ROWS} markets).`);
    }
    const found: ParsedRate[] = [];
    for (const [column, definition] of columns) {
      const rateUsd = parseRate(row[column], sheetRow, definition.label);
      if (rateUsd !== null) found.push({ market, category: definition.category, rateUsd });
    }
    if (found.length === 0) {
      skippedRows += 1;
      continue;
    }
    const key = market.toLowerCase();
    if (seenMarkets.has(key)) {
      throw new RateCardError(`Market "${seenMarkets.get(key)}" appears more than once (row ${sheetRow}).`);
    }
    seenMarkets.set(key, market);
    markets.push(market);
    rates.push(...found);
  }

  if (rates.length === 0) {
    throw new RateCardError('No rates were found below the header row (every market row was empty or n/a).');
  }
  return { rates, markets, headerRow: index + 1, skippedRows };
}

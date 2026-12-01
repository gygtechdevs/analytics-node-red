import { parse as parseCsv } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { RateCardError, parseRateGrid, type ParsedRateCard } from '../../domain/rateCard';

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // XLSX is a zip: Meta's ".csv" downloads are workbooks
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]); // legacy .xls
/** Guards the in-memory grid: a rate card is a few dozen rows. */
const MAX_SHEET_ROWS = 2000;

type Grid = unknown[][];

function unwrap(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return value;
  const cell = value as Record<string, unknown>;
  if (Array.isArray(cell.richText)) return (cell.richText as Array<{ text?: string }>).map((part) => part.text ?? '').join('');
  if ('result' in cell) return unwrap(cell.result); // formula cell: use the cached result
  if (typeof cell.text === 'string') return cell.text; // hyperlink
  if ('error' in cell) return String(cell.error);
  return String(value);
}

function sheetGrid(sheet: ExcelJS.Worksheet): Grid {
  if (sheet.rowCount > MAX_SHEET_ROWS) {
    throw new RateCardError(`Sheet "${sheet.name}" has ${sheet.rowCount} rows; a rate card has far fewer.`);
  }
  const grid: Grid = [];
  for (let r = 1; r <= sheet.rowCount; r += 1) {
    grid.push(Array.from(sheet.getRow(r).values as ArrayLike<unknown>).slice(1).map(unwrap));
  }
  return grid;
}

async function parseWorkbook(file: Buffer): Promise<ParsedRateCard> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw new RateCardError('The file looks like a zip but could not be read as an XLSX workbook.');
  }
  if (workbook.worksheets.length === 0) throw new RateCardError('The XLSX workbook has no sheets.');

  let firstError: RateCardError | null = null;
  for (const sheet of workbook.worksheets) {
    try {
      return parseRateGrid(sheetGrid(sheet));
    } catch (error) {
      if (!(error instanceof RateCardError)) throw error;
      firstError ??= new RateCardError(`Sheet "${sheet.name}": ${error.message}`);
    }
  }
  throw firstError as RateCardError;
}

function parseCsvFile(file: Buffer): ParsedRateCard {
  let grid: Grid;
  try {
    grid = parseCsv(file, { bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: false }) as Grid;
  } catch (error) {
    throw new RateCardError(`The file could not be read as CSV: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseRateGrid(grid);
}

/**
 * Detects the real format from the bytes (the extension is not trusted) and parses it. Throws
 * RateCardError, with an operator-readable message, for anything that is not a recognised rate card.
 */
export async function parseRateCardFile(file: Buffer): Promise<ParsedRateCard> {
  if (file.length === 0) throw new RateCardError('The uploaded file is empty.');
  if (file.subarray(0, 4).equals(ZIP_MAGIC)) return parseWorkbook(file);
  if (file.subarray(0, 4).equals(OLE_MAGIC)) {
    throw new RateCardError('The legacy binary .xls format is not supported: save the rate card as XLSX or CSV.');
  }
  if (file.includes(0)) {
    throw new RateCardError('The file is binary and not a supported rate card format (expected XLSX or CSV).');
  }
  return parseCsvFile(file);
}

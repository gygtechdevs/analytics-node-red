import ExcelJS from 'exceljs';

/**
 * SYNTHETIC rate-card fixtures that mimic the layout described for Meta's per-currency "List rates"
 * file (title rows, a header with an embedded line break, extra per-token column). They are NOT a
 * real Meta file and the numbers below are TEST-ONLY placeholders, not prices: the parser has not
 * been validated against a real Meta download.
 */
export const TEST_ONLY_RATES = {
  Argentina: { marketing: 0.0111, utility: 0.0022, authentication: 0.0033, authenticationInternational: 0.0444, service: 0.0055 },
  Brazil: { marketing: 0.0222, utility: 0.0066, authentication: 0.0077, authenticationInternational: 0.0555, service: 0.0088 },
} as const;

export const SYNTHETIC_HEADER = [
  'Market',
  'Marketing',
  'Utility',
  'Authentication',
  'Authentication-\nInternational',
  'Service',
  'Meta Business Agent\n(per token)',
];

/** Five title rows, then the header, then one row per market (synthetic layout). */
export function syntheticGrid(): unknown[][] {
  return [
    ['SYNTHETIC TEST FIXTURE - not a real rate card'],
    ['List rates (USD) - fictional values'],
    ['Effective date: test only'],
    [],
    ['Rates are per message'],
    SYNTHETIC_HEADER,
    ['Argentina', ...Object.values(TEST_ONLY_RATES.Argentina), 0.999],
    ['Brazil', ...Object.values(TEST_ONLY_RATES.Brazil), 0.999],
  ];
}

export function syntheticCsv(grid: unknown[][] = syntheticGrid()): Buffer {
  const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return Buffer.from(grid.map((row) => row.map(cell).join(',')).join('\n'), 'utf8');
}

/** Real XLSX bytes (used even when the operator's file is named .csv). */
export async function syntheticXlsx(grid: unknown[][] = syntheticGrid(), sheetName = 'List rates'): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  for (const row of grid) sheet.addRow(row as ExcelJS.CellValue[]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { RateCardError } from '../../src/domain/rateCard';
import { parseRateCardFile } from '../../src/infrastructure/ratecards/parseRateCardFile';
import { SYNTHETIC_HEADER, TEST_ONLY_RATES, syntheticCsv, syntheticGrid, syntheticXlsx } from '../fixtures/rateCardFixtures';

/** Contract tests on SYNTHETIC fixtures only: no real Meta file was available offline. */
const rateOf = (card: Awaited<ReturnType<typeof parseRateCardFile>>, market: string, category: string) =>
  card.rates.find((r) => r.market === market && r.category === category)?.rateUsd;

const rejection = async (file: Buffer): Promise<RateCardError> => {
  try {
    await parseRateCardFile(file);
  } catch (error) {
    if (error instanceof RateCardError) return error;
    throw error;
  }
  throw new Error('expected the file to be rejected');
};

describe('parseRateCardFile: XLSX (even when the operator names it .csv)', () => {
  it('reads title rows, the line-break header and the markets from a real workbook', async () => {
    const card = await parseRateCardFile(await syntheticXlsx());
    expect(card.markets).toEqual(['Argentina', 'Brazil']);
    expect(card.headerRow).toBe(6);
    expect(rateOf(card, 'Argentina', 'authentication_international')).toBe(TEST_ONLY_RATES.Argentina.authenticationInternational);
    expect(card.rates.some((r) => r.rateUsd === 0.999)).toBe(false);
  });

  it('unwraps rich text headers and formula cells', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('List rates');
    sheet.addRow(['title']);
    sheet.addRow([{ richText: [{ text: 'Mar' }, { text: 'ket' }] }, { richText: [{ text: 'Marketing' }] }, 'Utility', 'Authentication', 'Service']);
    sheet.addRow(['Chile', { formula: '0.1+0.1', result: 0.2 }, '0.0033', 0.5, 1]);
    const card = await parseRateCardFile(Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(rateOf(card, 'Chile', 'marketing')).toBe(0.2);
    expect(rateOf(card, 'Chile', 'utility')).toBe(0.0033);
  });

  it('uses the first sheet that has a valid rate header and skips notes sheets', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Notes').addRow(['Read me first']);
    const rates = workbook.addWorksheet('List rates');
    for (const row of syntheticGrid()) rates.addRow(row as ExcelJS.CellValue[]);
    const card = await parseRateCardFile(Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(card.markets).toEqual(['Argentina', 'Brazil']);
  });

  it('rejects a workbook whose sheets have no recognisable header, naming the sheet', async () => {
    const error = await rejection(await syntheticXlsx([['Country', 'Price'], ['Chile', 1]], 'Prices'));
    expect(error.message).toContain('Prices');
    expect(error.message).toMatch(/header row/i);
  });

  it('rejects bytes that start like a zip but are not a workbook', async () => {
    const error = await rejection(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('not really a workbook')]));
    expect(error.message).toMatch(/xlsx/i);
  });
});

describe('parseRateCardFile: CSV', () => {
  it('reads a CSV with a quoted line-break header and ragged title rows', async () => {
    const card = await parseRateCardFile(syntheticCsv());
    expect(card.markets).toEqual(['Argentina', 'Brazil']);
    expect(rateOf(card, 'Brazil', 'marketing')).toBe(TEST_ONLY_RATES.Brazil.marketing);
    expect(rateOf(card, 'Argentina', 'authentication_international')).toBe(TEST_ONLY_RATES.Argentina.authenticationInternational);
  });

  it('accepts a UTF-8 BOM, CRLF line endings and quoted amounts', async () => {
    const csv = ['﻿Market,Marketing,Utility,Authentication,Service', 'Chile,"$0.0250",0.5,0.7,0.9', ''].join('\r\n');
    const card = await parseRateCardFile(Buffer.from(csv, 'utf8'));
    expect(rateOf(card, 'Chile', 'marketing')).toBe(0.025);
    expect(card.headerRow).toBe(1);
  });

  it('rejects a CSV with the wrong layout', async () => {
    const error = await rejection(Buffer.from('Country,Price\nChile,1\n', 'utf8'));
    expect(error.message).toMatch(/header row/i);
    expect(error.message).toMatch(/Market/);
  });

  it('rejects a CSV missing a required column, naming it', async () => {
    const header = SYNTHETIC_HEADER.filter((h) => h !== 'Utility');
    expect((await rejection(syntheticCsv([header, ['Chile', 1, 1, 1, 1, 1]]))).message).toContain('Utility');
  });
});

describe('parseRateCardFile: unsupported input', () => {
  it('rejects an empty file', async () => {
    expect((await rejection(Buffer.alloc(0))).message).toMatch(/empty/i);
  });

  it('rejects the legacy binary .xls format with advice', async () => {
    const error = await rejection(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    expect(error.message).toMatch(/\.xls/);
    expect(error.message).toMatch(/xlsx or csv/i);
  });

  it('rejects other binary content (for example a PDF) instead of guessing', async () => {
    const error = await rejection(Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0x00, 0x01, 0x02])]));
    expect(error.message).toMatch(/not a supported|binary/i);
  });
});

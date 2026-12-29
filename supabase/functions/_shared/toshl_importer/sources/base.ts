import type { Settings, SkippedRow, SourceFile, Transaction } from "../models.ts";
import { type CsvRow, type CsvTable, parseCsv } from "../support/csv.ts";
import { parseIsoDate } from "../support/dates.ts";
import { Decimal } from "../support/decimal.ts";

export class ParseError extends Error {}

// One adapter per statement format. `detect` decides by content, and `parse`
// fills `transactions` and `skipped`.
export abstract class Source {
  readonly file: SourceFile;
  readonly settings: Settings;
  readonly transactions: Transaction[] = [];
  readonly skipped: SkippedRow[] = [];

  constructor(file: SourceFile, settings: Settings) {
    this.file = file;
    this.settings = settings;
  }

  call(): this {
    this.parse();
    return this;
  }

  protected abstract parse(): void;

  protected fail(row: number, problem: string): never {
    throw new ParseError(`row ${row} ${problem}`);
  }

  protected skip(row: number, reason: string, data: Record<string, unknown>): void {
    this.skipped.push({ row, reason, ...data });
  }

  protected amount(row: number, value: string, text = value): Decimal {
    return Decimal.parse(text) ?? this.fail(row, `has an invalid amount ${JSON.stringify(value)}`);
  }

  protected isoDate(row: number, value: string): string {
    return parseIsoDate(value) ?? this.fail(row, `has an invalid date ${JSON.stringify(value)}`);
  }
}

export abstract class CsvSource extends Source {
  protected abstract readonly requiredHeaders: readonly string[];

  protected abstract processRow(row: CsvRow): void;

  protected parse(): void {
    let table: CsvTable;

    try {
      table = parseCsv(this.file.text);
    } catch (error) {
      throw new ParseError((error as Error).message);
    }

    const missing = this.requiredHeaders.filter((header) => !table.headers.includes(header));
    if (missing.length > 0) throw new ParseError(`missing columns: ${missing.join(", ")}`);

    table.rows.forEach((row) => this.processRow(row));
  }
}

export function detectCsv(
  file: SourceFile,
  requiredHeaders: readonly string[],
  matchesRow?: (row: CsvRow) => boolean,
): boolean {
  try {
    const table = parseCsv(file.text);
    return requiredHeaders.every((header) => table.headers.includes(header)) &&
      (!matchesRow || table.rows.some(matchesRow));
  } catch {
    return false;
  }
}

import type { Settings, SkippedRow, SourceFile, Transaction } from "../models.ts";
import { detectSource, type SourceAdapter } from "../sources.ts";
import { compareText } from "../support/text.ts";
import { ParseError } from "./base.ts";

export interface FileResult {
  name: string;
  adapter: SourceAdapter;
  transactions: Transaction[];
  skipped: SkippedRow[];
}

export interface FileError {
  name: string;
  message: string;
}

export class IngestError extends Error {
  readonly errors: FileError[];

  constructor(errors: FileError[]) {
    super(["Source errors:", ...errors.map((error) => `  ${error.name}: ${error.message}`)].join("\n"));
    this.errors = errors;
  }
}

// Parses every file, or none: one unreadable statement rejects the upload.
export function ingest(files: SourceFile[], settings: Settings) {
  const results: FileResult[] = [];
  const errors: FileError[] = [];

  for (const file of files) {
    const adapter = detectSource(file);

    if (!adapter) {
      errors.push({ name: file.name, message: "unsupported source" });
      continue;
    }

    try {
      const { transactions, skipped } = new adapter(file, settings).call();
      results.push({ name: file.name, adapter, transactions, skipped });
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      errors.push({ name: file.name, message: error.message });
    }
  }

  if (errors.length > 0) throw new IngestError(errors);

  return {
    files: results,
    transactions: results.flatMap((result) => result.transactions).sort(newestFirst),
  };
}

function newestFirst(left: Transaction, right: Transaction): number {
  return compareText(right.date, left.date) ||
    compareText(left.vendor.toLowerCase(), right.vendor.toLowerCase()) ||
    left.amount - right.amount;
}

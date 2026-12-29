import type { SourceFile } from "../models.ts";
import { strip } from "../support/text.ts";
import { ParseError, Source } from "./base.ts";

const REQUIRED_KEYS = ["vendor", "amount", "date"];

export class CanonicalJson extends Source {
  static readonly label = "Canonical JSON";

  static detect(file: SourceFile): boolean {
    try {
      const data = JSON.parse(file.text);
      return Array.isArray(data) &&
        data.every((row) => isObject(row) && REQUIRED_KEYS.every((key) => key in row));
    } catch {
      return false;
    }
  }

  protected parse(): void {
    let data: unknown;

    try {
      data = JSON.parse(this.file.text);
    } catch {
      throw new ParseError("expected valid JSON");
    }

    if (!Array.isArray(data)) throw new ParseError("expected a JSON array");

    data.forEach((row, index) => {
      const number = index + 1;
      if (!isObject(row)) this.fail(number, "must be an object");

      const vendor = strip(row.vendor);
      if (!vendor) this.fail(number, "has an empty vendor");

      const amount = this.amount(number, String(row.amount ?? ""));
      if (amount.isZero) this.fail(number, "has a zero amount");

      this.transactions.push({
        vendor,
        amount: amount.toNumber(),
        date: this.isoDate(number, String(row.date ?? "")),
      });
    });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

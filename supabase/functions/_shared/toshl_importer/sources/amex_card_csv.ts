import type { SourceFile } from "../models.ts";
import type { CsvRow } from "../support/csv.ts";
import { parseDayMonthYear } from "../support/dates.ts";
import { collapseWhitespace, strip } from "../support/text.ts";
import { CsvSource, detectCsv } from "./base.ts";

const REQUIRED_HEADERS = [
  "Date",
  "Date Processed",
  "Description",
  "Card Member",
  "Account #",
  "Amount",
];

const PAYMENT_PATTERN = /^payment\b.*\b(?:received|thank|credit)\b/i;

export class AmexCardCsv extends CsvSource {
  static readonly label = "Amex";

  protected readonly requiredHeaders = REQUIRED_HEADERS;

  static detect(file: SourceFile): boolean {
    return detectCsv(file, REQUIRED_HEADERS);
  }

  protected processRow(row: CsvRow): void {
    const vendor = collapseWhitespace(row.get("Description"));
    const rawDate = row.get("Date");
    const date = parseDayMonthYear(rawDate) ??
      this.fail(row.number, `has an invalid date ${JSON.stringify(rawDate)}`);

    if (!vendor) this.fail(row.number, "has an empty description");

    const rawAmount = row.get("Amount");
    const amount = this.amount(row.number, rawAmount, rawAmount.replace(/[$,]/g, ""));
    const details = {
      vendor,
      amount: strip(rawAmount),
      date,
      card_member: strip(row.get("Card Member")),
    };

    if (amount.isZero) return this.skip(row.number, "zero amount", details);
    if (PAYMENT_PATTERN.test(vendor)) return this.skip(row.number, "payment", details);

    this.transactions.push({ vendor, amount: amount.toNumber(), date });
  }
}

import type { SourceFile } from "../models.ts";
import type { CsvRow } from "../support/csv.ts";
import type { Decimal } from "../support/decimal.ts";
import { collapseWhitespace, strip } from "../support/text.ts";
import { CsvSource, detectCsv } from "./base.ts";

const REQUIRED_HEADERS = [
  "ID",
  "Status",
  "Direction",
  "Created on",
  "Source amount (after fees)",
  "Source currency",
  "Target name",
  "Target amount (after fees)",
  "Target currency",
];

export class WiseTransactionsCsv extends CsvSource {
  static readonly label = "Wise";

  protected readonly requiredHeaders = REQUIRED_HEADERS;

  static detect(file: SourceFile): boolean {
    return detectCsv(file, REQUIRED_HEADERS);
  }

  protected processRow(row: CsvRow): void {
    const direction = strip(row.get("Direction")).toUpperCase();
    const status = strip(row.get("Status")).toUpperCase();
    const date = this.isoDate(row.number, row.get("Created on"));
    const currency = strip(row.get("Source currency")).toUpperCase();
    const source_id = strip(row.get("ID"));
    const skip = (reason: string) =>
      this.skip(row.number, reason, {
        source_id,
        date,
        amount: strip(row.get("Source amount (after fees)")),
        currency,
      });

    if (direction === "NEUTRAL") return skip("balance conversion");
    if (direction === "IN") return skip("credit");
    if (direction !== "OUT") return skip("unsupported direction");
    if (status !== "COMPLETED" && !status.startsWith("PENDING")) return skip(`status ${status}`);

    const amount = this.#debitedAmount(row, currency);
    if (amount.isZero) return skip("zero amount");

    const vendor = collapseWhitespace(row.get("Target name"));
    if (!vendor) this.fail(row.number, "has an empty target name");

    this.transactions.push({ vendor, amount: amount.toNumber(), date, currency, source_id });
  }

  #debitedAmount(row: CsvRow, currency: string): Decimal {
    const raw = row.get("Source amount (after fees)");
    const amount = this.amount(row.number, raw, raw.replaceAll(",", ""));

    if (amount.isNegative) {
      this.fail(row.number, `has a negative source amount ${JSON.stringify(raw)}`);
    }

    const rawFee = row.get("Source fee amount");
    const fee = this.amount(row.number, rawFee, strip(rawFee.replaceAll(",", "")) || "0");
    if (fee.isZero) return amount;

    const feeCurrency = strip(row.get("Source fee currency")).toUpperCase();
    if (feeCurrency !== currency) {
      this.fail(row.number, `has a ${feeCurrency} fee on a ${currency} amount`);
    }

    return amount.add(fee);
  }
}

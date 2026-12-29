import type { SourceFile } from "../models.ts";
import type { CsvRow } from "../support/csv.ts";
import { collapseWhitespace, strip } from "../support/text.ts";
import { CsvSource, detectCsv } from "./base.ts";

const REQUIRED_HEADERS = [
  "transaction_date",
  "transaction_type",
  "status",
  "merchant",
  "amount",
  "currency",
];

const PROCESSOR_PREFIX = /^(?:WL|SQ|PG)\s*\*\s*/i;

export class WealthsimpleCreditCardCsv extends CsvSource {
  static readonly label = "Wealthsimple";

  protected readonly requiredHeaders = REQUIRED_HEADERS;

  static detect(file: SourceFile): boolean {
    return detectCsv(file, REQUIRED_HEADERS);
  }

  protected processRow(row: CsvRow): void {
    const type = strip(row.get("transaction_type"));
    const status = strip(row.get("status"));
    const currency = strip(row.get("currency")).toUpperCase();
    const merchant = collapseWhitespace(row.get("merchant").replace(PROCESSOR_PREFIX, ""));
    const details = {
      vendor: merchant,
      amount: strip(row.get("amount")),
      date: strip(row.get("transaction_date")),
      category: strip(row.get("category")),
    };

    if (status !== "Completed") {
      return this.skip(row.number, `status ${JSON.stringify(status)}`, details);
    }

    if (currency !== this.settings.base_currency) {
      return this.skip(row.number, `unsupported currency ${JSON.stringify(currency)}`, details);
    }

    if (type.toLowerCase() === "payment") return this.skip(row.number, "payment", details);

    if (!["purchase", "refund"].includes(type.toLowerCase())) {
      return this.skip(row.number, `unsupported transaction_type ${JSON.stringify(type)}`, details);
    }

    const amount = this.amount(row.number, row.get("amount"), row.get("amount").replaceAll(",", ""));
    const date = this.isoDate(row.number, row.get("transaction_date"));

    if (amount.isZero) return this.skip(row.number, "zero amount", details);
    if (!merchant) this.fail(row.number, "has an empty merchant");

    // The source sign encodes cash flow: purchases are negative and refunds are
    // positive. Canonical amounts are the opposite, so a reversal posted as a
    // positive purchase becomes a refund.
    this.transactions.push({ vendor: merchant, amount: amount.negate().toNumber(), date });
  }
}

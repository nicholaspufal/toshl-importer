import type { SourceFile } from "../models.ts";
import { ownerForAccount } from "../settings.ts";
import type { CsvRow } from "../support/csv.ts";
import { Decimal } from "../support/decimal.ts";
import { asciiEqual, strip } from "../support/text.ts";
import { CsvSource, detectCsv } from "./base.ts";

const REQUIRED_HEADERS = [
  "effective_date",
  "account_id",
  "account_type",
  "activity_sub_type",
  "description",
  "currency",
  "net_cash_amount",
];

// A mid-month export. Only salary deposits are complete enough to import; the
// monthly statement covers the rest.
export class WealthsimpleChequingPartialCsv extends CsvSource {
  static readonly label = "Wealthsimple Chequing (partial)";

  protected readonly requiredHeaders = REQUIRED_HEADERS;

  static detect(file: SourceFile): boolean {
    return detectCsv(file, REQUIRED_HEADERS, isChequing);
  }

  protected processRow(row: CsvRow): void {
    const account = strip(row.get("account_id"));
    const owner = ownerForAccount(this.settings, account)?.name ??
      this.fail(row.number, `has unknown chequing account ${JSON.stringify(account)}`);
    const date = this.isoDate(row.number, row.get("effective_date"));
    const currency = strip(row.get("currency")).toUpperCase();
    const skip = (reason: string) =>
      this.skip(row.number, reason, {
        vendor: strip(row.get("description")),
        amount: strip(row.get("net_cash_amount")),
        date,
        account,
        owner,
      });

    if (currency !== this.settings.base_currency) {
      return skip(`unsupported currency ${JSON.stringify(currency)}`);
    }

    const rawAmount = row.get("net_cash_amount");
    const amount = this.amount(row.number, rawAmount, rawAmount.replace(/[$,]/g, ""));

    if (amount.isZero) return skip("zero amount");
    if (!isChequing(row)) return skip("partial statement: non-chequing row");

    const minimum = Decimal.parse(this.settings.salary_minimum) ?? Decimal.parse(0)!;
    const directDeposit = /direct deposit/i.test(row.get("description"));
    const largeEnough = amount.compare(minimum) >= 0;

    if (directDeposit && !amount.isNegative && !largeEnough) {
      return skip("partial statement: direct deposit below salary threshold");
    }

    if (
      !directDeposit || amount.isNegative ||
      !asciiEqual(strip(row.get("activity_sub_type")), "AFT_IN")
    ) {
      return skip("partial statement: non-salary");
    }

    this.transactions.push({
      vendor: `Salary - ${owner}`,
      amount: amount.negate().toNumber(),
      date,
      account,
      owner,
    });
  }
}

function isChequing(row: CsvRow): boolean {
  return asciiEqual(strip(row.get("account_type")), "Chequing");
}

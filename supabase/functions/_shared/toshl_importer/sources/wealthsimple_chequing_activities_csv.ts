import type { SourceFile } from "../models.ts";
import { ownerForAccount } from "../settings.ts";
import type { CsvRow } from "../support/csv.ts";
import { asciiEqual, strip } from "../support/text.ts";
import { CsvSource, detectCsv } from "./base.ts";

const REQUIRED_HEADERS = [
  "transaction_date",
  "transaction_time",
  "account_number",
  "account_type",
  "transaction_type",
  "transaction_sub_type",
  "status",
  "payee",
  "payee_email",
  "amount",
  "currency",
  "notes",
];

const CREDIT_CARD_PAYMENT_PATTERN = /credit card payment/i;
const CARD_ISSUER_PATTERN = /AMEX|AMERICAN EXPRESS|VISA|MASTERCARD|CREDIT CARD/i;
const INTERNAL_TRANSFER_PATTERN = /^(?:internal\s+)?transfer$/i;

export class WealthsimpleChequingActivitiesCsv extends CsvSource {
  static readonly label = "Wealthsimple Chequing (activities)";

  protected readonly requiredHeaders = REQUIRED_HEADERS;

  static detect(file: SourceFile): boolean {
    return detectCsv(file, REQUIRED_HEADERS, isChequing);
  }

  protected processRow(row: CsvRow): void {
    const account = strip(row.get("account_number"));
    const owner = ownerForAccount(this.settings, account)?.name;
    const date = this.isoDate(row.number, row.get("transaction_date"));
    const currency = strip(row.get("currency")).toUpperCase();
    const type = strip(row.get("transaction_type"));
    const vendor = strip(row.get("payee")) || type;
    const skip = (reason: string) =>
      this.skip(row.number, reason, {
        vendor,
        amount: strip(row.get("amount")),
        date,
        account,
        owner: owner ?? null,
      });

    if (currency !== this.settings.base_currency) {
      return skip(`unsupported currency ${JSON.stringify(currency)}`);
    }

    const amount = this.amount(row.number, row.get("amount"), row.get("amount").replace(/[$,]/g, ""));

    if (!isChequing(row)) return skip("non-chequing row");
    if (!owner) this.fail(row.number, `has unknown chequing account ${JSON.stringify(account)}`);
    if (amount.isZero) return skip("zero amount");

    const status = strip(row.get("status"));
    if (!asciiEqual(status, "Completed")) return skip(`non-completed ${JSON.stringify(status)}`);
    if (isCreditCardPayment(type, row.get("payee"))) return skip("credit card payment");
    if (INTERNAL_TRANSFER_PATTERN.test(type)) return skip("internal transfer");
    if (!vendor) this.fail(row.number, "has no payee or transaction type");

    this.transactions.push({ vendor, amount: amount.negate().toNumber(), date, account, owner });
  }
}

function isChequing(row: CsvRow): boolean {
  return asciiEqual(strip(row.get("account_type")), "Chequing");
}

function isCreditCardPayment(type: string, payee: string): boolean {
  return CREDIT_CARD_PAYMENT_PATTERN.test(type) ||
    (asciiEqual(type, "withdrawal") && CARD_ISSUER_PATTERN.test(payee));
}

import type { SourceFile } from "../models.ts";
import { ownerForAccount, ownerFromFilename } from "../settings.ts";
import type { CsvRow } from "../support/csv.ts";
import { strip } from "../support/text.ts";
import { CsvSource, detectCsv, ParseError } from "./base.ts";

const REQUIRED_HEADERS = ["date", "transaction", "description", "amount", "balance", "currency"];

const KNOWN_TRANSACTIONS = [
  "INT",
  "AFT_OUT",
  "AFT_IN",
  "GIVEAWAY",
  "OBP_OUT",
  "TRFOUTTF",
  "MONEY_MOVEMENT_IN",
  "SPEND",
  "E_TRFIN",
  "E_TRFOUT",
];

export class WealthsimpleChequingMonthlyCsv extends CsvSource {
  static readonly label = "Wealthsimple Chequing";

  protected readonly requiredHeaders = REQUIRED_HEADERS;
  #account?: string;
  #owner = "";

  static detect(file: SourceFile): boolean {
    return detectCsv(
      file,
      REQUIRED_HEADERS,
      (row) => KNOWN_TRANSACTIONS.includes(strip(row.get("transaction")).toUpperCase()),
    );
  }

  // The statement does not say whose account it is, so the file name must.
  protected override parse(): void {
    this.#account = this.file.name.match(/WK[A-Z0-9]+CAD/)?.[0];
    const owner = (this.#account && ownerForAccount(this.settings, this.#account)) ||
      ownerFromFilename(this.settings, this.file.name);

    if (!owner) {
      throw new ParseError(
        "could not determine chequing account owner from the file name " +
          "(expected an account ID or owner name from your settings)",
      );
    }

    this.#owner = owner.name;
    super.parse();
  }

  protected processRow(row: CsvRow): void {
    const transaction = strip(row.get("transaction")).toUpperCase();
    const description = strip(row.get("description"));
    const currency = strip(row.get("currency")).toUpperCase();
    const details = {
      vendor: description,
      amount: strip(row.get("amount")),
      date: strip(row.get("date")),
    };

    if (currency !== this.settings.base_currency) {
      return this.skip(row.number, `unsupported currency ${JSON.stringify(currency)}`, details);
    }

    const amount = this.amount(row.number, row.get("amount"), row.get("amount").replace(/[$,]/g, ""));
    const date = this.isoDate(row.number, row.get("date"));

    if (amount.isZero) return this.skip(row.number, "zero amount", details);

    if (isCreditCardPayment(transaction, description)) {
      return this.skip(row.number, "credit card payment", { ...details, date });
    }

    const vendor = extractVendor(transaction, description);
    if (!vendor) this.fail(row.number, "has no vendor or description");

    this.transactions.push({
      vendor,
      amount: amount.negate().toNumber(),
      date,
      owner: this.#owner,
      ...(this.#account ? { account: this.#account } : {}),
    });
  }
}

function extractVendor(transaction: string, description: string): string {
  const capture = (pattern: RegExp) => strip(description.match(pattern)?.[1] ?? description);

  switch (transaction) {
    case "AFT_OUT":
      return capture(/^Pre-authorized Debit to (.+)$/i);
    case "AFT_IN":
      return strip(capture(/^Direct deposit from (.+)$/i).replace(/\s+\d{4,}$/, ""));
    case "OBP_OUT":
      return capture(/^Online bill payment for (.+?)(?:,|$)/i);
    case "MONEY_MOVEMENT_IN":
      return /\bDeposit\b/i.test(description) ? "Deposit" : description;
    default:
      return description;
  }
}

function isCreditCardPayment(transaction: string, description: string): boolean {
  if (["TRFOUTTF", "TRANSFER"].includes(transaction) && /credit card/i.test(description)) return true;

  return ["AFT_OUT", "OBP_OUT"].includes(transaction) &&
    /AMEX|AMERICAN EXPRESS|VISA|MASTERCARD|CREDIT CARD/i.test(description);
}

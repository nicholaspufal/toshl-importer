import type { Settings, SourceFile } from "./models.ts";
import { AmexCardCsv } from "./sources/amex_card_csv.ts";
import type { Source } from "./sources/base.ts";
import { CanonicalJson } from "./sources/canonical_json.ts";
import { WealthsimpleChequingActivitiesCsv } from "./sources/wealthsimple_chequing_activities_csv.ts";
import { WealthsimpleChequingMonthlyCsv } from "./sources/wealthsimple_chequing_monthly_csv.ts";
import { WealthsimpleChequingPartialCsv } from "./sources/wealthsimple_chequing_partial_csv.ts";
import { WealthsimpleCreditCardCsv } from "./sources/wealthsimple_credit_card_csv.ts";
import { WiseTransactionsCsv } from "./sources/wise_transactions_csv.ts";

export interface SourceAdapter {
  readonly label: string;
  detect(file: SourceFile): boolean;
  new (file: SourceFile, settings: Settings): Source;
}

// To support a new statement format, add an adapter and register it here.
export const ADAPTERS: readonly SourceAdapter[] = [
  CanonicalJson,
  AmexCardCsv,
  WealthsimpleCreditCardCsv,
  WealthsimpleChequingMonthlyCsv,
  WealthsimpleChequingActivitiesCsv,
  WealthsimpleChequingPartialCsv,
  WiseTransactionsCsv,
];

export function detectSource(file: SourceFile): SourceAdapter | undefined {
  return ADAPTERS.find((adapter) => adapter.detect(file));
}

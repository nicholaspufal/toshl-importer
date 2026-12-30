export type EntryType = "expense" | "income";

// The shape every source adapter produces. Positive amounts are expenses,
// negative amounts are refunds or income.
export interface Transaction {
  vendor: string;
  amount: number;
  date: string;
  account?: string;
  owner?: string;
  currency?: string;
  source_id?: string;
}

export interface SkippedRow {
  row: number;
  reason: string;
  [key: string]: unknown;
}

export interface SourceFile {
  name: string;
  text: string;
}

export interface Owner {
  name: string;
  // Bank account identifiers as they appear in statements or file names.
  accounts: string[];
  // Tag added to this owner's income entries.
  income_tag: string;
}

// Everything that differs between two people using the importer.
export interface Settings {
  toshl_account_id: string;
  base_currency: string;
  refund_category: string;
  salary_minimum: number;
  owners: Owner[];
}

export interface VendorRule {
  id: string;
  match: string;
  vendor: string;
  category: string;
  income_category: string;
  tags: string[];
  ignore: boolean;
}

export interface VendorMapping {
  vendor: string;
  category: string;
  income_category: string;
  tags: string[];
  ignore: boolean;
  mapped: boolean;
  rule: VendorRule | null;
}

export interface ToshlCategory {
  id: string;
  name: string;
  type: EntryType;
}

export interface ToshlTag {
  id: string;
  name: string;
  type: EntryType;
  deleted?: boolean;
}

export interface ToshlEntry {
  id?: string;
  amount: number;
  date: string;
  desc?: string | null;
  description?: string | null;
  merchant?: { name?: string } | null;
  tags?: string[];
  account?: string;
  currency?: { code?: string } | null;
}

export interface EntryPayload {
  amount: number;
  date: string;
  category: string;
  tags: string[];
  currency: { code: string; rate?: number };
  account: string;
  desc?: string;
}

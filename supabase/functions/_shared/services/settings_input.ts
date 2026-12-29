import type { Settings } from "../toshl_importer/models.ts";
import { Decimal } from "../toshl_importer/support/decimal.ts";
import { strip } from "../toshl_importer/support/text.ts";
import { AppError } from "./errors.ts";

export const DEFAULT_SETTINGS: Settings = {
  toshl_account_id: "",
  base_currency: "",
  refund_category: "Refund",
  salary_minimum: 0,
  owners: [],
};

// Cleans and checks settings from the browser or a config file.
export function normalizeSettings(input: unknown): Settings {
  const value = isRecord(input) ? input : fail("Settings must be an object.");
  const currency = strip(value.base_currency).toUpperCase();
  const minimum = Decimal.parse(value.salary_minimum ?? 0);
  const owners = value.owners ?? [];

  if (currency && !/^[A-Z]{3}$/.test(currency)) {
    fail("Base currency must be a three-letter code, such as CAD.");
  }
  if (!minimum || minimum.isNegative) fail("Salary minimum must be zero or more.");
  if (!Array.isArray(owners)) fail("Owners must be a list.");

  const settings: Settings = {
    toshl_account_id: strip(value.toshl_account_id),
    base_currency: currency,
    refund_category: strip(value.refund_category) || DEFAULT_SETTINGS.refund_category,
    salary_minimum: minimum.toNumber(),
    owners: owners.map((owner) => {
      if (!isRecord(owner) || !strip(owner.name)) fail("Every owner needs a name.");
      const accounts = owner.accounts ?? [];
      if (!Array.isArray(accounts)) fail("Owner accounts must be a list.");

      return {
        name: strip(owner.name),
        accounts: [...new Set(accounts.map(strip).filter(Boolean))],
        income_tag: strip(owner.income_tag) || strip(owner.name).toLowerCase(),
      };
    }),
  };

  const names = settings.owners.map((owner) => owner.name.toLowerCase());
  if (new Set(names).size < names.length) fail("Owner names must be different.");

  const accounts = settings.owners.flatMap((owner) => owner.accounts);
  if (new Set(accounts).size < accounts.length) fail("A bank account can only belong to one owner.");

  return settings;
}

export function missingSettings(settings: Settings, tokenConfigured: boolean): string[] {
  return [
    ...(tokenConfigured ? [] : ["Toshl API token"]),
    ...(settings.toshl_account_id ? [] : ["Toshl account ID"]),
    ...(settings.base_currency ? [] : ["base currency"]),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new AppError("invalid_settings", message);
}

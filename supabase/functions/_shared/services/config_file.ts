import type { Settings } from "../toshl_importer/models.ts";
import { strip } from "../toshl_importer/support/text.ts";
import { AppError } from "./errors.ts";
import { type RuleInput, ruleProblem, toRuleInput } from "./rule_input.ts";
import { normalizeSettings } from "./settings_input.ts";

export interface ConfigFile {
  // Empty when the file does not carry a token.
  token: string;
  settings: Settings;
  vendor_rules: RuleInput[];
}

// The one format for moving settings and mappings in and out of the app.
export function parseConfig(text: string): ConfigFile {
  let data: Record<string, unknown>;

  try {
    data = JSON.parse(text);
  } catch {
    throw new AppError("invalid_config", "The config file is not valid JSON.");
  }

  if (data?.version !== 1) throw new AppError("invalid_config", 'The config file needs "version": 1.');
  if (!Array.isArray(data.vendor_rules)) {
    throw new AppError("invalid_config", "vendor_rules must be a list.");
  }

  const settings = normalizeSettings(data.settings);
  const token = strip((data.settings as Record<string, unknown>).toshl_api_token);
  const vendor_rules = data.vendor_rules.map(toRuleInput);
  const seen = new Set<string>();

  vendor_rules.forEach((rule, index) => {
    const problem = ruleProblem(rule) ??
      (seen.has(rule.match) ? "Match pattern is used by an earlier rule" : null);
    if (problem) throw new AppError("invalid_config", `Rule ${index + 1}: ${problem}.`);
    seen.add(rule.match);
  });

  return { token, settings, vendor_rules };
}

export function formatConfig({ token, settings, vendor_rules }: ConfigFile): string {
  const { toshl_account_id, base_currency, refund_category, salary_minimum, owners } = settings;

  return `${
    JSON.stringify(
      {
        version: 1,
        settings: {
          toshl_api_token: token,
          toshl_account_id,
          base_currency,
          refund_category,
          salary_minimum,
          owners,
        },
        vendor_rules: vendor_rules.map((rule) => ({
          match: rule.match,
          ...(rule.vendor ? { vendor: rule.vendor } : {}),
          ...(rule.category ? { category: rule.category } : {}),
          ...(rule.income_category ? { income_category: rule.income_category } : {}),
          ...(rule.tags.length ? { tags: rule.tags } : {}),
          ...(rule.ignore ? { ignore: true } : {}),
        })),
      },
      null,
      2,
    )
  }\n`;
}

import type { VendorRule } from "../toshl_importer/models.ts";
import { strip } from "../toshl_importer/support/text.ts";
import { AppError } from "./errors.ts";

export type RuleInput = Omit<VendorRule, "id">;

const MAX_MATCH_LENGTH = 200;

export function toRuleInput(value: unknown): RuleInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError("invalid_mapping", "Each mapping rule must be an object");
  }

  const rule = value as Record<string, unknown>;

  return {
    match: strip(rule.match),
    vendor: strip(rule.vendor),
    category: strip(rule.category),
    income_category: strip(rule.income_category),
    tags: Array.isArray(rule.tags) ? [...new Set(rule.tags.map(strip).filter(Boolean))] : [],
    ignore: rule.ignore === true,
  };
}

// Returns the problem to show next to the rule, or null when it is valid.
export function ruleProblem(rule: RuleInput): string | null {
  // An empty pattern matches every vendor, so it would become a catch-all.
  if (!rule.match) return "Match pattern is required";
  if (rule.match.length > MAX_MATCH_LENGTH) {
    return `Match pattern must be at most ${MAX_MATCH_LENGTH} characters`;
  }

  try {
    new RegExp(rule.match, "i");
  } catch {
    return "Match pattern is not a valid regular expression";
  }

  if (rule.ignore) return null;
  if (!rule.vendor) return "Canonical vendor is required";
  if (!rule.category && !rule.income_category) return "Expense or income category is required";
  if (rule.category && rule.income_category) {
    return "Use either an expense or an income category, not both";
  }
  if (rule.tags.length === 0) return "At least one tag is required";

  return null;
}

// New tags are lowercase, but a tag that already exists keeps its casing.
export class TagCasing {
  readonly #known = new Map<string, string>();

  constructor(tags: string[]) {
    this.#remember(tags);
  }

  apply(tags: string[]): string[] {
    const normalized = [
      ...new Set(tags.map((tag) => this.#known.get(tag.toLowerCase()) ?? tag.toLowerCase())),
    ];
    this.#remember(normalized);
    return normalized;
  }

  #remember(tags: string[]): void {
    for (const tag of tags) {
      if (!this.#known.has(tag.toLowerCase())) this.#known.set(tag.toLowerCase(), tag);
    }
  }
}

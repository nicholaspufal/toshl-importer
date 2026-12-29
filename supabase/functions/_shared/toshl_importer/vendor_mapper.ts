import type { VendorMapping, VendorRule } from "./models.ts";
import { normalizeVendor } from "./vendor_normalizer.ts";

export class VendorMapper {
  readonly #rules: { rule: VendorRule; pattern: RegExp }[];

  // Rules are evaluated in order. The first match wins.
  constructor(rules: VendorRule[]) {
    this.#rules = rules.map((rule) => ({ rule, pattern: new RegExp(rule.match, "i") }));
  }

  call(rawVendor: unknown): VendorMapping {
    const normalized = normalizeVendor(rawVendor);
    const rule = this.#rules.find(({ pattern }) => pattern.test(normalized))?.rule;

    if (!rule) {
      return {
        vendor: normalized,
        category: "",
        income_category: "",
        tags: [],
        ignore: false,
        mapped: false,
        rule: null,
      };
    }

    return {
      vendor: rule.vendor || normalized,
      category: rule.category,
      income_category: rule.income_category,
      tags: rule.tags,
      ignore: rule.ignore,
      mapped: true,
      rule,
    };
  }
}

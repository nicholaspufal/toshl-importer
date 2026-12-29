import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseConfig } from "../../supabase/functions/_shared/services/config_file.ts";
import type { SourceFile, ToshlCategory, VendorRule } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { Importer, type ImportOptions } from "../../supabase/functions/_shared/toshl_importer/importer.ts";
import { ToshlResolver } from "../../supabase/functions/_shared/toshl_importer/toshl_resolver.ts";
import { VendorMapper } from "../../supabase/functions/_shared/toshl_importer/vendor_mapper.ts";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";

export const ROOT = new URL("../../", import.meta.url);

export const fixtureUrl = (name: string) => new URL(`test/fixtures/${name}`, ROOT);
export const readFixture = (name: string) => readFileSync(fixtureUrl(name), "utf8");
export const readJson = (name: string) => JSON.parse(readFixture(name));

export function fixture(name: string): SourceFile {
  return { name: basename(name), text: readFixture(name) };
}

export const CONFIG = parseConfig(readFileSync(new URL("config/config.example.json", ROOT), "utf8"));
export const SETTINGS = CONFIG.settings;
export const RULES: VendorRule[] = CONFIG.vendor_rules.map((rule, index) => ({
  ...rule,
  id: `rule-${index}`,
}));

export function categories(rules: Pick<VendorRule, "category" | "income_category">[] = RULES): ToshlCategory[] {
  const names = (values: string[]) => [...new Set(values.filter(Boolean))];

  return [
    ...names(rules.map((rule) => rule.category))
      .map((name) => ({ id: name, name, type: "expense" as const })),
    ...names([...rules.map((rule) => rule.income_category), "Refund"])
      .map((name) => ({ id: name, name, type: "income" as const })),
  ];
}

export function buildImporter(client = new FakeToshlClient({ categories: categories() })) {
  const sleeps: number[] = [];
  const importer = new Importer({
    client,
    mapper: new VendorMapper(RULES),
    resolver: new ToshlResolver(client),
    settings: SETTINGS,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  return {
    client,
    sleeps,
    run: (options: ImportOptions) => importer.import(options),
  };
}

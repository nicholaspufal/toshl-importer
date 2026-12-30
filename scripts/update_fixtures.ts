// Rewrites the expected outputs in test/fixtures/ from the current code. Review
// the diff: it shows exactly how behaviour changed.
//
//   yarn fixtures:update
import { readdirSync, writeFileSync } from "node:fs";
import { detectSource } from "../supabase/functions/_shared/toshl_importer/sources.ts";
import { buildImporter, fixture, fixtureUrl, readJson, SETTINGS } from "../test/support/helpers.ts";

function save(name: string, value: unknown): void {
  writeFileSync(fixtureUrl(name), `${JSON.stringify(value, null, 2)}\n`);
  console.log(`Wrote test/fixtures/${name}`);
}

for (const name of readdirSync(fixtureUrl("")).filter((entry) => entry.endsWith(".csv"))) {
  const file = fixture(name);
  const adapter = detectSource(file);
  if (!adapter) throw new Error(`${name} is not recognised by any adapter`);

  const { constructor, transactions, skipped } = new adapter(file, SETTINGS).call();
  save(name.replace(/\.csv$/, ".expected.json"), { adapter: constructor.name, transactions, skipped });
}

const { created, skipped, ignored } = await buildImporter().run({ transactions: readJson("canonical.json") });
save("canonical.expected.json", { created, skipped, ignored });

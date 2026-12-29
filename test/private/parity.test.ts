// Compares this port with outputs recorded from the original implementation on
// real statements. The data is gitignored, so this is skipped elsewhere.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import { parseConfig } from "../../supabase/functions/_shared/services/config_file.ts";
import { Importer } from "../../supabase/functions/_shared/toshl_importer/importer.ts";
import { detectSource } from "../../supabase/functions/_shared/toshl_importer/sources.ts";
import { ToshlResolver } from "../../supabase/functions/_shared/toshl_importer/toshl_resolver.ts";
import { VendorMapper } from "../../supabase/functions/_shared/toshl_importer/vendor_mapper.ts";
import { categories, fixture, readJson, ROOT } from "../support/helpers.ts";

const configPath = new URL("config/config.private.json", ROOT);
const directory = new URL("test/fixtures/private/", ROOT);
const available = existsSync(configPath) && existsSync(new URL("canonical-input.json", directory));

test("matches the original implementation on private statements", { skip: !available }, async (t) => {
  const { settings, vendor_rules } = parseConfig(readFileSync(configPath, "utf8"));
  const rules = vendor_rules.map((rule, index) => ({ ...rule, id: String(index) }));

  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".csv"))) {
    await t.test(name, () => {
      const file = fixture(`private/${name}`);
      const adapter = detectSource(file)!;
      const { transactions, skipped } = new adapter(file, settings).call();
      const expected = readJson(`private/${name.replace(/\.csv$/, ".expected.json")}`);

      assert.equal((adapter as unknown as { name: string }).name, expected.adapter);
      assert.deepEqual(transactions, expected.transactions);
      // Reasons and rows must agree; amounts are shown as written in the file.
      assert.deepEqual(
        skipped.map(({ row, reason }) => ({ row, reason })),
        expected.skipped.map(({ row, reason }: { row: number; reason: string }) => ({ row, reason })),
      );
    });
  }

  await t.test("canonical import", async () => {
    const client = new FakeToshlClient({ categories: categories(rules) });
    const importer = new Importer({
      client,
      mapper: new VendorMapper(rules),
      resolver: new ToshlResolver(client),
      settings,
    });
    const { created, skipped, ignored } = await importer.import({
      transactions: readJson("private/canonical-input.json"),
    });

    assert.deepEqual({ created, skipped, ignored }, readJson("private/canonical-input.expected.json"));
  });
});

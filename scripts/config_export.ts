// Writes settings and mappings to a readable config file.
//
//   yarn config:export backups/config.json [--production] [--with-token]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { formatConfig } from "../supabase/functions/_shared/services/config_file.ts";
import { run, withTarget } from "./lib/target.ts";

await run(async () => {
  const { positionals: [path], values } = parseArgs({
    allowPositionals: true,
    options: { production: { type: "boolean", default: false }, "with-token": { type: "boolean", default: false } },
  });
  if (!path) throw new Error("Usage: yarn config:export <file> [--production] [--with-token]");

  await withTarget(values.production, async ({ name, settings, mappings }) => {
    const { settings: saved, token } = await settings.read();
    if (values["with-token"] && token === null) {
      throw new Error("There is no Toshl token to export, or SETTINGS_ENCRYPTION_KEY is not the one it was saved with.");
    }
    const vendor_rules = await mappings.rules();
    mkdirSync(dirname(path), { recursive: true });
    // "wx" refuses to overwrite an existing file.
    writeFileSync(
      path,
      formatConfig({ settings: saved, token: values["with-token"] ? token ?? "" : "", vendor_rules }),
      { flag: "wx", mode: 0o600 },
    );
    console.log(`Exported settings and ${vendor_rules.length} mappings from ${name} to ${path}.`);
  });
});

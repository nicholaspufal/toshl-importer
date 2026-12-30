// Replaces settings and mappings with the contents of a config file.
//
//   yarn config:import config/config.private.json                 local
//   yarn config:import config/config.private.json --production    hosted
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseConfig } from "../supabase/functions/_shared/services/config_file.ts";
import { run, withTarget } from "./lib/target.ts";

await run(async () => {
  const { positionals: [path], values } = parseArgs({
    allowPositionals: true,
    options: { production: { type: "boolean", default: false }, force: { type: "boolean", default: false } },
  });
  if (!path) throw new Error("Usage: yarn config:import <file> [--production] [--force]");

  const config = parseConfig(readFileSync(path, "utf8"));

  await withTarget(values.production, async ({ name, settings, mappings }) => {
    const existing = await mappings.rules();
    if (name === "production" && existing.length > 0 && !values.force) {
      throw new Error(
        `Production already has ${existing.length} mappings, and importing replaces them all. ` +
          "Back up with `yarn db:dump`, then add --force.",
      );
    }

    // Mappings first: this step refuses to run during an import, and then
    // nothing has changed yet.
    await mappings.replaceAll(config.vendor_rules);
    await settings.save(config.settings, config.token);
    console.log(
      `Imported settings and ${config.vendor_rules.length} mappings into ${name}` +
        `${config.token ? "" : " (the file has no Toshl token; any saved one was kept)"}.`,
    );
  });
});

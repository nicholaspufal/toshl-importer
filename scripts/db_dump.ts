// Saves the hosted settings and mappings to backups/.
//
//   yarn db:dump
import { mkdirSync, writeFileSync } from "node:fs";
import { dumpTables } from "./lib/dump.ts";
import { run, withTarget } from "./lib/target.ts";

await run(() =>
  withTarget(true, async ({ db, userId }) => {
    const dump = await dumpTables(db, userId);
    const path = `backups/production-${dump.created_at.replace(/[:.]/g, "-")}.json`;

    mkdirSync("backups", { recursive: true });
    writeFileSync(path, `${JSON.stringify(dump, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    console.log(`Saved ${dump.tables.vendor_rules.length} mappings and your settings to ${path}.`);
    console.log("The Toshl token in it is encrypted. Keep SETTINGS_ENCRYPTION_KEY somewhere safe too.");
  })
);

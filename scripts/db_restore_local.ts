// Loads a dump into the local database and attaches it to the local account.
//
//   yarn db:restore:local backups/production-....json
import { readFileSync } from "node:fs";
import { type Dump, restoreTables } from "./lib/dump.ts";
import { run, withTarget } from "./lib/target.ts";

await run(async () => {
  const path = process.argv[2];
  if (!path) throw new Error("Usage: yarn db:restore:local <file>");
  const dump: Dump = JSON.parse(readFileSync(path, "utf8"));

  await withTarget(false, async ({ db, userId, settings, mappings }) => {
    await restoreTables(db, userId, dump);
    console.log(`Restored ${(await mappings.rules()).length} mappings and your settings.`);

    if (dump.tables.settings[0]?.toshl_token_encrypted && (await settings.read()).token === null) {
      console.log(
        "The Toshl token could not be decrypted. Put production's SETTINGS_ENCRYPTION_KEY in .env.local, " +
          "or enter the token again in Settings.",
      );
    }
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Dump, dumpTables, restoreTables } from "../../scripts/lib/dump.ts";
import { LOCAL_USER } from "../../scripts/lib/local_database.ts";
import { startApp } from "../support/app_harness.ts";
import { CONFIG, SETTINGS } from "../support/helpers.ts";

test("a dump restores settings, mappings and the token for another account", async () => {
  const { db, settings, mappings, preview } = await startApp();
  await preview("mapped-only.json");
  const before = await mappings.rules();
  const dump: Dump = JSON.parse(JSON.stringify(await dumpTables(db, LOCAL_USER.id)));

  assert.doesNotMatch(JSON.stringify(dump), /test-token|PET SHOP 001/);

  // As if it came from production, where the account has another ID.
  dump.tables.vendor_rules.forEach((row) => (row.user_id = "00000000-0000-4000-8000-000000000009"));
  await settings.save({ ...SETTINGS, owners: [] }, "other-token");
  await mappings.replaceAll(CONFIG.vendor_rules.slice(0, 2));
  await restoreTables(db, LOCAL_USER.id, dump);

  assert.deepEqual(await settings.read(), { settings: SETTINGS, token: "test-token" });
  assert.deepEqual(await mappings.rules(), before);
});

test("a dump made before a column was added still restores", async () => {
  const { db, mappings } = await startApp();
  const dump: Dump = JSON.parse(JSON.stringify(await dumpTables(db, LOCAL_USER.id)));
  dump.tables.vendor_rules.forEach((row) => delete row.ignore);

  await restoreTables(db, LOCAL_USER.id, { ...dump, tables: { ...dump.tables, vendor_rules: dump.tables.vendor_rules.slice(1) } });
  assert.equal((await mappings.rules()).length, CONFIG.vendor_rules.length - 1);
});

test("a file that is not a dump changes nothing", async () => {
  const { db, mappings } = await startApp();
  await assert.rejects(restoreTables(db, LOCAL_USER.id, {} as Dump), /not a dump/);
  assert.equal((await mappings.rules()).length, CONFIG.vendor_rules.length);
});

// The other tests reach Postgres inside this process. The hosted app uses a
// network driver that encodes values differently, so the same SQL is checked
// through it here.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { checkDatabase, describeDatabase } from "../../scripts/lib/check_database.ts";
import { type Dump, dumpTables, restoreTables } from "../../scripts/lib/dump.ts";
import { LOCAL_USER, startPostgres } from "../../scripts/lib/local_database.ts";
import { isUniqueViolation } from "../../supabase/functions/_shared/db/database.ts";
import { connectPostgres } from "../../supabase/functions/_shared/db/postgres.ts";
import { MappingStore } from "../../supabase/functions/_shared/services/mapping_store.ts";
import { SessionStore } from "../../supabase/functions/_shared/services/session_store.ts";
import { SettingsStore } from "../../supabase/functions/_shared/services/settings_store.ts";
import { cipher } from "../support/app_harness.ts";
import { CONFIG, readJson } from "../support/helpers.ts";

const pg = await startPostgres();
const server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0, maxConnections: 5 });
const listening = new Promise<number>((resolve) => {
  server.addEventListener("listening", (event) => resolve((event as CustomEvent<{ port: number }>).detail.port));
});
await server.start();
const db = connectPostgres(`postgres://postgres:postgres@127.0.0.1:${await listening}/postgres`, { ssl: false });

after(async () => {
  await db.close();
  await server.stop();
  await pg.close();
});

test("settings, mappings and dumps", async () => {
  const settings = new SettingsStore(db, LOCAL_USER.id, cipher);
  const mappings = new MappingStore(db, LOCAL_USER.id);

  await settings.save(CONFIG.settings, "test-token");
  assert.deepEqual(await settings.read(), { settings: CONFIG.settings, token: "test-token" });

  await mappings.replaceAll(CONFIG.vendor_rules);
  const [ignored, rule] = await mappings.rules();
  assert.deepEqual({ ...rule, id: "" }, { ...CONFIG.vendor_rules[1], id: "" });
  assert.equal(ignored.ignore, true);
  await mappings.update(rule.id, { ...rule, tags: ["one", "it's, \"two\""] });
  assert.deepEqual((await mappings.rules())[1].tags, ["one", "it's, \"two\""]);

  const before = await mappings.rules();
  const dump: Dump = JSON.parse(JSON.stringify(await dumpTables(db, LOCAL_USER.id)));
  await restoreTables(db, LOCAL_USER.id, dump);
  assert.deepEqual(await mappings.rules(), before);
});

test("sessions", async () => {
  const sessions = new SessionStore(db, LOCAL_USER.id);
  const canonical = readJson("canonical.json");
  const id = await sessions.create(canonical, []);

  await sessions.setCutDate(id, "2026-10-15");
  const claimed = await sessions.claim(id, [2, 0]);
  assert.deepEqual([claimed.canonical, claimed.cut_date, claimed.excluded_rows], [canonical, "2026-10-15", [2, 0]]);

  await sessions.beginWrites(id, claimed.lease_id, [1, 3, 4, 5].map((row) => ({ row, tag: `tag ${row}` })));
  await sessions.beginWrites(id, claimed.lease_id, [{ row: 6, tag: "it's" }, { row: 9 }, { row: 10 }]);
  await sessions.recordCheck(id, claimed.lease_id, { matched: [{ row: 7, tag: "first" }], confirmed: [9], missing: [10] });
  await sessions.recordCheck(id, claimed.lease_id, {
    matched: [{ row: 7, tag: "later" }, { row: 8 }],
    confirmed: [],
    missing: [],
  });
  await sessions.recordAnswers(id, { created: [1, 3], refused: [5] });
  await sessions.recordAnswers(id, { created: [4], refused: [] });
  await assert.rejects(sessions.claim(id, []), /already running/);
  await assert.rejects(sessions.claim(await sessions.create(canonical, []), []), /already running/);
  await sessions.release(id, claimed.lease_id);
  const { created_rows, matched_rows, unconfirmed_rows, entry_tags } = await sessions.read(id);
  assert.deepEqual([created_rows, matched_rows, unconfirmed_rows], [[1, 3, 4, 9], [7, 8], [6]]);
  assert.deepEqual([entry_tags[1], entry_tags[6], entry_tags[7]], ["tag 1", "it's", "first"]);
  assert.deepEqual(await sessions.interrupted(), { session_id: id, created: 4 });

  // An older pass can neither act for the current one nor end it.
  const current = await sessions.claim(id, []);
  await assert.rejects(sessions.beginWrites(id, claimed.lease_id, []), /already running/);
  await sessions.release(id, claimed.lease_id);
  await sessions.beginWrites(id, current.lease_id, []);

  const summary = { done: true, created: 3, skipped: 1, ignored: 0, excluded: 2 };
  await sessions.finish(id, current.lease_id, summary);
  assert.deepEqual(await sessions.summary(id), summary);
  await assert.rejects(sessions.read(id), /already finished/);
});

test("row-level security and error codes", async () => {
  const other = "00000000-0000-4000-8000-000000000002";
  assert.deepEqual(await db.asUser(other, (query) => query("select 1 from public.vendor_rules")), []);

  await assert.rejects(
    db.asUser(LOCAL_USER.id, (query) =>
      query("insert into public.settings (user_id) values ($1), ($1)", [LOCAL_USER.id])),
    isUniqueViolation,
  );
});

test("the hosted database check passes here and changes nothing", async () => {
  const count = () => db.asAdmin((query) => query("select 1 from public.import_sessions"));
  const before = (await count()).length;

  assert.equal((await describeDatabase(db)).migrated, true);
  const checks = await checkDatabase(db, LOCAL_USER.id);
  assert.deepEqual(checks.filter(({ passed }) => !passed), []);
  assert.equal(checks.length, 5);
  assert.equal((await count()).length, before);
});

test("the hosted database check notices missing protection", async () => {
  await pg.exec("alter table public.vendor_rules disable row level security; drop index public.one_import_at_a_time;");
  const failed = (await checkDatabase(db, LOCAL_USER.id)).filter(({ passed }) => !passed);

  assert.deepEqual(failed.map(({ name }) => name), [
    "every table has row-level security",
    "another account sees none of your rows",
    "two imports cannot run at once",
  ]);
});

// Runs the commands as a user would, against a local database in a temporary
// folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOCAL_USER, openLocalDatabase } from "../../scripts/lib/local_database.ts";
import { parseConfig } from "../../supabase/functions/_shared/services/config_file.ts";
import { ROOT } from "../support/helpers.ts";

const directory = mkdtempSync(join(tmpdir(), "toshl-config-"));
after(() => rmSync(directory, { recursive: true, force: true }));

const example = JSON.parse(readFileSync(new URL("config/config.example.json", ROOT), "utf8"));
example.settings.toshl_api_token = "test-token";
const inFolder = (name: string) => join(directory, name);
const read = (name: string) => parseConfig(readFileSync(inFolder(name), "utf8"));
writeFileSync(inFolder("config.json"), JSON.stringify(example));

function run(script: string, ...args: string[]) {
  const { SETTINGS_ENCRYPTION_KEY: _, ...env } = process.env;
  const path = fileURLToPath(new URL(`scripts/${script}.ts`, ROOT));
  const { status, stdout, stderr } = spawnSync(process.execPath, [path, ...args], { cwd: directory, env, encoding: "utf8" });
  return { ok: status === 0, output: `${stdout}${stderr}` };
}

test("config files move settings and mappings in and out", async (t) => {
  await t.test("an import can be exported again, with the token only on request", () => {
    assert.ok(run("config_import", "config.json").ok);
    assert.ok(run("config_export", "plain.json").ok);
    assert.ok(run("config_export", "full.json", "--with-token").ok);

    assert.deepEqual(read("full.json"), read("config.json"));
    assert.deepEqual(read("plain.json"), { ...read("config.json"), token: "" });
  });

  await t.test("an export never overwrites a file", () => {
    const { ok, output } = run("config_export", "plain.json");
    assert.equal(ok, false);
    assert.match(output, /already exists/);
  });

  await t.test("nothing changes while an import is running", async () => {
    const db = await openLocalDatabase(inFolder("tmp/database"));
    await db.asAdmin((query) =>
      query(
        `insert into import_sessions (user_id, canonical, files, status, lease_until)
         values ($1, '[]', '[]', 'importing', now() + interval '1 minute')`,
        [LOCAL_USER.id],
      ));
    await db.close();

    const changed = { ...example, settings: { ...example.settings, toshl_account_id: "42" }, vendor_rules: [] };
    writeFileSync(inFolder("changed.json"), JSON.stringify(changed));
    const { ok, output } = run("config_import", "changed.json");
    assert.equal(ok, false);
    assert.match(output, /import is running/);

    assert.ok(run("config_export", "after.json", "--with-token").ok);
    assert.deepEqual(read("after.json"), read("config.json"));
  });

  await t.test("a token that cannot be read is an error, not an empty value", () => {
    writeFileSync(inFolder(".env.local"), `SETTINGS_ENCRYPTION_KEY=${Buffer.alloc(32, 9).toString("base64")}\n`);
    const { ok, output } = run("config_export", "lost.json", "--with-token");
    assert.equal(ok, false);
    assert.match(output, /no Toshl token to export/);
  });
});

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { LOCAL_USER } from "../../scripts/lib/local_database.ts";
import { supabaseAuth } from "../../supabase/functions/_shared/auth.ts";
import { formatConfig, parseConfig } from "../../supabase/functions/_shared/services/config_file.ts";
import { AppError } from "../../supabase/functions/_shared/services/errors.ts";
import { TokenCipher } from "../../supabase/functions/_shared/services/token_cipher.ts";
import { cipher, startApp } from "../support/app_harness.ts";
import { CONFIG } from "../support/helpers.ts";

const rule = (match: string, overrides = {}) => ({ match, vendor: match, category: "Purchases", tags: [match], ...overrides });
const failsWith = (code: string, message: RegExp) => (error: unknown) =>
  error instanceof AppError && error.code === code && message.test(`${error.message} ${JSON.stringify(error.details)}`);

let app: Awaited<ReturnType<typeof startApp>>;
beforeEach(async () => {
  app = await startApp();
});

describe("mapping store", () => {
  test("rules keep their order and new ones go last", async () => {
    await app.mappings.createMany([rule("zz first"), rule("aa second")]);
    const matches = (await app.mappings.rules()).map(({ match }) => match);

    assert.deepEqual(matches, [...CONFIG.vendor_rules.map(({ match }) => match), "zz first", "aa second"]);
  });

  test("new tags are lowercase and known tags keep their casing", async () => {
    await app.mappings.createMany([
      rule("one", { tags: ["NewTag", "phone CO", " "] }),
      rule("two", { tags: ["NEWTAG", "newtag"] }),
    ]);
    const tags = (await app.mappings.rules()).slice(-2).map((entry) => entry.tags);

    assert.deepEqual(tags, [["newtag", "Phone Co"], ["newtag"]]);
  });

  test("one bad rule saves nothing", async () => {
    const cases: [object, RegExp][] = [
      [rule("bad", { vendor: "" }), /Canonical vendor is required/],
      [rule(" "), /Match pattern is required/],
      [rule("("), /not a valid regular expression/],
      [rule("x".repeat(201)), /at most 200/],
      [rule("bad", { category: "" }), /category is required/],
      [rule("bad", { tags: [] }), /At least one tag/],
      [rule("PHONE CO"), /A different rule \(Phone Co\)/],
    ];

    for (const [bad, message] of cases) {
      await assert.rejects(app.mappings.createMany([rule("good"), bad]), failsWith("invalid_mapping", message));
    }
    await assert.rejects(app.mappings.createMany([rule("same"), rule("same")]), failsWith("duplicate_match", /same/));
    assert.equal((await app.mappings.rules()).length, CONFIG.vendor_rules.length);
  });

  test("saving the same rule again changes nothing", async () => {
    assert.deepEqual(await app.mappings.createMany([rule("one")]), { applied: 1, skipped: 0 });
    assert.deepEqual(await app.mappings.createMany([rule("one")]), { applied: 0, skipped: 1 });
  });

  test("concurrent batches both land", async () => {
    await Promise.all([app.mappings.createMany([rule("one")]), app.mappings.createMany([rule("two")])]);
    assert.equal((await app.mappings.rules()).length, CONFIG.vendor_rules.length + 2);
  });

  test("an update can switch direction but cannot touch ignore rules", async () => {
    const [ignored, salary] = await app.mappings.rules();
    const updated = await app.mappings.update(salary.id, { vendor: "Alex", category: "Purchases", tags: ["alex"] });

    assert.deepEqual([updated.category, updated.income_category, updated.tags], ["Purchases", "", ["Alex"]]);
    await assert.rejects(app.mappings.update(ignored.id, rule("x")), failsWith("invalid_mapping", /Ignore rules/));
  });

  test("an update can change the pattern, but not to one that is taken", async () => {
    const [, salary, other] = await app.mappings.rules();

    assert.equal((await app.mappings.update(salary.id, { ...salary, match: "^NEW$" })).match, "^NEW$");
    assert.equal((await app.mappings.rules())[1].match, "^NEW$");
    await assert.rejects(
      app.mappings.update(salary.id, { ...salary, match: other.match }),
      failsWith("invalid_mapping", /already uses/),
    );
  });
});

describe("database", () => {
  test("a user cannot see or change another user's rows", async () => {
    await app.preview("mapped-only.json");
    const other = "00000000-0000-4000-8000-000000000002";
    await app.db.asAdmin((query) => query("insert into auth.users values ($1, 'other@example.com')", [other]));

    for (const table of ["settings", "vendor_rules", "import_sessions"]) {
      const count = (userId: string) => app.db.asUser(userId, (query) => query(`select 1 from public.${table}`));
      assert.ok((await count(LOCAL_USER.id)).length > 0, table);
      assert.equal((await count(other)).length, 0, table);
      await app.db.asUser(other, (query) => query(`delete from public.${table}`));
      assert.ok((await count(LOCAL_USER.id)).length > 0, table);
    }

    await assert.rejects(app.db.asUser(other, (query) =>
      query("insert into public.vendor_rules (user_id, position, match, ignore) values ($1, 99, 'x', true)", [LOCAL_USER.id])),
      /row-level security/);
  });

  test("visitors who are not signed in have no access at all", async () => {
    for (const table of ["settings", "vendor_rules", "import_sessions"]) {
      await assert.rejects(app.db.asAdmin(async (query) => {
        await query("select set_config('role', 'anon', true)");
        await query(`select 1 from public.${table}`);
      }), /permission denied/);
    }
  });

  test("the token is stored encrypted", async () => {
    const [row] = await app.db.asAdmin((query) => query<{ value: string }>("select toshl_token_encrypted as value from settings"));

    assert.doesNotMatch(row.value, /test-token/);
    assert.equal(await cipher.decrypt(row.value), "test-token");
    assert.equal(await new TokenCipher(Buffer.alloc(32, 8).toString("base64")).decrypt(row.value), null);
    assert.throws(() => new TokenCipher("c2hvcnQ="), /32 bytes/);
  });
});

describe("config files", () => {
  test("survive a round trip", () => {
    assert.deepEqual(parseConfig(formatConfig({ ...CONFIG, token: "abc" })), { ...CONFIG, token: "abc" });
  });

  test("are rejected with the number of the bad rule", () => {
    const file = (changes: object) => JSON.stringify({ version: 1, settings: {}, vendor_rules: [], ...changes });

    assert.throws(() => parseConfig("nope"), /not valid JSON/);
    assert.throws(() => parseConfig(file({ version: 2 })), /"version": 1/);
    assert.throws(() => parseConfig(file({ vendor_rules: [rule("a"), rule("b", { tags: [] })] })), /Rule 2: At least one tag/);
    assert.throws(() => parseConfig(file({ vendor_rules: [rule("a"), rule("a")] })), /Rule 2: Match pattern is used/);
  });
});

describe("sign-in check", () => {
  const user = { id: "user-1", email: "Owner@Example.com", email_confirmed_at: "2026-01-01" };
  const check = (response: () => Response, headers: HeadersInit = { authorization: "Bearer abc" }) => {
    const calls: string[] = [];
    const authenticate = supabaseAuth({
      url: "https://project.example",
      publishableKey: "key",
      ownerEmail: "owner@example.com",
      fetchImpl: (input) => {
        calls.push(String(input));
        return Promise.resolve(response());
      },
    });
    return { calls, run: () => authenticate(new Request("https://api.example", { headers })) };
  };

  test("lets the owner in and remembers it briefly", async () => {
    const { calls, run } = check(() => Response.json(user));

    assert.deepEqual([await run(), await run()], ["user-1", "user-1"]);
    assert.deepEqual(calls, ["https://project.example/auth/v1/user"]);
  });

  test("keeps everyone else out", async () => {
    const cases: [ReturnType<typeof check>, number][] = [
      [check(() => Response.json(user), {}), 401],
      [check(() => new Response("", { status: 403 })), 401],
      [check(() => new Response("", { status: 500 })), 503],
      [check(() => new Response("", { status: 429 })), 503],
      [check(() => Response.json({ ...user, email: "other@example.com" })), 403],
      [check(() => Response.json({ ...user, email_confirmed_at: null })), 403],
    ];

    for (const [{ run }, status] of cases) {
      await assert.rejects(run(), (error) => error instanceof AppError && error.status === status);
    }
  });
});

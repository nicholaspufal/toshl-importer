import assert from "node:assert/strict";
import { beforeEach, describe, test, type TestContext } from "node:test";
import { AppError } from "../../supabase/functions/_shared/services/errors.ts";
import type { Preview } from "../../supabase/functions/_shared/services/import_workflow.ts";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import type { EntryPayload } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlApiError } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { categories, readFixture, SETTINGS } from "../support/helpers.ts";
import { startApp } from "../support/app_harness.ts";

const CHEQUING = "wealthsimple-chequing-alex-WKTEST0001CAD.csv";
const BULK_RULES = [
  { match: "SAMPLE MYSTERY DINER", vendor: "Sample Mystery Diner", category: "Purchases", tags: ["Sample Mystery Diner", "Shopping"] },
  { match: "SAMPLE MYSTERY GARAGE", vendor: "Sample Mystery Garage", category: "Transport", tags: ["Sample Mystery Garage", "taxi"] },
  { match: "SAMPLE MYSTERY REFUND", vendor: "Sample Mystery Refund", income_category: "Other", tags: ["Sample Mystery Refund", "refund"] },
];

let app: Awaited<ReturnType<typeof startApp>>;
const withCategories = (...names: string[]) => {
  app.state.toshl = new FakeToshlClient({
    categories: [...categories(), ...names.map((name) => ({ id: name, name, type: "expense" as const }))],
  });
};
const refresh = (preview: Preview, body = {}) => app.post(`/api/sessions/${preview.session_id}/refresh`, body);
const approve = (preview: Preview, excluded_rows?: unknown) =>
  app.post("/api/import", { session_id: preview.session_id, fingerprint: preview.fingerprint, excluded_rows });
const find = (preview: Preview, vendor: string) => preview.transactions.find((row) => row.vendor === vendor)!;

beforeEach(async () => {
  app = await startApp();
});

describe("access", () => {
  test("health is public and clears expired uploads", async () => {
    const closed = await startApp({ authenticate: () => Promise.reject(new Error("must not run")) });
    await closed.db.asAdmin((query) =>
      query(`insert into import_sessions (user_id, canonical, files, created_at)
        select id, '[]', '[]', now() - age from auth.users, (values (interval '25 hours'), (interval '1 hour')) as ages (age)`));

    assert.deepEqual(await closed.json("GET", "/api/health"), { status: 200, body: { ok: true } });
    assert.equal((await closed.db.asAdmin((query) => query("select 1 from import_sessions"))).length, 1);
  });

  test("every other route needs a signed-in owner", async () => {
    const closed = await startApp({
      authenticate: () => Promise.reject(new AppError("unauthorized", "Sign in to continue.", 401)),
    });
    const routes = [
      ["GET", "/api/config"], ["GET", "/api/settings"], ["PUT", "/api/settings"], ["POST", "/api/preview"],
      ["POST", "/api/sessions/x/refresh"], ["POST", "/api/mappings"], ["POST", "/api/mappings/bulk"],
      ["POST", "/api/import"], ["GET", "/api/unknown"],
    ];

    for (const [method, path] of routes) {
      assert.equal((await closed.json(method, path)).status, 401, `${method} ${path}`);
    }
  });

  test("browsers may only call from the web app", async () => {
    const response = await app.send("OPTIONS", "/api/import");
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://app.example");
  });

  test("unexpected errors reveal nothing", async (t) => {
    t.mock.method(console, "error", () => {});
    const broken = await startApp({ authenticate: () => Promise.reject(new Error("secret detail")) });
    const { status, body } = await broken.json("GET", "/api/config");

    assert.equal(status, 500);
    assert.doesNotMatch(JSON.stringify(body), /secret detail/);
  });
});

describe("settings", () => {
  test("the token can be replaced but never read", async () => {
    const { body } = await app.json("PUT", "/api/settings", { ...SETTINGS, toshl_api_token: "new-token" });

    assert.equal(body.token_configured, true);
    assert.doesNotMatch(JSON.stringify(body), /new-token/);
    assert.equal((await app.settings.read()).token, "new-token");

    await app.json("PUT", "/api/settings", { ...SETTINGS, salary_minimum: 100 });
    const saved = await app.settings.read();
    assert.deepEqual([saved.token, saved.settings.salary_minimum], ["new-token", 100]);
  });

  test("invalid settings are rejected", async () => {
    const owner = { name: "Alex", accounts: ["1"], income_tag: "alex" };
    const changes = [
      { base_currency: "DOLLARS" }, { salary_minimum: -1 }, { owners: "Alex" }, { owners: [{ name: "" }] },
      { owners: [owner, { ...owner, accounts: [] }] }, { owners: [owner, { ...owner, name: "Sam" }] },
    ];

    for (const change of changes) {
      const { status, body } = await app.json("PUT", "/api/settings", { ...SETTINGS, ...change });
      assert.deepEqual([status, body.error], [422, "invalid_settings"], JSON.stringify(change));
    }
  });

  test("a new user is told what is missing", async () => {
    await app.db.asAdmin((query) => query("delete from public.settings"));
    const missing = ["Toshl API token", "Toshl account ID", "base currency"];

    assert.deepEqual((await app.json("GET", "/api/config")).body.missing_settings, missing);
    const { status, body } = await app.upload({ name: "a.json", text: readFixture("mapped-only.json") });
    assert.deepEqual([status, body.error, body.details], [422, "missing_settings", missing]);
  });
});

describe("preview", () => {
  test("combines files and writes nothing", async () => {
    const preview = await app.preview("amex.csv", "wealthsimple-credit-card.csv");

    assert.equal(preview.status, "ready");
    assert.deepEqual(preview.files.map((file) => file.source), ["Amex", "Wealthsimple"]);
    assert.deepEqual(preview.stats, {
      statements: 2, transactions: 11, expenses: 1422.95, refunds: 22.25, to_create: 11, skipped: 0, ignored: 0,
    });
    assert.deepEqual(app.state.toshl.created, []);
  });

  test("amounts without a currency stay in the base currency", async () => {
    const { transactions } = await app.preview("amex.csv");
    assert.ok(transactions.every((row) => row.currency === "CAD" && row.account_amount === row.amount));
  });

  test("foreign amounts are shown natively and totalled in the base currency", async () => {
    const preview = await app.preview("wise.csv");
    const grocery = find(preview, "Mercado Exemplo");

    assert.deepEqual([grocery.currency, grocery.amount, grocery.account_amount], ["BRL", 28.85, 7.21]);
    assert.equal(preview.stats.expenses, 11.54);
    assert.equal(preview.files[0].skipped[0].reason, "balance conversion");
  });

  test("a missing exchange rate is an error, not a guess", async (t) => {
    t.mock.method(app.state.toshl, "rates", () => Promise.resolve({}));
    const { status, body } = await app.upload({ name: "wise.csv", text: readFixture("wise.csv") });

    assert.deepEqual([status, body.error], [502, "toshl_error"]);
    assert.match(body.message, /no BRL rate/);
  });

  test("chequing income gets the owner tag and expenses do not", async () => {
    const preview = await app.preview(CHEQUING);

    assert.deepEqual([preview.files[0].owners, preview.files[0].accounts], [["Alex"], ["WKTEST0001CAD"]]);
    assert.deepEqual(find(preview, "Example Employer").tags, ["example employer", "Alex"]);
    assert.deepEqual(find(preview, "Sample Landlord").tags, ["sample landlord", "rent"]);
    const refund = find(preview, "Insurance Co");
    assert.deepEqual([refund.category, refund.tags], ["Refund", ["insurance co", "Alex"]]);
  });

  test("a partial chequing statement only offers salaries", async () => {
    const preview = await app.preview("wealthsimple-chequing-partial.csv");

    assert.equal(preview.files[0].partial, true);
    assert.deepEqual(preview.transactions.map((row) => [row.vendor, row.category, row.tags]), [
      ["Alex", "Salary", ["Alex"]],
      ["Sam", "Salary", ["sam"]],
    ]);
  });

  test("unknown vendors are grouped and block the import", async () => {
    const preview = await app.preview("unmapped-multiple.json");

    assert.equal(preview.status, "needs_mapping");
    assert.deepEqual(preview.unmapped.map((group) => [group.normalized, group.kind, group.rows.length]), [
      ["SAMPLE MYSTERY DINER", "expense", 2],
      ["SAMPLE MYSTERY GARAGE", "expense", 1],
      ["SAMPLE MYSTERY REFUND", "income", 1],
    ]);
  });

  test("a missing category blocks the import until Toshl has it", async () => {
    app.state.toshl = new FakeToshlClient({ categories: categories().filter(({ name }) => name !== "Pet") });
    const preview = await app.preview("mapped-only.json");

    assert.equal(preview.status, "missing_categories");
    assert.deepEqual(preview.missing_categories, [{ name: "Pet", type: "expense" }]);

    await app.state.toshl.createCategory("Pet", "expense");
    assert.equal((await refresh(preview, { reload: true })).body.status, "ready");
  });

  test("unreadable uploads are rejected with a reason per file", async () => {
    const cases: [string, string | Uint8Array<ArrayBuffer>, RegExp][] = [
      ["notes.txt", "hello", /not a CSV or JSON/],
      ["other.csv", "date,amount\n2026-10-01,10\n", /unsupported source/],
      ["statement.csv", readFixture(CHEQUING), /could not determine chequing account owner/],
      ["latin1.csv", new Uint8Array([0x63, 0xe9]), /not saved as UTF-8/],
    ];

    for (const [name, text, message] of cases) {
      const { status, body } = await app.upload({ name, text });
      assert.deepEqual([status, body.error, body.details[0].name], [422, "invalid_upload", name]);
      assert.match(body.details[0].message, message);
    }

    assert.equal((await app.post("/api/preview")).body.error, "invalid_upload");
  });
});

describe("mappings", () => {
  test("a batch is saved without calling Toshl, and one refresh applies it", async () => {
    withCategories("Purchases");
    const preview = await app.preview("unmapped-multiple.json");
    app.state.clientsBuilt = 0;

    const saved = await app.post("/api/mappings/bulk", { session_id: preview.session_id, rules: BULK_RULES });
    assert.deepEqual(saved, { status: 200, body: { applied: 3, skipped: 0 } });
    assert.equal(app.state.clientsBuilt, 0);

    app.state.toshl.calls.length = 0;
    const { body } = await refresh(preview);
    assert.deepEqual([body.status, body.stats.to_create], ["ready", 4]);
    assert.deepEqual(app.state.toshl.calls, [], "the refresh should use what the session remembers");
  });

  test("a batch needs a session and at least one rule", async () => {
    const preview = await app.preview("unmapped-multiple.json");
    const unknown = "00000000-0000-4000-8000-000000000000";

    assert.equal((await app.post("/api/mappings/bulk", { session_id: preview.session_id, rules: [] })).status, 422);
    assert.equal((await app.post("/api/mappings/bulk", { session_id: unknown, rules: BULK_RULES })).status, 404);
    assert.equal((await app.mappings.rules()).length, 18);
  });

  test("editing a mapping updates the preview", async () => {
    const preview = await app.preview("mapped-only.json");
    const mapping = preview.transactions[0].mapping!;
    const edit = { session_id: preview.session_id, rule_id: mapping.rule_id, vendor: "Pet Shop", category: "Pet", tags: ["Pet Shop", "Updated"] };

    const { body } = await app.post("/api/mappings", { ...edit, expected_match: mapping.match });
    assert.deepEqual(body.transactions[0].tags, ["Pet Shop", "updated"]);

    const conflict = await app.post("/api/mappings", { ...edit, expected_match: "stale" });
    assert.deepEqual([conflict.status, conflict.body.error], [409, "mapping_conflict"]);
    assert.equal((await app.post("/api/mappings", { ...edit, vendor: "" })).body.error, "invalid_mapping");
  });
});

describe("vendors without Latin letters", () => {
  test("are kept apart, and can be mapped and imported", async () => {
    withCategories("Purchases");
    const vendors = ["山田太郎", "鈴木花子", "山田 A", "鈴木 A", "12345678"];
    const { body: preview } = await app.upload({
      name: "names.json",
      text: JSON.stringify(vendors.map((vendor) => ({ vendor, amount: 10, date: "2026-10-01" }))),
    });
    assert.deepEqual(preview.unmapped.map((group: { normalized: string }) => group.normalized).sort(), [...vendors].sort());

    const rules = vendors.map((vendor) => ({ match: `^${vendor}$`, vendor, category: "Purchases", tags: [vendor] }));
    await app.post("/api/mappings/bulk", { session_id: preview.session_id, rules });
    const ready = (await refresh(preview)).body;
    assert.deepEqual(ready.transactions.map((row: { vendor: string }) => row.vendor).sort(), [...vendors].sort());
    assert.equal((await approve(ready)).body.created, vendors.length);
  });
});

describe("cut date", () => {
  test("filters the preview and the import, and can be cleared", async () => {
    const preview = await app.preview("two-dates.json");
    const filtered = (await refresh(preview, { cut_date: "2026-10-15" })).body;
    assert.deepEqual([filtered.cut_date, filtered.filtered_out, filtered.stats.transactions], ["2026-10-15", 1, 1]);

    const cleared = (await refresh(preview, { cut_date: null })).body;
    assert.deepEqual([cleared.cut_date, cleared.filtered_out], [null, 0]);

    const again = (await refresh(preview, { cut_date: "2026-10-15" })).body;
    assert.equal((await approve(again)).body.created, 1);
    assert.deepEqual(app.state.toshl.created.map(({ date }) => date), ["2026-10-15"]);
  });

  test("can exclude everything, and rejects nonsense", async () => {
    const preview = await app.preview("two-dates.json");
    assert.equal((await refresh(preview, { cut_date: "2027-01-01" })).body.status, "empty");
    assert.equal((await refresh(preview, { cut_date: "not-a-date" })).body.error, "invalid_cut_date");
  });

  test("excluded rows keep their position in the upload", async () => {
    const preview = await app.preview("two-dates.json");
    const filtered = (await refresh(preview, { cut_date: "2026-10-15" })).body;
    assert.deepEqual(filtered.transactions.map((row: { row_index: number }) => row.row_index), [0]);

    assert.equal((await approve(filtered, [0])).body.error, "no_transactions");
    const cleared = (await refresh(preview, { cut_date: null })).body;
    assert.deepEqual((await approve(cleared, [0])).body, { done: true, created: 1, skipped: 0, ignored: 0, excluded: 1 });
    assert.deepEqual(app.state.toshl.created.map(({ tags }) => tags[0]), ["Mock Games"]);
  });
});

describe("import", () => {
  test("creates entries once", async () => {
    const summary = await approve(await app.preview(CHEQUING));
    assert.deepEqual(summary.body, { done: true, created: 6, skipped: 0, ignored: 0, excluded: 0 });

    const again = await app.preview(CHEQUING);
    assert.deepEqual([again.stats.to_create, again.stats.skipped], [0, 6]);
    assert.deepEqual((await approve(again)).body, { done: true, created: 0, skipped: 6, ignored: 0, excluded: 0 });
  });

  test("approving a finished import again repeats its result, and its rows are gone", async () => {
    const preview = await app.preview("mapped-only.json");
    const first = await approve(preview);

    assert.deepEqual(await approve(preview), first);
    assert.equal(app.state.toshl.created.length, 1);
    const rows = await app.db.asAdmin((query) => query("select canonical, toshl_snapshot from import_sessions"));
    assert.deepEqual(rows, [{ canonical: null, toshl_snapshot: null }]);
  });

  test("two clicks, or two sessions, import only once", async () => {
    app.state.toshl.behaviour.delayMs = 15;
    const [first, second] = [await app.preview("mapped-only.json"), await app.preview("mapped-only.json")];
    const results = await Promise.all([approve(first), approve(first), approve(second)]);

    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409, 409]);
    assert.equal(app.state.toshl.created.length, 1);
    assert.equal((await approve(second)).body.skipped, 1);
  });

  test("mappings and the cut date cannot change during an import", async () => {
    app.state.toshl.behaviour.delayMs = 40;
    const preview = await app.preview("mapped-only.json");
    const running = approve(preview);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const save = await app.post("/api/mappings/bulk", { session_id: preview.session_id, rules: BULK_RULES });
    assert.equal(save.body.error, "import_in_progress");
    assert.equal((await refresh(preview, { cut_date: "2026-01-01" })).body.error, "import_in_progress");
    assert.equal((await running).status, 200);
  });

  test("an import left behind by a crash can be claimed again", async () => {
    const preview = await app.preview("mapped-only.json");
    const crash = (lease: string) =>
      app.db.asAdmin((query) =>
        query(`update import_sessions set status = 'importing', lease_until = now() + interval '${lease}'`));

    await crash("1 minute");
    assert.equal((await approve(preview)).body.error, "import_in_progress");
    await crash("-1 second");
    assert.equal((await approve(preview)).body.created, 1);
  });

  test("a long import continues over several passes", async () => {
    app = await startApp({ passBudgetMs: -1 });
    const preview = await app.preview("amex.csv");
    assert.deepEqual((await approve(preview)).body, { done: false, created: 0, skipped: 0, ignored: 0, excluded: 0 });

    // Enough time for a few groups of writes per pass.
    app = await startApp({ passBudgetMs: 25 });
    app.state.toshl.behaviour.delayMs = 10;
    const long = await app.preview("amex.csv", "wealthsimple-credit-card.csv", CHEQUING);
    let passes = 0;
    let summary;

    do {
      passes += 1;
      assert.ok(passes < 40, "the import should make progress");
      summary = (await approve(long)).body;
      app.state.toshl.behaviour.delayMs = 4;
    } while (!summary.done);

    assert.deepEqual([summary.created, summary.skipped], [17, 0]);
    assert.equal(app.state.toshl.created.length, 17);
  });

  test("after a failure, a retry finishes without duplicates", async () => {
    const preview = await app.preview("amex.csv");
    Object.assign(app.state.toshl.behaviour, { failAfter: 2, failWrites: 1 });
    const failed = await approve(preview, [0]);

    assert.deepEqual([failed.status, failed.body.error], [502, "toshl_error"]);
    assert.equal(failed.body.details.created, 3);
    assert.match(failed.body.message, /3 entries are already saved.*may have saved a few more/);
    assert.deepEqual((await app.json("GET", "/api/config")).body.interrupted, {
      session_id: preview.session_id,
      created: 3,
    });

    const resumed = (await refresh(preview)).body;
    assert.deepEqual([resumed.excluded_rows, resumed.created_rows.length, resumed.stats.skipped], [[0], 3, 3]);
    assert.deepEqual((await approve(preview, [0])).body, { done: true, created: 5, skipped: 0, ignored: 0, excluded: 1 });
    assert.equal(app.state.toshl.created.length, 5);
    assert.equal((await app.json("GET", "/api/config")).body.interrupted, null);
  });

  test("invalid exclusions are rejected", async () => {
    const preview = await app.preview("two-dates.json");

    for (const rows of ["zero", 0, { row: 0 }, [0, "one"], [null], [-1], [2], [1.5]]) {
      assert.equal((await approve(preview, rows)).body.error, "invalid_excluded_rows", JSON.stringify(rows));
    }
    assert.equal((await approve(preview, [0, 1])).body.error, "no_transactions");
    assert.equal((await approve(preview, [0, 0])).body.excluded, 1);
  });

  test("unmapped vendors cannot be approved", async () => {
    const { status, body } = await approve(await app.preview("unmapped.json"));
    assert.deepEqual([status, body.error], [422, "unmapped_vendors"]);
    assert.deepEqual(app.state.toshl.created, []);
  });
});

describe("progress", () => {
  test("a preview streams its steps and then the result", async () => {
    const form = new FormData();
    form.append("files[]", new File([readFixture("wise.csv")], "wise.csv"));
    const response = await app.send("POST", "/api/preview", form, { accept: "application/x-ndjson" });
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

    assert.deepEqual(lines.slice(0, -1).map((line) => line.message), [
      "Reading 1 file",
      "Reading categories, tags and existing entries from Toshl",
      "Getting exchange rates (1 of 2)",
      "Getting exchange rates (2 of 2)",
      "Preparing the preview",
    ]);
    assert.equal(lines.at(-1).data.status, "ready");
  });

  test("an import streams how many entries are saved", async () => {
    const preview = await app.preview("amex.csv");
    const lines = await app.stream("/api/import", {
      session_id: preview.session_id,
      fingerprint: preview.fingerprint,
    });

    assert.deepEqual(
      lines.filter((line) => line.type === "import").map(({ created, total }) => [created, total]),
      [[0, 6], [4, 6], [6, 6]],
    );
    assert.equal(lines.at(-1).data.created, 6);
  });

  test("a failure is the last line", async () => {
    const lines = await app.stream("/api/import", { session_id: "nope" });
    assert.deepEqual([lines.at(-1).type, lines.at(-1).status, lines.at(-1).error], ["error", 404, "session_not_found"]);
  });
});

describe("what is approved is what is imported", () => {
  const changed = async (preview: Preview) => {
    const { status, body } = await approve(preview);
    assert.deepEqual([status, body.error], [409, "preview_changed"]);
    assert.deepEqual(app.state.toshl.created, []);
  };

  test("a cut date that changed behind the page stops the import", async (t) => {
    const preview = (await refresh(await app.preview("two-dates.json"), { cut_date: "2026-10-15" })).body;
    await app.db.asAdmin((query) => query("update import_sessions set toshl_snapshot = null"));
    t.mock.method(app.state.toshl, "categories", () => Promise.reject(new ToshlApiError("Toshl is down", 503)));
    assert.equal((await refresh(preview, { cut_date: null })).status, 502);
    t.mock.restoreAll();

    await changed(preview);
    const current = (await refresh(preview)).body;
    assert.equal((await approve(current)).body.created, 2);
  });

  test("a mapping or setting that changed behind the page stops the import", async () => {
    const preview = await app.preview("mapped-only.json");
    const [rule] = (await app.mappings.rules()).filter(({ vendor }) => vendor === "Pet Shop");
    await app.mappings.update(rule.id, { ...rule, category: "Bill" });
    await changed(preview);

    const current = (await refresh(preview)).body;
    await app.settings.save({ ...SETTINGS, toshl_account_id: "42" });
    await changed(current);
  });

  test("a request that does not say what was approved is refused", async () => {
    await changed({ ...(await app.preview("mapped-only.json")), fingerprint: "" });
  });

  test("excluding one of two identical rows leaves the other as shown", async () => {
    await approve(await app.preview("duplicates.json"), [1]);
    const preview = await app.preview("duplicates.json");
    assert.deepEqual(preview.transactions.map(({ status }) => status), ["skip", "create"]);

    const { body } = await approve(preview, [0]);
    assert.deepEqual([body.created, body.skipped, body.excluded], [1, 0, 1]);
    assert.equal(app.state.toshl.created.length, 2);
  });
});

describe("resuming", () => {
  test("excluding a row that is already saved does not lose an identical one", async () => {
    const row = { vendor: "PET SHOP", amount: 5, date: "2026-10-01" };
    const { body: preview } = await app.upload({ name: "five.json", text: JSON.stringify(Array(5).fill(row)) });
    Object.assign(app.state.toshl.behaviour, { failAfter: 4, failWrites: 1, failStatus: 400 });
    assert.equal((await approve(preview)).body.details.created, 4);

    const resumed = (await refresh(preview)).body;
    assert.deepEqual(resumed.stats.to_create, 1);
    assert.equal((await approve(resumed, [resumed.created_rows[0]])).body.done, true);
    assert.equal(app.state.toshl.created.length, 5);
  });

  test("a failure after the last entry is saved does not create anything twice", async (t) => {
    t.mock.method(console, "error", () => {});
    const preview = await app.preview("mapped-only.json");
    const alter = (change: string) =>
      app.db.asAdmin((query) => query(`alter table public.import_sessions ${change}`));

    await alter("add constraint cannot_finish check (status <> 'done')");
    try {
      assert.equal((await approve(preview)).status, 500);
    } finally {
      await alter("drop constraint cannot_finish");
    }

    assert.deepEqual((await approve(preview)).body, { done: true, created: 1, skipped: 0, ignored: 0, excluded: 0 });
    assert.equal(app.state.toshl.created.length, 1);
  });

  test("a preview after a crash knows what the crashed import saved", async (t) => {
    const preview = await app.preview("mapped-only.json");
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      await createEntry(entry);
      // Nothing after this reaches the session, as when the function is killed.
      await app.db.asAdmin((query) => query("update import_sessions set lease_id = null"));
      throw new Error("killed");
    });
    t.mock.method(console, "error", () => {});
    await approve(preview);
    t.mock.restoreAll();

    const { stats } = (await refresh(preview)).body;
    assert.deepEqual([stats.to_create, stats.skipped], [0, 1]);
  });

  test("a pass that lost its slot stops, and the next one finishes without repeats", async (t) => {
    const preview = await app.preview("amex.csv");
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      await app.db.asAdmin((query) =>
        query("update import_sessions set lease_id = gen_random_uuid(), lease_until = now() - interval '1 second'"));
      return await createEntry(entry);
    });

    assert.equal((await approve(preview)).body.error, "import_in_progress");
    assert.equal(toshl.created.length, 4);

    t.mock.restoreAll();
    assert.equal((await approve(preview)).body.created, 6);
    assert.equal(toshl.created.length, 6);
  });
});

// Every way a write can end, combined with identical rows. Whatever happens, a
// retry must leave exactly the entries the user asked for.
describe("retrying with identical rows", () => {
  const PURCHASE = { vendor: "PET SHOP", amount: 5, date: "2026-10-01" };
  const upload = async () =>
    (await app.upload({ name: "same.json", text: JSON.stringify([PURCHASE, PURCHASE]) })).body as Preview;

  type Ending = "saved without an answer" | "lost before Toshl" | "refused" | "saved but not recorded";
  const endings: Ending[] = ["saved without an answer", "lost before Toshl", "refused", "saved but not recorded"];

  const failOnce = async (t: TestContext, ending: Ending, attempt: () => Promise<unknown>) => {
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    t.mock.method(console, "error", () => {});
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      if (ending === "refused") throw new ToshlApiError("refused", 400);
      if (ending === "lost before Toshl") throw new ToshlApiError("Could not reach Toshl", 0);
      await createEntry(entry);
      if (ending === "saved without an answer") throw new ToshlApiError("Toshl took too long to answer", 0);
      await app.db.asAdmin((query) => query("alter table import_sessions add constraint broken check (created_rows = '{}') not valid"));
    });
    await attempt();
    t.mock.restoreAll();
    await app.db.asAdmin((query) => query("alter table import_sessions drop constraint if exists broken"));
  };

  for (const ending of endings) {
    for (const alreadyInToshl of [0, 1]) {
      test(`${ending}, with ${alreadyInToshl} already in Toshl and the first row excluded`, async (t) => {
        if (alreadyInToshl === 1) {
          const { body } = await app.upload({ name: "one.json", text: JSON.stringify([PURCHASE]) });
          await approve(body);
        }
        const { toshl } = app.state;
        const preview = await upload();
        const wanted = toshl.created.length + (preview.transactions[1].status === "create" ? 1 : 0);

        await failOnce(t, ending, async () => assert.notEqual((await approve(preview, [0])).status, 200));
        const saved = toshl.created.length > alreadyInToshl;
        const interrupted = (await app.json("GET", "/api/config")).body.interrupted;
        assert.equal(interrupted !== null, ending !== "refused", "the resume banner");

        const { status, body } = await approve(preview, [0]);
        assert.equal(status, 200);
        assert.equal(toshl.created.length, wanted, saved ? "nothing is repeated" : "nothing is lost");
        assert.deepEqual([body.created, body.excluded], [1, 1]);
      });
    }
  }

  test("a row that was lost and then excluded does not claim the entry of its twin", async (t) => {
    const preview = await upload();
    // Neither row reaches Toshl. The user then leaves out the first one.
    await failOnce(t, "lost before Toshl", () => approve(preview));
    await failOnce(t, "saved without an answer", () => approve(preview, [0]));
    assert.equal(app.state.toshl.created.length, 1);

    assert.deepEqual((await approve(preview, [0])).body, { done: true, created: 1, skipped: 0, ignored: 0, excluded: 1 });
    assert.equal(app.state.toshl.created.length, 1);
  });

  test("a mixed group reports the write without an answer", async (t) => {
    const preview = await upload();
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    let calls = 0;
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      if (++calls === 1) throw new ToshlApiError("refused", 400);
      await createEntry(entry);
      throw new ToshlApiError("Toshl took too long to answer", 0);
    });

    assert.match((await approve(preview)).body.message, /may have saved/);
    t.mock.restoreAll();
    assert.equal((await approve(preview)).body.created, 2);
    assert.equal(toshl.created.length, 2);
  });
});

describe("changes between a failed import and its retry", () => {
  const timeOutAfterSaving = async (t: TestContext, preview: Preview) => {
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      await createEntry(entry);
      throw new ToshlApiError("Toshl took too long to answer", 0);
    });
    assert.equal((await approve(preview)).status, 502);
    t.mock.restoreAll();
  };

  test("another vendor tag does not make a saved entry look new", async (t) => {
    const preview = await app.preview("mapped-only.json");
    await timeOutAfterSaving(t, preview);

    const [rule] = (await app.mappings.rules()).filter(({ vendor }) => vendor === "Pet Shop");
    await app.mappings.update(rule.id, { ...rule, tags: ["animals", "pet"] });
    const current = (await refresh(preview)).body;
    assert.equal(current.stats.to_create, 0);
    assert.equal((await approve(current)).body.created, 1);
    assert.equal(app.state.toshl.created.length, 1);
  });

  test("another Toshl account starts without the duplicates of the old one", async () => {
    const [first, second] = [5, 6].map((amount) => ({ vendor: "PET SHOP", amount, date: "2026-10-01" }));
    const upload = async (rows: object[]) =>
      (await app.upload({ name: "rows.json", text: JSON.stringify(rows) })).body as Preview;
    await approve(await upload([first]));

    const preview = await upload([first, second]);
    Object.assign(app.state.toshl.behaviour, { failWrites: 1, failStatus: 400 });
    assert.equal((await approve(preview)).status, 502);

    await app.settings.save({ ...SETTINGS, toshl_account_id: "42" });
    const current = (await refresh(preview)).body;
    assert.equal(current.stats.to_create, 2);
    assert.equal((await approve(current)).body.created, 2);
  });
});

describe("a finished or changed import", () => {
  test("opening a finished import returns its result", async () => {
    const preview = await app.preview("mapped-only.json");
    const { body: summary } = await approve(preview);
    const { status, body } = await refresh(preview, { reload: true });

    assert.deepEqual([status, body.error, body.details], [409, "import_finished", summary]);
  });

  test("a change after a partial import does not claim that nothing was imported", async () => {
    const preview = await app.preview("amex.csv");
    Object.assign(app.state.toshl.behaviour, { failAfter: 4, failWrites: 1, failStatus: 400 });
    await approve(preview);
    await app.settings.save({ ...SETTINGS, refund_category: "Other" });

    const { body } = await approve(preview);
    assert.equal(body.error, "preview_changed");
    assert.match(body.message, /\d entries are already saved/);
    assert.doesNotMatch(body.message, /nothing was imported|Retry/);
  });
});

describe("uncertain results", () => {
  test("a timeout while reading does not suggest that something was saved", async (t) => {
    const preview = await app.preview("mapped-only.json");
    t.mock.method(app.state.toshl, "entries", () => Promise.reject(new ToshlApiError("Toshl took too long to answer", 0)));

    assert.match((await approve(preview)).body.message, /Nothing was saved/);
    assert.equal((await app.json("GET", "/api/config")).body.interrupted, null);
  });

  test("a write without an answer is reported as possibly saved, and not repeated", async (t) => {
    const preview = await app.preview("mapped-only.json");
    const { toshl } = app.state;
    const createEntry = toshl.createEntry.bind(toshl);
    t.mock.method(toshl, "createEntry", async (entry: EntryPayload) => {
      await createEntry(entry);
      throw new ToshlApiError("Toshl took too long to answer", 0);
    });

    const { body } = await approve(preview);
    assert.match(body.message, /may have saved some entries/);
    assert.doesNotMatch(body.message, /Nothing was saved/);
    assert.equal((await app.json("GET", "/api/config")).body.interrupted.session_id, preview.session_id);

    t.mock.restoreAll();
    assert.equal((await approve(preview)).body.created, 1);
    assert.equal(toshl.created.length, 1);
  });

  test("a clear refusal says that nothing was saved", async () => {
    const preview = await app.preview("mapped-only.json");
    Object.assign(app.state.toshl.behaviour, { failWrites: 1, failStatus: 400 });

    assert.match((await approve(preview)).body.message, /Nothing was saved/);
    assert.equal((await app.json("GET", "/api/config")).body.interrupted, null);
  });
});

describe("vendors that both take and send money", () => {
  const FRIEND = [
    { vendor: "SAMPLE FRIEND", amount: 20, date: "2026-10-02" },
    { vendor: "SAMPLE FRIEND", amount: -30, date: "2026-10-01" },
  ];
  const upload = async () =>
    (await app.upload({ name: "friend.json", text: JSON.stringify(FRIEND) })).body as Preview;

  test("an income-only mapping is reported as incomplete and can be completed", async () => {
    await app.mappings.createMany([
      { match: "^SAMPLE FRIEND$", vendor: "Friend", income_category: "Other", tags: ["friend"] },
    ]);
    const preview = await upload();
    const { rule_id } = preview.transactions[0].mapping!;

    assert.equal(preview.status, "incomplete_mappings");
    assert.deepEqual(preview.incomplete_mappings, [{ rule_id, vendor: "Friend", type: "expense" }]);
    assert.deepEqual(preview.missing_categories, []);

    const { body } = await app.post("/api/mappings", {
      session_id: preview.session_id,
      rule_id,
      vendor: "Friend",
      category: "Bill",
      income_category: "Other",
      tags: ["friend"],
    });
    assert.deepEqual([body.status, body.transactions.map((row: { category: string }) => row.category)], [
      "ready",
      ["Bill", "Other"],
    ]);
  });
});

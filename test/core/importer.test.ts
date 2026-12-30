import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import { type CheckedRows, type ImportHistory, MissingCategoriesError, UnmappedVendorsError } from "../../supabase/functions/_shared/toshl_importer/importer.ts";
import type { EntryType, ToshlEntry, Transaction } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlApiError } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { buildImporter, categories, readJson, SETTINGS } from "../support/helpers.ts";

const INPUT: Transaction[] = readJson("canonical.json");
const DUPLICATES: Transaction[] = readJson("duplicates.json");
const tag = (name: string, type: EntryType = "expense") => ({ id: name, name, type, deleted: false });
const entry = (overrides: Partial<ToshlEntry>): ToshlEntry => ({
  amount: -25,
  date: "2026-10-21",
  desc: "",
  tags: [],
  account: SETTINGS.toshl_account_id,
  ...overrides,
});
const clientWith = (entries: ToshlEntry[], tags: string[] = []) =>
  new FakeToshlClient({ categories: categories(), entries, tags: tags.map((name) => tag(name)) });

const history = (known: Partial<ImportHistory>): ImportHistory => ({
  created: new Set(),
  matched: new Set(),
  unconfirmed: new Set(),
  tags: new Map(),
  ...known,
});

test("matches the output of the original implementation", async () => {
  const { created, skipped, ignored } = await buildImporter().run({ transactions: INPUT });
  assert.deepEqual({ created, skipped, ignored }, readJson("canonical.expected.json"));
});

test("a second run creates nothing", async () => {
  const { client, run } = buildImporter();
  const first = await run({ transactions: INPUT });
  const second = await buildImporter(client).run({ transactions: INPUT });

  assert.ok(first.created.length > 0);
  assert.deepEqual(second.created, []);
  assert.equal(second.skipped.length, first.created.length);
});

test("a dry run writes nothing and shows placeholder tags", async () => {
  const { client, run } = buildImporter();
  const { created } = await run({ transactions: INPUT, dryRun: true });

  assert.ok(created.flatMap((payload) => payload.tags).every((id) => id.startsWith("new:")));
  assert.deepEqual([client.created, client.createdTags], [[], []]);
});

test("entries are sent without a description", async () => {
  const { client, run } = buildImporter();
  await run({ transactions: INPUT });
  assert.ok(client.created.every((payload) => payload.desc === ""));
});

test("foreign entries keep the native amount and only the currency code", async () => {
  const { created } = await buildImporter().run({ transactions: INPUT });
  const foreign = created.find((payload) => payload.currency.code === "BRL");

  assert.equal(foreign?.amount, -28.85);
  assert.deepEqual(foreign?.currency, { code: "BRL" });
});

test("an existing entry with the vendor tag is skipped", async () => {
  const client = clientWith([entry({ tags: ["Example Eats"] })], ["Example Eats"]);
  const { skipped } = await buildImporter(client).run({ transactions: INPUT });
  assert.deepEqual(skipped.map(({ vendor }) => vendor), ["EXAMPLE EATS SPRINGFIELD"]);
});

test("an existing untagged entry is recognised by description", async () => {
  const { skipped } = await buildImporter(clientWith([entry({ desc: "Example Eats" })])).run({ transactions: INPUT });
  assert.equal(skipped.length, 1);
});

test("a shared reporting tag does not make another vendor a duplicate", async () => {
  const client = clientWith([entry({ amount: -40, date: "2026-10-18", tags: ["market"] })], ["market"]);
  assert.deepEqual((await buildImporter(client).run({ transactions: INPUT })).skipped, []);
});

test("an entry in another account is not a duplicate", async () => {
  const client = clientWith([entry({ tags: ["Example Eats"], account: "999" })], ["Example Eats"]);
  assert.deepEqual((await buildImporter(client).run({ transactions: INPUT })).skipped, []);
});

test("identical rows are skipped only as often as they already exist", async () => {
  for (const existing of [0, 1, 2]) {
    const entries = Array.from({ length: existing }, () =>
      entry({ amount: -39.55, date: "2026-10-29", tags: ["Phone Co", "mobile"] }));
    const client = clientWith(entries, ["Phone Co", "mobile"]);
    const { created, skipped } = await buildImporter(client).run({ transactions: DUPLICATES });

    assert.deepEqual([created.length, skipped.length], [2 - existing, existing]);
  }
});

test("a retried refund is recognised under its fallback tag", async () => {
  class ConflictClient extends FakeToshlClient {
    override createTag(name: string, type: EntryType) {
      if (type === "income" && !name.startsWith("Refund - ")) throw new ToshlApiError("conflict", 409);
      return super.createTag(name, type);
    }
  }
  const refund = [{ vendor: "PET SHOP", amount: -10, date: "2026-10-01" }];
  const client = new ConflictClient({ categories: categories(), tags: [tag("Pet Shop")] });

  assert.equal((await buildImporter(client).run({ transactions: refund })).created.length, 1);
  assert.equal((await buildImporter(client).run({ transactions: refund })).skipped.length, 1);
});

test("an unmapped vendor stops the import before any write", async () => {
  const { client, run } = buildImporter();

  await assert.rejects(run({ transactions: [...INPUT, ...readJson("unmapped.json")] }), (error) => {
    assert.ok(error instanceof UnmappedVendorsError);
    assert.deepEqual(error.vendors.map((vendor) => vendor.normalized), ["MYSTERY SHOP SPRINGFIELD"]);
    return true;
  });
  assert.deepEqual([client.created, client.createdTags], [[], []]);
});

test("a missing category stops the import before any write", async () => {
  const client = new FakeToshlClient({ categories: categories().filter(({ name }) => name !== "Pet") });

  await assert.rejects(buildImporter(client).run({ transactions: readJson("mapped-only.json") }), (error) => {
    assert.ok(error instanceof MissingCategoriesError);
    assert.deepEqual(error.categories, [{ name: "Pet", type: "expense" }]);
    return true;
  });
  assert.deepEqual(client.created, []);
});

test("ignored rows need no mapping and are not written", async () => {
  const { client, run } = buildImporter();
  const result = await run({ transactions: readJson("ignored-only.json") });

  assert.equal(result.ignored.length, 1);
  assert.deepEqual(client.created, []);
});

test("a stopped pass resumes without repeating or losing rows", async () => {
  const { client, run } = buildImporter();
  const created = new Set<number>();
  const onAnswered = (answer: { created: number[] }) => {
    answer.created.forEach((position) => created.add(position));
    return Promise.resolve();
  };

  const first = await run({ transactions: INPUT, onAnswered, shouldStop: () => created.size > 0 });
  assert.equal(first.done, false);
  assert.equal(client.created.length, 4);

  const second = await buildImporter(client).run({ transactions: INPUT, history: history({ created }), onAnswered });
  assert.equal(second.done, true);
  assert.equal(client.created.length, 9);
});

test("rows created earlier are not repeated even if Toshl does not list them yet", async () => {
  const { client, run } = buildImporter();
  const result = await run({ transactions: DUPLICATES, history: history({ created: new Set([0]) }) });

  assert.deepEqual(result.outcomes, ["skip", "create"]);
  assert.equal(client.created.length, 1);
});

test("a created row claims its own entry, so an identical row is still written", async () => {
  const client = clientWith([entry({ amount: -39.55, date: "2026-10-29", tags: ["Phone Co"] })], ["Phone Co", "mobile"]);
  const result = await buildImporter(client).run({ transactions: DUPLICATES, history: history({ created: new Set([1]) }) });

  assert.deepEqual(result.outcomes, ["create", "skip"]);
});

test("rate limits slow the import down instead of failing it", async () => {
  const { client, run, sleeps } = buildImporter();
  Object.assign(client.behaviour, { failWrites: 2, failStatus: 429 });
  const result = await run({ transactions: INPUT });

  assert.equal(result.created.length, 9);
  assert.equal(client.created.length, 9);
  assert.deepEqual(sleeps, [2000]);
});

test("a failed write reports what was saved and is not repeated", async () => {
  const { client, run } = buildImporter();
  Object.assign(client.behaviour, { failAfter: 2, failWrites: 1, failStatus: 500 });
  const saved: number[] = [];

  await assert.rejects(
    run({ transactions: INPUT, onAnswered: ({ created }) => Promise.resolve(void saved.push(...created)) }),
    ToshlApiError,
  );
  assert.equal(saved.length, client.created.length);
  assert.equal(client.calls.filter((call) => call === "createEntry").length, 4);
});

test("the same amount in another currency is not a duplicate", async () => {
  const usd = [{ vendor: "PET SHOP", amount: 10, date: "2026-10-01", currency: "USD" }];
  const existing = (currency?: { code: string }) =>
    clientWith([entry({ amount: -10, date: "2026-10-01", tags: ["Pet Shop"], currency })], ["Pet Shop"]);
  const outcome = async (client: FakeToshlClient) => (await buildImporter(client).run({ transactions: usd })).outcomes;

  assert.deepEqual(await outcome(existing({ code: "CAD" })), ["create"]);
  assert.deepEqual(await outcome(existing({ code: "USD" })), ["skip"]);
  assert.deepEqual(await outcome(existing()), ["skip"]);
});

test("creating tags respects the time budget and rate limits", async () => {
  let refusals = 1;
  class LimitedClient extends FakeToshlClient {
    override createTag(name: string, type: EntryType) {
      if (refusals-- > 0) throw new ToshlApiError("slow down", 429, 3);
      return super.createTag(name, type);
    }
  }
  const client = new LimitedClient({ categories: categories() });
  const { run, sleeps } = buildImporter(client);

  const stopped = await run({ transactions: INPUT, shouldStop: () => client.createdTags.length > 1 });
  assert.deepEqual([stopped.done, client.created.length, sleeps], [false, 0, [3000]]);
  assert.ok(client.createdTags.length < 5);
  assert.equal((await buildImporter(client).run({ transactions: INPUT })).created.length, 9);
});

test("a long pause for rate limits ends the pass in time", async () => {
  class LimitedClient extends FakeToshlClient {
    override createTag(): never {
      throw new ToshlApiError("slow down", 429, 20);
    }
  }
  const { run, sleeps } = buildImporter(new LimitedClient({ categories: categories() }));
  const result = await run({ transactions: INPUT, shouldStop: () => sleeps.length >= 2 });
  assert.deepEqual([result.done, sleeps.length], [false, 2]);
});

test("losing the import slot stops the writes", async () => {
  const { client, run } = buildImporter();
  await assert.rejects(run({ transactions: INPUT, beforeWrite: () => Promise.reject(new Error("taken over")) }), /taken over/);
  assert.deepEqual(client.created, []);
});

test("a row that Toshl had before the import stays skipped, and does not take a new entry", async () => {
  // Toshl lists one entry: the one this import saved for the second row.
  const client = clientWith([entry({ amount: -39.55, date: "2026-10-29", tags: ["Phone Co"] })], ["Phone Co", "mobile"]);
  const result = await buildImporter(client).run({
    transactions: DUPLICATES,
    history: history({ matched: new Set([0]), created: new Set([1]) }),
  });
  assert.deepEqual([result.outcomes, client.created], [["skip", "skip"], []]);
});

test("an unconfirmed row is found under the tag it was sent with", async () => {
  const client = clientWith([entry({ amount: -39.55, date: "2026-10-29", tags: ["Old Name"] })], ["Old Name"]);
  const checks: CheckedRows[] = [];
  await buildImporter(client).run({
    transactions: DUPLICATES.slice(0, 1),
    history: history({ unconfirmed: new Set([0]), tags: new Map([[0, "Old Name"]]) }),
    onChecked: (found) => Promise.resolve(void checks.push(found)),
  });
  assert.deepEqual([checks, client.created], [[{ matched: [], confirmed: [0], missing: [] }], []]);
});

test("a saved row keeps its own entry after a tag change, so another row does not take it", async () => {
  // The first row is in Toshl under an old tag. The second was sent and lost.
  const client = clientWith([entry({ amount: -39.55, date: "2026-10-29", tags: ["Old Name"] })], ["Old Name"]);
  const tags = new Map([[0, "Old Name"], [1, "Old Name"]]);

  for (const known of [{ created: new Set([0]) }, { matched: new Set([0]) }]) {
    const result = await buildImporter(client).run({
      transactions: DUPLICATES,
      dryRun: true,
      history: history({ ...known, unconfirmed: new Set([1]), tags }),
    });
    assert.deepEqual(result.outcomes, ["skip", "create"]);
  }
});

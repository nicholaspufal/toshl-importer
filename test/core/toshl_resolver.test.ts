import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import type { EntryType, ToshlTag } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlApiError } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { ToshlResolver } from "../../supabase/functions/_shared/toshl_importer/toshl_resolver.ts";

const CATEGORIES = [
  { id: "cat-food", name: "Food & Drinks", type: "expense" as const },
  { id: "cat-refund", name: "Refund", type: "income" as const },
];
const EXPENSE_TAG: ToshlTag = { id: "1", name: "Example", type: "expense", deleted: false };

// Toshl refuses an income tag whose name an expense tag already uses.
class ConflictClient extends FakeToshlClient {
  override createTag(name: string, type: EntryType) {
    if (name === "Example" && type === "income") throw new ToshlApiError("conflict", 409);
    return super.createTag(name, type);
  }
}

test("categories are found by name and type", async () => {
  const resolver = new ToshlResolver(new FakeToshlClient({ categories: CATEGORIES }));

  assert.equal(await resolver.categoryId("Food & Drinks", "expense"), "cat-food");
  assert.equal(await resolver.categoryExists("Refund", "income"), true);
  assert.equal(await resolver.categoryExists("Refund", "expense"), false);
});

test("tags are reused whatever their ASCII case, unless deleted", async () => {
  const client = new FakeToshlClient({ tags: [{ ...EXPENSE_TAG, id: "old", deleted: true }, EXPENSE_TAG] });

  assert.deepEqual(await new ToshlResolver(client).tagIds([" EXAMPLE "], "expense"), ["1"]);
});

test("missing tags are created once with their type", async () => {
  const client = new FakeToshlClient();
  const resolver = new ToshlResolver(client);

  assert.deepEqual(await resolver.tagIds(["Example", "Example"], "income"), ["Example", "Example"]);
  assert.deepEqual(client.createdTags.map(({ name, type }) => [name, type]), [["Example", "income"]]);
});

test("without create, unknown tags become placeholders", async () => {
  const client = new FakeToshlClient();

  assert.deepEqual(await new ToshlResolver(client).tagIds(["Example"], "expense", { create: false }), [
    "new:expense:Example",
  ]);
  assert.deepEqual(client.createdTags, []);
});

test("an empty creation response is resolved by reading the tags again", async () => {
  class LateClient extends FakeToshlClient {
    override async createTag(name: string, type: EntryType) {
      await super.createTag(name, type);
      return null;
    }
  }
  class LostClient extends FakeToshlClient {
    override createTag() {
      return Promise.resolve(null);
    }
  }

  assert.deepEqual(await new ToshlResolver(new LateClient()).tagIds(["Late"], "expense"), ["Late"]);
  await assert.rejects(new ToshlResolver(new LostClient()).tagIds(["Lost"], "expense"), /did not return an id/);
});

test("an income tag conflict falls back to a refund tag", async () => {
  const client = new ConflictClient({ tags: [EXPENSE_TAG] });

  assert.deepEqual(await new ToshlResolver(client).tagIds(["Example"], "income"), ["Refund - Example"]);
});

test("a dry run finds the refund tag made by an earlier import", async () => {
  const client = new ConflictClient({ tags: [EXPENSE_TAG] });
  await new ToshlResolver(client).tagIds(["Example"], "income");

  assert.deepEqual(await new ToshlResolver(client).tagIds(["Example"], "income", { create: false }), [
    "Refund - Example",
  ]);
});

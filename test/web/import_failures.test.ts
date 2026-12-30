// Imports random statements while Toshl and the database fail at random, and
// retries until they finish. Whatever happened on the way, Toshl must end up
// with exactly what the approved preview promised.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryPayload } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlApiError } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import type { Database } from "../../supabase/functions/_shared/db/database.ts";
import { startApp } from "../support/app_harness.ts";
import { categories } from "../support/helpers.ts";

const RUNS = 250;

// A small seeded generator, so that a failing run can be repeated.
function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const keyOf = (entry: { amount: number; date: string; tags?: string[] }) =>
  [entry.tags?.[0], entry.amount, entry.date].join("|");

function countByKey(entries: { amount: number; date: string; tags?: string[] }[]) {
  const counts: Record<string, number> = {};
  for (const entry of entries) counts[keyOf(entry)] = (counts[keyOf(entry)] ?? 0) + 1;
  return counts;
}

test(`${RUNS} random imports with random failures save exactly what was approved`, async (t) => {
  t.mock.method(console, "error", () => {});
  let failing = false;
  let random = randomFrom(0);

  const base = await startApp();
  // Loses the connection to the database now and then, before or after a write.
  const flaky: Database = {
    ...base.db,
    asUser: async (userId, work) => {
      if (failing && random() < 0.05) throw new Error("database unavailable");
      const result = await base.db.asUser(userId, work);
      if (failing && random() < 0.05) throw new Error("database answer lost");
      return result;
    },
  };
  const app = await startApp({ db: flaky });
  let interruptedRuns = 0;

  for (let seed = 1; seed <= RUNS; seed += 1) {
    random = randomFrom(seed);
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
    const transaction = () => ({
      vendor: pick(["PET SHOP", "SAMPLE COFFEE"]),
      amount: pick([5, 5, 7, -5]),
      date: pick(["2026-10-01", "2026-10-02"]),
    });

    const toshl = new FakeToshlClient({ categories: categories() });
    app.state.toshl = toshl;
    await base.db.asAdmin((query) => query("delete from import_sessions"));
    const upload = async (count: number) => {
      const text = JSON.stringify(Array.from({ length: count }, transaction));
      return (await app.upload({ name: "random.json", text })).body;
    };
    const approve = (preview: { session_id: string; fingerprint: string }, excluded_rows: number[]) =>
      app.post("/api/import", { session_id: preview.session_id, fingerprint: preview.fingerprint, excluded_rows });

    // Some of the same purchases may be in Toshl from before.
    if (random() < 0.6) await approve(await upload(1 + Math.floor(random() * 3)), []);

    const preview = await upload(2 + Math.floor(random() * 8));
    const rows: { row_index: number; status: string }[] = preview.transactions;
    let excluded = rows.filter(() => random() < 0.25).map((row) => row.row_index);
    if (excluded.length === rows.length) excluded = excluded.slice(1);
    const chosen = rows.filter((row) => row.status === "create" && !excluded.includes(row.row_index));

    const expected = countByKey(toshl.created);
    for (const row of chosen as unknown as { amount: number; date: string; tags: string[]; kind: string }[]) {
      const key = keyOf({ amount: -row.amount, date: row.date, tags: row.tags });
      expected[key] = (expected[key] ?? 0) + 1;
    }

    const createEntry = toshl.createEntry.bind(toshl);
    toshl.createEntry = async (entry: EntryPayload) => {
      const chance = failing ? random() : 1;
      if (chance < 0.08) throw new ToshlApiError("Could not reach Toshl", 0);
      if (chance < 0.14) throw new ToshlApiError("refused", 400);
      const saved = await createEntry(entry);
      if (chance < 0.24) throw new ToshlApiError("Toshl took too long to answer", 0);
      return saved;
    };

    failing = true;
    let attempts = 0;
    let answer = await approve(preview, excluded);
    while (answer.status !== 200) {
      attempts += 1;
      // A crashed pass keeps its slot until the lease runs out.
      await base.db.asAdmin((query) => query("update import_sessions set lease_until = now() - interval '1 second'"));
      if (attempts > 12) failing = false;
      answer = await approve(preview, excluded);
      assert.ok(attempts < 20, `seed ${seed} never finished: ${JSON.stringify(answer.body)}`);
    }
    failing = false;
    if (attempts > 0) interruptedRuns += 1;

    assert.deepEqual(countByKey(toshl.created), expected, `seed ${seed}, after ${attempts} retries`);
    assert.equal(answer.body.created, chosen.length, `seed ${seed}: the reported total`);
    assert.equal(answer.body.excluded, excluded.length, `seed ${seed}: the reported exclusions`);
  }

  assert.ok(interruptedRuns > RUNS / 3, `only ${interruptedRuns} runs were interrupted, so this proves little`);
});

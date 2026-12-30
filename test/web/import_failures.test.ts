// Imports random statements while Toshl and the database fail at random, and
// retries until they finish. Between retries the user may change the exclusions,
// the cut date or a mapping. Whatever happened on the way, Toshl must end up with
// exactly what the last approved preview promised.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryPayload } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlApiError } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import type { Database } from "../../supabase/functions/_shared/db/database.ts";
import type { Preview } from "../../supabase/functions/_shared/services/import_workflow.ts";
import { startApp } from "../support/app_harness.ts";
import { categories, CONFIG } from "../support/helpers.ts";

// For a longer search: IMPORT_RUNS=2000 IMPORT_SEED=5000 node --test <this file>
const RUNS = Number(process.env.IMPORT_RUNS ?? 250);
const FIRST = Number(process.env.IMPORT_SEED ?? 1);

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

// Vendor tags change during a run, but always start with the vendor's name.
const keyOf = (entry: { amount: number; date: string; tags?: string[] }) =>
  [entry.tags?.[0].toLowerCase().startsWith("pet") ? "pet" : "coffee", entry.amount, entry.date].join("|");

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
  // Every pass runs out of time after a few steps. This clock moves by one each
  // time it is read.
  let clock = Date.now();
  const now = () => ++clock;
  const hurried = await startApp({ db: flaky, passBudgetMs: 9, now, createClient: () => app.state.toshl });
  let interruptedRuns = 0;
  let changedRuns = 0;

  for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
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
    await app.mappings.replaceAll(CONFIG.vendor_rules);
    const upload = async (count: number): Promise<Preview> => {
      const text = JSON.stringify(Array.from({ length: count }, transaction));
      return (await app.upload({ name: "random.json", text })).body;
    };
    const approve = (preview: Preview, excluded_rows: number[], hurry = false) =>
      (hurry ? hurried : app).post("/api/import", {
        session_id: preview.session_id,
        fingerprint: preview.fingerprint,
        excluded_rows,
      });

    // Some of the same purchases may be in Toshl from before.
    if (random() < 0.6) await approve(await upload(1 + Math.floor(random() * 3)), []);

    let preview = await upload(2 + Math.floor(random() * 8));
    let excluded: number[] = [];
    let expected: Record<string, number> = {};

    // What the user sees and approves: everything in Toshl now, plus each row
    // the preview promises to create.
    const decide = () => {
      const rows = preview.transactions;
      excluded = rows.filter(() => random() < 0.25).map((row) => row.row_index);
      if (excluded.length === rows.length) excluded = excluded.slice(1);
      const chosen = rows.filter((row) => row.status === "create" && !excluded.includes(row.row_index));
      expected = countByKey([...toshl.created, ...chosen.map((row) => ({ ...row, amount: -row.amount }))]);
      return chosen.length;
    };
    const promised = decide();

    const createEntry = toshl.createEntry.bind(toshl);
    toshl.createEntry = async (entry: EntryPayload) => {
      const chance = failing ? random() : 1;
      if (chance < 0.08) throw new ToshlApiError("Could not reach Toshl", 0);
      if (chance < 0.14) throw new ToshlApiError("refused", 400);
      const saved = await createEntry(entry);
      if (chance < 0.24) throw new ToshlApiError("Toshl took too long to answer", 0);
      return saved;
    };

    const hurry = random() < 0.3;
    let attempts = 0;
    let changed = false;
    failing = true;
    let answer = await approve(preview, excluded, hurry);

    while (answer.status !== 200 || !answer.body.done) {
      attempts += 1;
      assert.ok(attempts < 40, `seed ${seed} never finished: ${JSON.stringify(answer.body)}`);
      // A crashed pass keeps its slot until the lease runs out.
      await base.db.asAdmin((query) => query("update import_sessions set lease_until = now() - interval '1 second'"));

      if (attempts <= 12 && random() < 0.3) {
        failing = false;
        const rule = pick((await app.mappings.rules()).filter(({ vendor }) => /Pet Shop|Sample Coffee/.test(vendor)));
        if (random() < 0.5) {
          await app.mappings.update(rule.id, { ...rule, tags: [`${rule.vendor} ${Math.floor(random() * 1000)}`] });
        }
        const cut_date = random() < 0.3 ? pick([null, "2026-10-02"]) : undefined;
        const refreshed = await app.post(`/api/sessions/${preview.session_id}/refresh`, { cut_date });

        // The last answer may have been lost after everything was saved.
        if (refreshed.body.error === "import_finished") {
          answer = { status: 200, body: refreshed.body.details };
          break;
        }
        assert.equal(refreshed.status, 200, `seed ${seed}: ${JSON.stringify(refreshed.body)}`);
        preview = refreshed.body;
        if (preview.transactions.length === 0) {
          preview = (await app.post(`/api/sessions/${preview.session_id}/refresh`, { cut_date: null })).body;
        }
        decide();
        changed = true;
      }

      failing = attempts <= 12;
      answer = await approve(preview, excluded, hurry && failing);
    }
    failing = false;
    if (attempts > 0) interruptedRuns += 1;
    if (changed) changedRuns += 1;

    assert.deepEqual(countByKey(toshl.created), expected, `seed ${seed}, after ${attempts} retries`);
    if (!changed) {
      assert.equal(answer.body.created, promised, `seed ${seed}: the reported total`);
      assert.equal(answer.body.excluded, excluded.length, `seed ${seed}: the reported exclusions`);
    }
  }

  assert.ok(changedRuns > RUNS / 10, `only ${changedRuns} runs had a change between retries`);
  assert.ok(interruptedRuns > RUNS / 3, `only ${interruptedRuns} runs were interrupted, so this proves little`);
});

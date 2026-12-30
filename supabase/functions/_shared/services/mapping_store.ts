import { type Database, type Query, TEXT_ARRAY } from "../db/database.ts";
import type { VendorRule } from "../toshl_importer/models.ts";
import { AppError } from "./errors.ts";
import { type RuleInput, ruleProblem, TagCasing, toRuleInput } from "./rule_input.ts";

export class MappingStore {
  readonly #db: Database;
  readonly #userId: string;

  constructor(db: Database, userId: string) {
    this.#db = db;
    this.#userId = userId;
  }

  rules(): Promise<VendorRule[]> {
    return this.#db.asUser(this.#userId, selectRules);
  }

  // Appends several rules in one transaction: one invalid or conflicting rule
  // saves nothing. A rule identical to an existing one is skipped; a different
  // rule with the same pattern is rejected, because the older rule would win.
  createMany(entries: unknown[]): Promise<{ applied: number; skipped: number }> {
    return this.#write(async (query, existing) => {
      const casing = new TagCasing(existing.flatMap((rule) => rule.tags));
      const byMatch = new Map(existing.map((rule) => [rule.match, rule]));
      const seen = new Map<string, string>();
      const planned: RuleInput[] = [];
      const errors: { match: string; message: string }[] = [];
      let skipped = 0;

      for (const entry of entries) {
        const input = toRuleInput(entry);
        const rule = { ...input, tags: casing.apply(input.tags) };
        const problem = ruleProblem(rule);
        const label = rule.vendor || rule.match;

        if (seen.has(rule.match)) {
          throw new AppError(
            "duplicate_match",
            `Two mappings in this batch use the match pattern "${rule.match}": ` +
              `${seen.get(rule.match)} and ${label}. Change one of them.`,
          );
        }
        seen.set(rule.match, label);

        const current = byMatch.get(rule.match);

        if (problem) {
          errors.push({ match: rule.match, message: problem });
        } else if (!current) {
          planned.push(rule);
        } else if (isSame(current, rule)) {
          skipped += 1;
        } else {
          errors.push({
            match: rule.match,
            message: `A different rule (${current.vendor || "ignored"}) already uses this match pattern. ` +
              "Edit that rule instead.",
          });
        }
      }

      if (errors.length > 0) {
        throw new AppError(
          "invalid_mapping",
          "No mappings were saved. Fix the highlighted cards and try again.",
          422,
          errors,
        );
      }

      await insertRules(query, this.#userId, planned);
      return { applied: planned.length, skipped };
    });
  }

  update(id: string, entry: unknown, expectedMatch?: string): Promise<VendorRule> {
    return this.#write(async (query, existing) => {
      const rule = existing.find((candidate) => candidate.id === id);
      if (!rule) throw new AppError("invalid_mapping", "Mapping rule not found");
      if (rule.ignore) throw new AppError("invalid_mapping", "Ignore rules cannot be edited");
      if (expectedMatch !== undefined && rule.match !== expectedMatch) {
        throw new AppError(
          "mapping_conflict",
          "The mapping changed. Refresh the preview and try again.",
          409,
        );
      }

      const input = toRuleInput(entry);
      const tags = new TagCasing(existing.flatMap((candidate) => candidate.tags)).apply(input.tags);
      const updated = { ...input, tags, match: input.match || rule.match, ignore: false };
      const problem = ruleProblem(updated) ??
        (existing.some((other) => other.id !== id && other.match === updated.match)
          ? "Another mapping already uses this match pattern"
          : null);
      if (problem) throw new AppError("invalid_mapping", problem);

      await query(
        `update public.vendor_rules
         set vendor = $2, category = $3, income_category = $4, tags = ${TEXT_ARRAY("$5")}, match = $6
         where id = $1::text::uuid`,
        [id, updated.vendor, updated.category, updated.income_category, JSON.stringify(tags), updated.match],
      );
      return { ...updated, id };
    });
  }

  // Used by config files, which describe the complete set of rules.
  replaceAll(rules: RuleInput[]): Promise<void> {
    return this.#write(async (query) => {
      await query("delete from public.vendor_rules");
      await insertRules(query, this.#userId, rules);
    });
  }

  // One writer at a time, so positions and conflict checks stay correct.
  #write<T>(work: (query: Query, existing: VendorRule[]) => Promise<T>): Promise<T> {
    return this.#db.asUser(this.#userId, async (query) => {
      await query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [this.#userId]);

      const running = await query(
        "select 1 from public.import_sessions where status = 'importing' and lease_until > now()",
      );
      if (running.length > 0) {
        throw new AppError(
          "import_in_progress",
          "An import is running. Change mappings when it has finished.",
          409,
        );
      }

      return await work(query, await selectRules(query));
    });
  }
}

function selectRules(query: Query): Promise<VendorRule[]> {
  return query<VendorRule>(
    `select id, match, vendor, category, income_category, tags, ignore
     from public.vendor_rules order by position`,
  );
}

async function insertRules(query: Query, userId: string, rules: RuleInput[]): Promise<void> {
  if (rules.length === 0) return;

  await query(
    `insert into public.vendor_rules
       (user_id, position, match, vendor, category, income_category, tags, ignore)
     select $1::text::uuid,
       (select coalesce(max(position), 0) from public.vendor_rules) + item.number,
       item.value ->> 'match', item.value ->> 'vendor', item.value ->> 'category',
       item.value ->> 'income_category',
       array(select jsonb_array_elements_text(item.value -> 'tags')),
       (item.value ->> 'ignore')::boolean
     from jsonb_array_elements($2::text::jsonb) with ordinality as item (value, number)`,
    [userId, JSON.stringify(rules)],
  );
}

function isSame(existing: VendorRule, rule: RuleInput): boolean {
  return (["vendor", "category", "income_category", "ignore"] as const)
    .every((key) => existing[key] === rule[key]) &&
    existing.tags.length === rule.tags.length &&
    existing.tags.every((tag, index) => tag === rule.tags[index]);
}

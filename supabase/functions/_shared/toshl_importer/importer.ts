import type {
  EntryPayload,
  EntryType,
  Settings,
  ToshlEntry,
  Transaction,
  VendorMapping,
} from "./models.ts";
import { withOwnerTag } from "./settings.ts";
import { addDays, parseIsoDate } from "./support/dates.ts";
import { amountKey } from "./support/decimal.ts";
import { strip } from "./support/text.ts";
import { type ToshlApi, ToshlApiError } from "./toshl_client.ts";
import type { ToshlResolver } from "./toshl_resolver.ts";
import type { VendorMapper } from "./vendor_mapper.ts";

const CONCURRENCY = 4;
const MAX_RATE_LIMIT_RETRIES = 4;
// An existing entry without a currency matches a transaction in any currency.
const ANY_CURRENCY = "*";

export type Outcome = "create" | "skip" | "ignore";

export interface UnmappedVendor {
  normalized: string;
  raw: string;
  rows: { index: number; amount: number; date: string }[];
}

export class UnmappedVendorsError extends Error {
  readonly vendors: UnmappedVendor[];

  constructor(vendors: UnmappedVendor[]) {
    super(`Unmapped vendors found: ${vendors.map((vendor) => vendor.normalized).join(", ")}`);
    this.vendors = vendors;
  }
}

export class MissingCategoriesError extends Error {
  readonly categories: { name: string; type: EntryType }[];

  constructor(categories: { name: string; type: EntryType }[]) {
    const list = categories.map(({ name, type }) => `${name} (${type})`).join(", ");
    super(`Missing Toshl categories: ${list}. Create them in Toshl and try again.`);
    this.categories = categories;
  }
}

export interface IncompleteMapping {
  rule_id: string;
  vendor: string;
  type: EntryType;
}

// A rule has no category for the direction the money went.
export class IncompleteMappingsError extends Error {
  readonly mappings: IncompleteMapping[];

  constructor(mappings: IncompleteMapping[]) {
    super(`Mappings without a category: ${mappings.map(({ vendor, type }) => `${vendor} (${type})`).join(", ")}`);
    this.mappings = mappings;
  }
}

export interface ImportProgress {
  created: number;
  total: number;
}

export interface ImportHistory {
  created: ReadonlySet<number>;
  // Already in Toshl before this import wrote anything.
  matched: ReadonlySet<number>;
  // Sent without a clear answer.
  unconfirmed: ReadonlySet<number>;
  // The vendor tag each of those rows has in Toshl. Its mapping may have another
  // one by now.
  tags: ReadonlyMap<number, string>;
}

const NO_HISTORY: ImportHistory = {
  created: new Set(),
  matched: new Set(),
  unconfirmed: new Set(),
  tags: new Map(),
};

export interface TaggedRow {
  position: number;
  tag: string | undefined;
}

export interface CheckedRows {
  // Already in Toshl, and not saved by this import.
  matched: TaggedRow[];
  // Unconfirmed rows that turned out to be saved.
  confirmed: number[];
  // Unconfirmed rows that were not. They are like any other row again.
  missing: number[];
}

export interface ImportOptions {
  transactions: Transaction[];
  dryRun?: boolean;
  // What earlier passes of the same import know, as positions.
  history?: ImportHistory;
  // Positions the user left out. They still take part in duplicate matching, so
  // leaving out one of two identical rows does not change what happens to the
  // other.
  excluded?: ReadonlySet<number>;
  // Awaited once, after comparing with Toshl and before writing anything.
  onChecked?: (found: CheckedRows) => Promise<void>;
  // Awaited before each group of writes with the rows about to be sent. Throwing
  // stops the import.
  beforeWrite?: (sending: TaggedRow[]) => Promise<void>;
  // Awaited after each group with the rows that now have a clear answer.
  onAnswered?: (answer: { created: number[]; refused: number[] }) => Promise<void>;
  onProgress?: (progress: ImportProgress) => void;
  // When this returns true the pass stops cleanly between groups of writes.
  shouldStop?: () => boolean;
}

export interface ImportResult {
  created: EntryPayload[];
  skipped: Transaction[];
  ignored: Transaction[];
  // One entry per input transaction.
  outcomes: Outcome[];
  // False when `shouldStop` ended the pass before every entry was written.
  done: boolean;
}

interface Entry {
  position: number;
  transaction: Transaction;
  mapping: VendorMapping;
}

type ImporterApi = Pick<ToshlApi, "entries" | "createEntry">;

export class Importer {
  readonly #client: ImporterApi;
  readonly #mapper: VendorMapper;
  readonly #resolver: ToshlResolver;
  readonly #settings: Settings;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    { client, mapper, resolver, settings, sleep }: {
      client: ImporterApi;
      mapper: VendorMapper;
      resolver: ToshlResolver;
      settings: Settings;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.#client = client;
    this.#mapper = mapper;
    this.#resolver = resolver;
    this.#settings = settings;
    this.#sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // Nothing is written unless every vendor is mapped and every category exists.
  async import(options: ImportOptions): Promise<ImportResult> {
    const {
      transactions,
      dryRun = false,
      history = NO_HISTORY,
      excluded = new Set<number>(),
    } = options;
    if (transactions.length === 0) throw new Error("No transactions to import");

    const entries = await this.#preflight(transactions);
    const existing = await this.#client.entries(dateRange(transactions));
    const counts = this.#existingCounts(existing);

    const result: ImportResult = {
      created: [],
      skipped: [],
      ignored: [],
      outcomes: transactions.map(() => "create"),
      done: true,
    };
    const pending: { entry: Entry; probe: EntryPayload }[] = [];

    // Identical rows compete for the same Toshl entries, so those with a known
    // history go first. Otherwise a row that was just saved could lose its entry
    // to an identical one, and be saved again.
    const rank = ({ position }: Entry) =>
      history.created.has(position) ? 0 : history.matched.has(position) ? 1 : history.unconfirmed.has(position) ? 2 : 3;
    const ordered = [...entries].sort((left, right) => rank(left) - rank(right));
    const checked: CheckedRows = { matched: [], confirmed: [], missing: [] };

    for (const entry of ordered) {
      if (entry.mapping.ignore) {
        result.outcomes[entry.position] = "ignore";
        continue;
      }

      const probe = await this.#payload(entry, false);
      const knownTag = history.tags.get(entry.position);
      const keys = [
        ...(knownTag ? entryKeys({ ...probe, tags: [knownTag] }, entry) : []),
        ...entryKeys(probe, entry),
      ];
      const duplicate = keys.find((key) => (counts.get(key) ?? 0) > 0);

      if (duplicate) counts.set(duplicate, counts.get(duplicate)! - 1);

      if (duplicate || rank(entry) < 2) {
        result.outcomes[entry.position] = "skip";
        if (rank(entry) === 2) checked.confirmed.push(entry.position);
        else if (rank(entry) > 0) checked.matched.push({ position: entry.position, tag: knownTag ?? probe.tags[0] });
        continue;
      }

      if (rank(entry) === 2) checked.missing.push(entry.position);
      if (!excluded.has(entry.position)) pending.push({ entry, probe });
    }

    transactions.forEach((transaction, position) => {
      if (excluded.has(position)) return;
      if (result.outcomes[position] === "ignore") result.ignored.push(transaction);
      if (result.outcomes[position] === "skip") result.skipped.push(transaction);
    });

    if (dryRun) {
      result.created = pending.map(({ probe }) => probe);
      return result;
    }

    await options.onChecked?.(checked);

    // Tags first and one at a time, so parallel writes never race to create the
    // same tag.
    const writes: { position: number; payload: EntryPayload }[] = [];
    for (const { entry } of pending) {
      const payload = await this.#payloadInTime(entry, options);
      if (!payload) {
        result.done = false;
        return result;
      }
      writes.push({ position: entry.position, payload });
    }

    await this.#write(writes, result, options);
    return result;
  }

  // Null when the time is up, also while waiting for a rate limit to pass.
  async #payloadInTime(entry: Entry, { shouldStop = () => false }: ImportOptions): Promise<EntryPayload | null> {
    for (let attempt = 1; !shouldStop(); attempt += 1) {
      try {
        return await this.#payload(entry, true);
      } catch (error) {
        if (!isRateLimit(error) || attempt > MAX_RATE_LIMIT_RETRIES) throw error;
        await this.#pause(error, attempt);
      }
    }
    return null;
  }

  #pause(error: ToshlApiError, attempt: number): Promise<void> {
    return this.#sleep(Math.min(error.retryAfter ?? 2 ** attempt, 20) * 1000);
  }

  async #write(
    writes: { position: number; payload: EntryPayload }[],
    result: ImportResult,
    { beforeWrite, onAnswered, onProgress, shouldStop = () => false }: ImportOptions,
  ): Promise<void> {
    let concurrency = CONCURRENCY;
    let rateLimited = 0;
    let queue = writes;

    onProgress?.({ created: 0, total: writes.length });

    while (queue.length > 0) {
      if (shouldStop()) {
        result.done = false;
        return;
      }

      const group = queue.slice(0, concurrency);
      await beforeWrite?.(group.map(({ position, payload }) => ({ position, tag: payload.tags[0] })));
      const settled = await Promise.allSettled(
        group.map(({ payload }) => this.#client.createEntry({ ...payload, desc: "" })),
      );
      const written = group.filter((_, index) => settled[index].status === "fulfilled");
      const errors = settled.flatMap((item) => (item.status === "rejected" ? [item.reason] : []));

      result.created.push(...written.map(({ payload }) => payload));
      // Record the answers before reporting any failure.
      await onAnswered?.({
        created: written.map(({ position }) => position),
        refused: group.flatMap(({ position }, index) => {
          const answer = settled[index];
          return answer.status === "rejected" && isRefusal(answer.reason) ? [position] : [];
        }),
      });
      onProgress?.({ created: result.created.length, total: writes.length });

      const failure = errors.find((error) => !isRateLimit(error));
      // Never retried here: a timed-out write may still have reached Toshl. The
      // next pass reads Toshl again and decides from what it finds.
      if (failure) throw failure;

      queue = [
        ...group.filter((_, index) => settled[index].status === "rejected"),
        ...queue.slice(concurrency),
      ];

      if (errors.length > 0) {
        rateLimited += 1;
        if (rateLimited > MAX_RATE_LIMIT_RETRIES) throw errors[0];
        concurrency = 1;
        await this.#pause(errors[0], rateLimited);
      } else {
        rateLimited = 0;
      }
    }
  }

  async #preflight(transactions: Transaction[]): Promise<Entry[]> {
    const entries = transactions.map((transaction, position) => ({
      position,
      transaction,
      mapping: this.#mapper.call(transaction.vendor),
    }));

    const invalid = entries.find(({ transaction }) =>
      !Number.isFinite(transaction.amount) || transaction.amount === 0 || !parseIsoDate(transaction.date)
    );
    if (invalid) throw new Error(`Invalid amount or date in row ${invalid.position + 1}`);

    const unmapped = entries.filter(({ mapping }) => !mapping.ignore && !mapping.mapped);
    if (unmapped.length > 0) throw new UnmappedVendorsError(groupUnmapped(unmapped));

    await this.#validateCategories(entries);
    return entries;
  }

  async #validateCategories(entries: Entry[]): Promise<void> {
    const required = new Map<string, { name: string; type: EntryType }>();
    const incomplete = new Map<string, IncompleteMapping>();

    for (const { transaction, mapping } of entries) {
      if (mapping.ignore) continue;
      const { category: name, type } = translate(transaction, mapping, this.#settings);

      if (name) {
        required.set(`${type}|${name}`, { name, type });
      } else {
        const rule_id = mapping.rule!.id;
        incomplete.set(`${type}|${rule_id}`, { rule_id, vendor: mapping.vendor, type });
      }
    }

    if (incomplete.size > 0) throw new IncompleteMappingsError([...incomplete.values()]);

    const missing: { name: string; type: EntryType }[] = [];
    for (const category of required.values()) {
      if (!(await this.#resolver.categoryExists(category.name, category.type))) missing.push(category);
    }

    if (missing.length > 0) throw new MissingCategoriesError(missing);
  }

  async #payload({ transaction, mapping }: Entry, create: boolean): Promise<EntryPayload> {
    const { type, category, tags } = translate(transaction, mapping, this.#settings);

    return {
      amount: -transaction.amount,
      date: transaction.date,
      category: await this.#resolver.categoryId(category, type),
      tags: await this.#resolver.tagIds(tags, type, { create }),
      currency: this.#currency(transaction),
      account: this.#settings.toshl_account_id,
    };
  }

  // Foreign entries carry only the code: Toshl then applies the rate of the
  // entry date and stores it.
  #currency(transaction: Transaction): { code: string; rate?: number } {
    const code = entryCurrency(transaction, this.#settings);
    return code === this.#settings.base_currency ? { code, rate: 1 } : { code };
  }

  #existingCounts(entries: ToshlEntry[]): Map<string, number> {
    const counts = new Map<string, number>();
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

    for (const entry of entries) {
      const account = String(entry.account ?? "");
      if (account && account !== this.#settings.toshl_account_id) continue;

      const currency = strip(entry.currency?.code).toUpperCase() || ANY_CURRENCY;

      if (entry.tags?.length) {
        entry.tags.forEach((tag) => add(tagKey(tag, entry.amount, entry.date, currency)));
        continue;
      }

      // Entries made before tags were used are recognised by description.
      const vendor = [entry.desc, entry.description, entry.merchant?.name].find((value) => strip(value));
      if (vendor) add(vendorKey(vendor, entry.amount, entry.date, currency));
    }

    return counts;
  }
}

export interface Translation {
  type: EntryType;
  category: string;
  tags: string[];
}

// How a transaction will look in Toshl. The preview and the import both use
// this, so what is approved is what is written.
export function translate(
  transaction: Transaction,
  mapping: VendorMapping,
  settings: Settings,
): Translation {
  if (transaction.amount > 0) {
    return { type: "expense", category: mapping.category, tags: mapping.tags };
  }

  // A refund from an expense vendor keeps only the vendor tag.
  const refund = !mapping.income_category;
  const tags = refund ? [mapping.tags[0] ?? mapping.vendor] : mapping.tags;

  return {
    type: "income",
    category: refund ? settings.refund_category : mapping.income_category,
    tags: withOwnerTag(settings, tags, transaction.owner),
  };
}

export function entryCurrency(transaction: Transaction, settings: Settings): string {
  return strip(transaction.currency).toUpperCase() || settings.base_currency;
}

// Matching needs the exact date. The margin only guards against Toshl treating
// the ends of the range differently.
export function dateRange(transactions: Transaction[]): { from: string; to: string } {
  const dates = transactions.map((transaction) => parseIsoDate(transaction.date)!).sort();
  return { from: addDays(dates[0], -2), to: addDays(dates.at(-1)!, 2) };
}

function groupUnmapped(entries: Entry[]): UnmappedVendor[] {
  const groups = new Map<string, UnmappedVendor>();

  for (const { transaction, mapping, position } of entries) {
    const group = groups.get(mapping.vendor) ??
      { normalized: mapping.vendor, raw: transaction.vendor, rows: [] };
    group.rows.push({ index: position + 1, amount: transaction.amount, date: transaction.date });
    groups.set(mapping.vendor, group);
  }

  return [...groups.values()];
}

// Only the vendor tag counts. A shared reporting tag such as "market" must not
// make two different shops look like the same purchase.
function entryKeys(payload: EntryPayload, { mapping }: Entry): string[] {
  const { amount, date, tags: [tag] } = payload;

  return [payload.currency.code, ANY_CURRENCY].flatMap((currency) => [
    ...(tag ? [tagKey(tag, amount, date, currency)] : []),
    vendorKey(mapping.vendor, amount, date, currency),
  ]);
}

function tagKey(tag: string, amount: number, date: string, currency: string): string {
  return ["tag", tag, amountKey(amount), currency, date].join("|");
}

function vendorKey(vendor: string, amount: number, date: string, currency: string): string {
  return ["vendor", strip(vendor.toLowerCase()), amountKey(amount), currency, date].join("|");
}

// Toshl answered and did not save the entry. Anything else is unknown: the entry
// may have been saved before the answer was lost.
function isRefusal(error: unknown): boolean {
  return error instanceof ToshlApiError && error.status >= 400 && error.status < 500;
}

function isRateLimit(error: unknown): error is ToshlApiError {
  return error instanceof ToshlApiError && error.status === 429;
}

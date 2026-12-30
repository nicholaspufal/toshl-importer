import {
  entryCurrency,
  Importer,
  type ImportHistory,
  type ImportResult,
  type IncompleteMapping,
  IncompleteMappingsError,
  MissingCategoriesError,
  type TaggedRow,
  translate,
  UnmappedVendorsError,
} from "../toshl_importer/importer.ts";
import type {
  EntryType,
  Settings,
  SourceFile,
  Transaction,
  VendorMapping,
  VendorRule,
} from "../toshl_importer/models.ts";
import { ingest, IngestError } from "../toshl_importer/sources/ingestor.ts";
import { WealthsimpleChequingPartialCsv } from "../toshl_importer/sources/wealthsimple_chequing_partial_csv.ts";
import { parseIsoDate } from "../toshl_importer/support/dates.ts";
import { Decimal, roundMoney } from "../toshl_importer/support/decimal.ts";
import { compareText } from "../toshl_importer/support/text.ts";
import { type ToshlApi, ToshlApiError } from "../toshl_importer/toshl_client.ts";
import { ToshlResolver } from "../toshl_importer/toshl_resolver.ts";
import { VendorMapper } from "../toshl_importer/vendor_mapper.ts";
import { AppError } from "./errors.ts";
import type { MappingStore } from "./mapping_store.ts";
import type { ImportSession, ImportSummary, SessionStore } from "./session_store.ts";
import { missingSettings } from "./settings_input.ts";
import type { SettingsStore } from "./settings_store.ts";
import {
  isFresh,
  loadSnapshot,
  prefetchingClient,
  rateKey,
  snapshotClient,
  type ToshlSnapshot,
} from "./toshl_snapshot.ts";

const STANDARD_TAGS = [
  "coffee",
  "flight",
  "game",
  "health",
  "market",
  "shopping",
  "subscription",
  "taxi",
  "transit",
];

// Functions are stopped after 150 seconds. Stopping well before that leaves
// room for the writes in flight; the browser then asks for the next pass.
const PASS_BUDGET_MS = 90_000;

export type Progress =
  | { type: "step"; message: string }
  | { type: "import"; created: number; total: number };

export type Emit = (progress: Progress) => void;

export interface PreviewTransaction {
  row_index: number;
  kind: EntryType;
  owner: string | null;
  mapping: Omit<VendorRule, "id" | "ignore"> & { rule_id: string } | null;
  date: string;
  raw_vendor: string;
  vendor: string;
  category: string;
  tags: string[];
  amount: number;
  currency: string;
  account_amount: number;
  status: "create" | "skip" | "ignore";
}

type IndexedTransaction = [rowIndex: number, transaction: Transaction];

interface Stores {
  settings: SettingsStore;
  mappings: MappingStore;
  sessions: SessionStore;
}

export class ImportWorkflow {
  readonly #stores: Stores;
  readonly #createClient: (token: string) => ToshlApi;
  readonly #emit: Emit;
  readonly #now: () => number;
  readonly #passBudgetMs: number;

  constructor(
    { stores, createClient, emit, now = Date.now, passBudgetMs = PASS_BUDGET_MS }: {
      stores: Stores;
      createClient: (token: string) => ToshlApi;
      emit: Emit;
      now?: () => number;
      passBudgetMs?: number;
    },
  ) {
    this.#stores = stores;
    this.#createClient = createClient;
    this.#emit = emit;
    this.#now = now;
    this.#passBudgetMs = passBudgetMs;
  }

  async preview(files: SourceFile[]) {
    const { settings, client } = await this.#connect();

    this.#step(`Reading ${files.length} ${files.length === 1 ? "file" : "files"}`);
    const { files: results, transactions } = this.#ingest(files, settings);
    if (transactions.length === 0) {
      throw new AppError("invalid_upload", "No transactions found in the uploaded statements.");
    }

    const distinct = (values: (string | undefined)[]) => [
      ...new Set(values.filter((value) => value !== undefined)),
    ];
    const id = await this.#stores.sessions.create(
      transactions,
      results.map((file) => ({
        name: file.name,
        source: file.adapter.label,
        transactions: file.transactions.length,
        skipped: file.skipped,
        owners: distinct(file.transactions.map((transaction) => transaction.owner)),
        accounts: distinct(file.transactions.map((transaction) => transaction.account)),
        partial: file.adapter === WealthsimpleChequingPartialCsv,
      })),
    );

    return await this.#buildPreview(await this.#stores.sessions.read(id), settings, client);
  }

  // `cutDate` is undefined to keep the current one and null to clear it.
  // `reload` asks Toshl again instead of using what the session remembers.
  async refresh(id: string, { cutDate, reload = false }: { cutDate?: unknown; reload?: boolean } = {}) {
    if (cutDate !== undefined) await this.#stores.sessions.setCutDate(id, normalizeCutDate(cutDate));

    const [session, { settings, client }] = await Promise.all([
      this.#stores.sessions.read(id),
      this.#connect(),
    ]);
    return await this.#buildPreview(
      reload ? { ...session, toshl_snapshot: null } : session,
      settings,
      client,
    );
  }

  // Runs one pass. `done` is false when the time budget ended it early, and the
  // caller should ask again. `fingerprint` comes from the preview the user
  // approved, and nothing is written when it no longer applies.
  async import(id: string, excludedRows: unknown, fingerprint: unknown): Promise<ImportSummary> {
    // The browser may have missed the answer of a pass that finished.
    const finished = await this.#stores.sessions.summary(id);
    if (finished) return finished;

    const { canonical } = await this.#stores.sessions.read(id);
    const excluded = normalizeExcludedRows(excludedRows, canonical.length);
    const startedAt = this.#now();

    this.#step("Validating transactions");
    const session = await this.#stores.sessions.claim(id, excluded);
    try {
      const [{ settings, client }, rules] = await Promise.all([
        this.#connect(),
        this.#stores.mappings.rules(),
      ]);

      if (fingerprint !== await fingerprintOf(session, settings, rules)) {
        throw previewChanged(session, fingerprint);
      }

      const indexed = applyCutDate(session);
      const isExcluded = ([rowIndex]: IndexedTransaction) => excluded.includes(rowIndex);
      const excludedCount = indexed.filter(isExcluded).length;

      if (excludedCount === indexed.length) {
        throw new AppError(
          "no_transactions",
          "No transactions to import. Check the cut date and the excluded transactions.",
        );
      }

      const transactions = indexed.map(([, transaction]) => transaction);
      const positionsWhere = (test: (row: IndexedTransaction) => boolean) =>
        new Set(indexed.flatMap((row, position) => (test(row) ? [position] : [])));
      const rowsAt = (positions: number[]) => positions.map((position) => indexed[position][0]);
      const taggedRowsAt = (rows: TaggedRow[]) => rows.map(({ position, tag }) => ({ row: indexed[position][0], tag }));
      const createdRows = new Set(session.created_rows);
      const unconfirmed = new Set(session.unconfirmed_rows);
      let before = createdRows.size;
      const mapper = new VendorMapper(rules);

      this.#step("Checking Toshl for duplicates");
      const toshl = prefetchingClient(client, transactions);
      const importer = new Importer({
        client: toshl,
        mapper,
        resolver: new ToshlResolver(toshl),
        settings,
      });

      let result: ImportResult;

      try {
        result = await importer.import({
          transactions,
          history: historyOf(session, indexed),
          excluded: positionsWhere(isExcluded),
          onChecked: async (found) => {
            const confirmed = rowsAt(found.confirmed);
            const missing = rowsAt(found.missing);
            await this.#stores.sessions.recordCheck(id, session.lease_id, {
              matched: taggedRowsAt(found.matched),
              confirmed,
              missing,
            });
            confirmed.forEach((row) => createdRows.add(row));
            [...confirmed, ...missing].forEach((row) => unconfirmed.delete(row));
            before = createdRows.size;
          },
          beforeWrite: async (sending) => {
            await this.#stores.sessions.beginWrites(id, session.lease_id, taggedRowsAt(sending));
            rowsAt(sending.map(({ position }) => position)).forEach((row) => unconfirmed.add(row));
          },
          onAnswered: async ({ created, refused }) => {
            const answer = { created: rowsAt(created), refused: rowsAt(refused) };
            await this.#stores.sessions.recordAnswers(id, answer);
            answer.created.forEach((row) => createdRows.add(row));
            [...answer.created, ...answer.refused].forEach((row) => unconfirmed.delete(row));
          },
          onProgress: ({ created, total }) =>
            this.#emit({ type: "import", created: before + created, total: before + total }),
          shouldStop: () => this.#now() - startedAt > this.#passBudgetMs,
        });
      } catch (error) {
        throw importFailure(error, createdRows.size, unconfirmed.size > 0);
      }

      const summary = {
        done: result.done,
        created: createdRows.size,
        // Rows this import created in earlier passes come back as duplicates.
        skipped: indexed.filter((row, position) =>
          result.outcomes[position] === "skip" && !createdRows.has(row[0]) && !isExcluded(row)
        ).length,
        ignored: result.ignored.length,
        excluded: excludedCount,
      };

      if (result.done) await this.#stores.sessions.finish(id, session.lease_id, summary);
      return summary;
    } finally {
      // Does nothing when the import finished or another pass took over.
      await this.#stores.sessions.release(id, session.lease_id);
    }
  }

  async #connect(): Promise<{ settings: Settings; client: ToshlApi }> {
    const { settings, token } = await this.#stores.settings.read();
    const missing = missingSettings(settings, token !== null);

    if (token === null || missing.length > 0) {
      throw new AppError("missing_settings", `Finish your settings first: ${missing.join(", ")}.`, 422, missing);
    }

    return { settings, client: this.#createClient(token) };
  }

  #ingest(files: SourceFile[], settings: Settings) {
    try {
      return ingest(files, settings);
    } catch (error) {
      if (!(error instanceof IngestError)) throw error;
      throw new AppError("invalid_upload", "Some statements could not be read.", 422, error.errors);
    }
  }

  async #buildPreview(session: ImportSession, settings: Settings, client: ToshlApi) {
    const indexed = applyCutDate(session);
    const [rules, snapshot] = await Promise.all([
      this.#stores.mappings.rules(),
      this.#snapshot(session, settings, client),
    ]);
    const mapper = new VendorMapper(rules);
    const transactions = indexed.map(([, transaction]) => transaction);
    const mappings = transactions.map((transaction) => mapper.call(transaction.vendor));
    const unmapped = buildUnmapped(transactions, mappings, settings, snapshot);
    let missingCategories: MissingCategoriesError["categories"] = [];
    let incompleteMappings: IncompleteMapping[] = [];
    let result: ImportResult | null = null;

    if (unmapped.length === 0 && transactions.length > 0) {
      const toshl = snapshotClient(snapshot);

      try {
        result = await new Importer({
          client: toshl,
          mapper,
          resolver: new ToshlResolver(toshl),
          settings,
        }).import({
          transactions,
          dryRun: true,
          history: historyOf(session, indexed),
        });
      } catch (error) {
        if (error instanceof MissingCategoriesError) missingCategories = error.categories;
        else if (error instanceof IncompleteMappingsError) incompleteMappings = error.mappings;
        else throw error;
      }
    }

    const rows = buildTransactions(indexed, mappings, result, settings, snapshot);

    return {
      session_id: session.id,
      fingerprint: await fingerprintOf(session, settings, rules),
      status: transactions.length === 0
        ? "empty"
        : unmapped.length > 0
        ? "needs_mapping"
        : incompleteMappings.length > 0
        ? "incomplete_mappings"
        : missingCategories.length > 0
        ? "missing_categories"
        : "ready",
      files: session.files,
      stats: buildStats(transactions, mappings, rows, session.files.length, settings, snapshot),
      unmapped,
      missing_categories: missingCategories,
      incomplete_mappings: incompleteMappings,
      categories: categoryNames(snapshot, "expense"),
      income_categories: categoryNames(snapshot, "income"),
      tag_suggestions: [...new Set([...rules.flatMap((rule) => rule.tags), ...STANDARD_TAGS])].sort(compareText),
      transactions: rows,
      base_currency: settings.base_currency,
      refund_category: settings.refund_category,
      cut_date: session.cut_date,
      filtered_out: session.canonical.length - indexed.length,
      excluded_rows: session.excluded_rows,
      created_rows: session.created_rows,
    };
  }

  async #snapshot(session: ImportSession, settings: Settings, client: ToshlApi): Promise<ToshlSnapshot> {
    if (isFresh(session.toshl_snapshot, this.#now())) return session.toshl_snapshot;

    // Covers every row, so changing the cut date later needs nothing new.
    const snapshot = await loadSnapshot(client, session.canonical, settings, {
      now: this.#now(),
      onStep: (message) => this.#step(message),
    });
    this.#step("Preparing the preview");
    await this.#stores.sessions.saveSnapshot(session.id, snapshot);
    return snapshot;
  }

  #step(message: string): void {
    this.#emit({ type: "step", message });
  }
}

export type Preview = Awaited<ReturnType<ImportWorkflow["preview"]>>;
export type { ImportSummary };

// Identifies everything on our side that decides what an import writes.
async function fingerprintOf(session: ImportSession, settings: Settings, rules: VendorRule[]): Promise<string> {
  const { toshl_account_id, base_currency, refund_category, owners } = settings;
  const state = JSON.stringify([
    session.id,
    session.cut_date,
    [toshl_account_id, base_currency, refund_category],
    owners.map((owner) => [owner.name, owner.income_tag]),
    rules.map((rule) => [rule.match, rule.vendor, rule.category, rule.income_category, rule.tags, rule.ignore]),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function historyOf(session: ImportSession, indexed: IndexedTransaction[]): ImportHistory {
  const positions = (rows: number[]) =>
    new Set(indexed.flatMap(([rowIndex], position) => (rows.includes(rowIndex) ? [position] : [])));

  return {
    created: positions(session.created_rows),
    matched: positions(session.matched_rows),
    unconfirmed: positions(session.unconfirmed_rows),
    tags: new Map(
      indexed.flatMap(([rowIndex], position) => {
        const tag = session.entry_tags[rowIndex];
        return tag ? [[position, tag]] : [];
      }),
    ),
  };
}

function previewChanged(session: ImportSession, fingerprint: unknown): AppError {
  const saved = describeSaved(session.created_rows.length, session.unconfirmed_rows.length > 0);
  const message = typeof fingerprint !== "string" || !fingerprint
    ? "This page is out of date. Reload it and review the statement again."
    : "Something changed since this preview was made, so the import was stopped. Review it again.";
  return new AppError("preview_changed", `${message} ${saved}`, 409);
}

function describeSaved(created: number, unconfirmed: boolean): string {
  const known = created === 0
    ? ""
    : `${created} ${created === 1 ? "entry is" : "entries are"} already saved and will not be repeated.`;
  if (!unconfirmed) return known || "Nothing was saved.";

  return `${known} Toshl may have saved ${created === 0 ? "some entries" : "a few more"} without confirming it. ` +
    "The next attempt checks before creating anything.";
}

function importFailure(error: unknown, created: number, unconfirmed: boolean): unknown {
  if (error instanceof MissingCategoriesError) {
    return new AppError("missing_categories", error.message, 422, error.categories);
  }
  if (error instanceof UnmappedVendorsError) {
    return new AppError("unmapped_vendors", "Map every vendor before importing.", 422, error.vendors);
  }
  if (error instanceof IncompleteMappingsError) {
    return new AppError("incomplete_mappings", error.message, 422, error.mappings);
  }
  if (!(error instanceof ToshlApiError)) return error;

  return new AppError("toshl_error", `${error.message.replace(/\.$/, "")}. ${describeSaved(created, unconfirmed).trim()}`, 502, {
    created,
  });
}

function normalizeExcludedRows(value: unknown, size: number): number[] {
  if (value === undefined || value === null) return [];

  const valid = Array.isArray(value) &&
    value.every((row) => Number.isInteger(row) && row >= 0 && row < size);
  if (!valid) {
    throw new AppError("invalid_excluded_rows", "excluded_rows must be an array of canonical row indexes.");
  }

  return [...new Set(value as number[])];
}

function normalizeCutDate(value: unknown): string | null {
  if (value === null || value === "") return null;

  return parseIsoDate(value) ?? (() => {
    throw new AppError("invalid_cut_date", "Cut date must be a valid ISO date (YYYY-MM-DD).");
  })();
}

// Row indexes always refer to the full upload, never to a filtered view.
function applyCutDate({ canonical, cut_date }: ImportSession): IndexedTransaction[] {
  return canonical
    .map((transaction, index): IndexedTransaction => [index, transaction])
    .filter(([, transaction]) => !cut_date || transaction.date >= cut_date);
}

function accountAmount(transaction: Transaction, settings: Settings, snapshot: ToshlSnapshot): number {
  if (entryCurrency(transaction, settings) === settings.base_currency) return transaction.amount;

  const rate = Decimal.parse(snapshot.rates[rateKey(transaction, settings)])!;
  return Decimal.parse(transaction.amount)!.divideRounded(rate, 2).toNumber();
}

function kindOf(transaction: Transaction): EntryType {
  return transaction.amount < 0 ? "income" : "expense";
}

function buildUnmapped(
  transactions: Transaction[],
  mappings: VendorMapping[],
  settings: Settings,
  snapshot: ToshlSnapshot,
) {
  const groups = new Map<string, {
    normalized: string;
    raw: string;
    kind: EntryType;
    owner: string | null;
    rows: { date: string; amount: number; currency: string; account_amount: number }[];
  }>();

  transactions.forEach((transaction, index) => {
    const mapping = mappings[index];
    if (mapping.ignore || mapping.mapped) return;

    const group = groups.get(mapping.vendor) ?? {
      normalized: mapping.vendor,
      raw: transaction.vendor,
      kind: kindOf(transaction),
      owner: transaction.owner ?? null,
      rows: [],
    };
    group.rows.push({
      date: transaction.date,
      amount: transaction.amount,
      currency: entryCurrency(transaction, settings),
      account_amount: accountAmount(transaction, settings, snapshot),
    });
    groups.set(mapping.vendor, group);
  });

  return [...groups.values()].sort((left, right) => compareText(left.normalized, right.normalized));
}

function buildTransactions(
  indexed: IndexedTransaction[],
  mappings: VendorMapping[],
  result: ImportResult | null,
  settings: Settings,
  snapshot: ToshlSnapshot,
): PreviewTransaction[] {
  return indexed.flatMap(([row_index, transaction], position) => {
    const mapping = mappings[position];
    if (!mapping.rule) return [];

    const { ignore, rule } = mapping;
    const translation = translate(transaction, mapping, settings);

    return [{
      row_index,
      kind: kindOf(transaction),
      owner: transaction.owner ?? null,
      mapping: ignore ? null : {
        rule_id: rule.id,
        match: rule.match,
        vendor: mapping.vendor,
        category: mapping.category,
        income_category: mapping.income_category,
        tags: mapping.tags,
      },
      date: transaction.date,
      raw_vendor: transaction.vendor,
      vendor: ignore ? "" : mapping.vendor,
      category: ignore ? "" : translation.category,
      tags: ignore ? [] : translation.tags,
      amount: transaction.amount,
      currency: entryCurrency(transaction, settings),
      account_amount: accountAmount(transaction, settings, snapshot),
      status: ignore ? "ignore" : result?.outcomes[position] ?? "create",
    }];
  });
}

function buildStats(
  transactions: Transaction[],
  mappings: VendorMapping[],
  rows: PreviewTransaction[],
  statements: number,
  settings: Settings,
  snapshot: ToshlSnapshot,
) {
  let expenses = 0;
  let refunds = 0;

  transactions.forEach((transaction, index) => {
    if (mappings[index].ignore) return;
    const amount = accountAmount(transaction, settings, snapshot);
    if (amount > 0) expenses += amount;
    else refunds -= amount;
  });

  const count = (status: string) => rows.filter((row) => row.status === status).length;

  return {
    statements,
    transactions: transactions.length,
    expenses: roundMoney(expenses),
    refunds: roundMoney(refunds),
    to_create: count("create"),
    skipped: count("skip"),
    ignored: count("ignore"),
  };
}

function categoryNames(snapshot: ToshlSnapshot, type: EntryType): string[] {
  const names = snapshot.categories.filter((category) => category.type === type).map(({ name }) => name);
  return [...new Set(names.filter(Boolean))].sort(compareText);
}

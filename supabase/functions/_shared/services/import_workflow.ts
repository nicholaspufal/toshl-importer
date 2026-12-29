import {
  entryCurrency,
  Importer,
  type ImportResult,
  MissingCategoriesError,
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
import type { ImportSession, SessionStore } from "./session_store.ts";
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
  // caller should ask again.
  async import(id: string, excludedRows: unknown) {
    const { canonical } = await this.#stores.sessions.read(id);
    const excluded = normalizeExcludedRows(excludedRows, canonical.length);
    const startedAt = this.#now();

    this.#step("Validating transactions");
    const session = await this.#stores.sessions.claim(id, excluded);
    let finished = false;

    try {
      const { settings, client } = await this.#connect();
      const indexed = applyCutDate(session);
      const selected = indexed.filter(([rowIndex]) => !excluded.includes(rowIndex));

      if (selected.length === 0) {
        throw new AppError(
          "no_transactions",
          "No transactions to import. Check the cut date and the excluded transactions.",
        );
      }

      const transactions = selected.map(([, transaction]) => transaction);
      const createdRows = new Set(session.created_rows);
      const before = createdRows.size;
      const mapper = new VendorMapper(await this.#stores.mappings.rules());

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
          alreadyCreated: new Set(
            selected.flatMap(([rowIndex], position) => (createdRows.has(rowIndex) ? [position] : [])),
          ),
          onCreated: async (positions) => {
            const rows = positions.map((position) => selected[position][0]);
            rows.forEach((row) => createdRows.add(row));
            await this.#stores.sessions.recordCreated(id, rows);
          },
          onProgress: ({ created, total }) =>
            this.#emit({ type: "import", created: before + created, total: before + total }),
          shouldStop: () => this.#now() - startedAt > this.#passBudgetMs,
        });
      } catch (error) {
        throw importFailure(error, createdRows.size);
      }

      if (result.done) {
        await this.#stores.sessions.finish(id);
        finished = true;
      }

      return {
        done: result.done,
        created: createdRows.size,
        // Rows written by earlier passes come back as duplicates.
        skipped: result.skipped.length - selected.filter(([row]) => session.created_rows.includes(row)).length,
        ignored: result.ignored.length,
        excluded: indexed.length - selected.length,
      };
    } finally {
      if (!finished) await this.#stores.sessions.release(id);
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
    let result: ImportResult | null = null;

    if (unmapped.length === 0 && transactions.length > 0) {
      const toshl = snapshotClient(snapshot);
      const createdRows = new Set(session.created_rows);

      try {
        result = await new Importer({
          client: toshl,
          mapper,
          resolver: new ToshlResolver(toshl),
          settings,
        }).import({
          transactions,
          dryRun: true,
          alreadyCreated: new Set(
            indexed.flatMap(([rowIndex], position) => (createdRows.has(rowIndex) ? [position] : [])),
          ),
        });
      } catch (error) {
        if (!(error instanceof MissingCategoriesError)) throw error;
        missingCategories = error.categories;
      }
    }

    const rows = buildTransactions(indexed, mappings, result, settings, snapshot);

    return {
      session_id: session.id,
      status: transactions.length === 0
        ? "empty"
        : unmapped.length > 0
        ? "needs_mapping"
        : missingCategories.length > 0
        ? "missing_categories"
        : "ready",
      files: session.files,
      stats: buildStats(transactions, mappings, rows, session.files.length, settings, snapshot),
      unmapped,
      missing_categories: missingCategories,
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
export type ImportSummary = Awaited<ReturnType<ImportWorkflow["import"]>>;

function importFailure(error: unknown, created: number): unknown {
  if (error instanceof MissingCategoriesError) {
    return new AppError("missing_categories", error.message, 422, error.categories);
  }
  if (error instanceof UnmappedVendorsError) {
    return new AppError("unmapped_vendors", "Map every vendor before importing.", 422, error.vendors);
  }
  if (!(error instanceof ToshlApiError)) return error;

  const saved = created === 0
    ? "Nothing was saved."
    : `${created} ${created === 1 ? "entry is" : "entries are"} already saved and will not be repeated.`;
  return new AppError("toshl_error", `${error.message.replace(/\.$/, "")}. ${saved}`, 502, { created });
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

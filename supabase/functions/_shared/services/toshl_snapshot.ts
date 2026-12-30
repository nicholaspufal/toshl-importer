import type { Settings, ToshlCategory, ToshlEntry, ToshlTag, Transaction } from "../toshl_importer/models.ts";
import { dateRange, entryCurrency } from "../toshl_importer/importer.ts";
import type { ToshlApi } from "../toshl_importer/toshl_client.ts";
import { AppError } from "./errors.ts";

const MAX_AGE_MS = 15 * 60 * 1000;
const RATE_CONCURRENCY = 6;

// What the preview needs from Toshl, read once and kept with the session so
// that saving a mapping or changing the cut date does not ask Toshl again.
export interface ToshlSnapshot {
  fetched_at: number;
  categories: ToshlCategory[];
  tags: ToshlTag[];
  entries: ToshlEntry[];
  // "2026-12-02|BRL" to entry-currency units per base-currency unit.
  rates: Record<string, number>;
}

export function isFresh(snapshot: ToshlSnapshot | null, now: number): snapshot is ToshlSnapshot {
  return snapshot !== null && now - snapshot.fetched_at < MAX_AGE_MS;
}

export async function loadSnapshot(
  client: ToshlApi,
  transactions: Transaction[],
  settings: Settings,
  { now, onStep }: { now: number; onStep: (message: string) => void },
): Promise<ToshlSnapshot> {
  onStep("Reading categories, tags and existing entries from Toshl");

  const [categories, tags, entries, rates] = await Promise.all([
    client.categories(),
    client.tags(),
    client.entries(dateRange(transactions)),
    loadRates(client, transactions, settings, onStep),
  ]);

  return {
    fetched_at: now,
    categories: categories.map(({ id, name, type }) => ({ id, name, type })),
    tags: tags.filter((tag) => !tag.deleted).map(({ id, name, type }) => ({ id, name, type })),
    entries: entries
      .filter((entry) => !entry.account || String(entry.account) === settings.toshl_account_id)
      .map((entry) => ({
        amount: entry.amount,
        date: entry.date,
        tags: entry.tags,
        desc: entry.desc || entry.description || entry.merchant?.name,
        account: entry.account,
        currency: entry.currency?.code ? { code: entry.currency.code } : undefined,
      })),
    rates,
  };
}

export function rateKey(transaction: Transaction, settings: Settings): string {
  return `${transaction.date}|${entryCurrency(transaction, settings)}`;
}

async function loadRates(
  client: ToshlApi,
  transactions: Transaction[],
  settings: Settings,
  onStep: (message: string) => void,
): Promise<Record<string, number>> {
  const main = settings.base_currency;
  const keys = [
    ...new Set(
      transactions
        .filter((transaction) => entryCurrency(transaction, settings) !== main)
        .map((transaction) => rateKey(transaction, settings)),
    ),
  ];
  const queue = [...keys];
  const rates: Record<string, number> = {};
  let loaded = 0;

  const worker = async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      const [date, code] = key.split("|");
      const rate = (await client.rates({ main, date, currencies: code }))[code];
      if (!rate) throw new AppError("toshl_error", `Toshl returned no ${code} rate for ${date}.`, 502);

      rates[key] = rate;
      loaded += 1;
      onStep(`Getting exchange rates (${loaded} of ${keys.length})`);
    }
  };

  await Promise.all(Array.from({ length: RATE_CONCURRENCY }, worker));
  return rates;
}

// Serves the preview from a snapshot. It cannot write.
export function snapshotClient(snapshot: ToshlSnapshot) {
  const readOnly = () => Promise.reject(new Error("A preview cannot write to Toshl"));

  return {
    categories: () => Promise.resolve(snapshot.categories),
    tags: () => Promise.resolve(snapshot.tags),
    entries: () => Promise.resolve(snapshot.entries),
    createTag: readOnly,
    createEntry: readOnly,
  };
}

// Starts the three reads an import needs at once. Later reads are live, which
// matters after a tag conflict.
export function prefetchingClient(client: ToshlApi, transactions: Transaction[]) {
  const firstThenLive = <T>(load: () => Promise<T>) => {
    let first: Promise<T> | null = load();
    // Failures surface when the value is used.
    first.catch(() => {});

    return () => {
      const value = first ?? load();
      first = null;
      return value;
    };
  };

  return {
    categories: firstThenLive(() => client.categories()),
    tags: firstThenLive(() => client.tags()),
    entries: firstThenLive(() => client.entries(dateRange(transactions))),
    createTag: client.createTag.bind(client),
    createEntry: client.createEntry.bind(client),
  };
}

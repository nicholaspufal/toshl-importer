import type { EntryPayload, EntryType, ToshlCategory, ToshlEntry, ToshlTag } from "../toshl_importer/models.ts";
import { type ToshlApi, ToshlApiError } from "../toshl_importer/toshl_client.ts";

// Entry-currency units per one unit of the account currency.
const RATES: Record<string, number> = { CAD: 1, BRL: 4, USD: 1.4 };

export interface FakeBehaviour {
  delayMs: number;
  // Fail this many upcoming writes with `failStatus`.
  failWrites: number;
  failStatus: number;
  // Let this many writes through before failing.
  failAfter: number;
}

// An in-memory Toshl for local development and tests. The deployed function
// never imports it.
export class FakeToshlClient implements ToshlApi {
  readonly created: EntryPayload[] = [];
  readonly createdTags: ToshlTag[] = [];
  readonly calls: string[] = [];
  readonly behaviour: FakeBehaviour = { delayMs: 0, failWrites: 0, failStatus: 500, failAfter: 0 };
  #categories: ToshlCategory[];
  #tags: ToshlTag[];
  #entries: ToshlEntry[];

  constructor(
    { categories = [], tags = [], entries = [] }: {
      categories?: ToshlCategory[];
      tags?: ToshlTag[];
      entries?: ToshlEntry[];
    } = {},
  ) {
    this.#categories = [...categories];
    this.#tags = [...tags];
    this.#entries = [...entries];
  }

  async entries(range: { from: string; to: string }): Promise<ToshlEntry[]> {
    await this.#call("entries");
    return this.#entries.filter((entry) => entry.date >= range.from && entry.date <= range.to);
  }

  async categories(): Promise<ToshlCategory[]> {
    await this.#call("categories");
    return [...this.#categories];
  }

  async tags(): Promise<ToshlTag[]> {
    await this.#call("tags");
    return [...this.#tags];
  }

  async rates(query: { main: string; date: string; currencies: string }): Promise<Record<string, number>> {
    await this.#call("rates");
    return Object.fromEntries(
      query.currencies.split(",").flatMap((code) => (RATES[code] ? [[code, RATES[code]]] : [])),
    );
  }

  async createEntry(entry: EntryPayload): Promise<unknown> {
    await this.#call("createEntry");

    if (this.behaviour.failAfter > 0) {
      this.behaviour.failAfter -= 1;
    } else if (this.behaviour.failWrites > 0) {
      this.behaviour.failWrites -= 1;
      const { failStatus } = this.behaviour;
      throw new ToshlApiError(`Toshl returned an error (status ${failStatus})`, failStatus);
    }

    this.created.push(entry);
    this.#entries.push(entry);
    return entry;
  }

  async createTag(name: string, type: EntryType): Promise<ToshlTag | null> {
    await this.#call("createTag");
    const tag = { id: name, name, type, deleted: false };
    this.#tags.push(tag);
    this.createdTags.push(tag);
    return tag;
  }

  async createCategory(name: string, type: EntryType): Promise<ToshlCategory | null> {
    await this.#call("createCategory");
    const category = { id: name, name, type };
    this.#categories.push(category);
    return category;
  }

  async #call(name: string): Promise<void> {
    this.calls.push(name);
    if (this.behaviour.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.behaviour.delayMs));
    }
  }
}

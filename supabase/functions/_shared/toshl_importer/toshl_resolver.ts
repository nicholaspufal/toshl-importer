import type { EntryType, ToshlCategory, ToshlTag } from "./models.ts";
import { asciiEqual, strip } from "./support/text.ts";
import { type ToshlApi, ToshlApiError } from "./toshl_client.ts";

type ResolverApi = Pick<ToshlApi, "categories" | "tags" | "createTag">;

// Turns category and tag names into Toshl IDs, creating tags when needed.
export class ToshlResolver {
  readonly #client: ResolverApi;
  #categories?: Promise<ToshlCategory[]>;
  #tags?: Promise<ToshlTag[]>;

  constructor(client: ResolverApi) {
    this.#client = client;
  }

  async categoryId(name: string, type: EntryType): Promise<string> {
    const category = await this.#findCategory(name, type);
    if (!category) throw new Error(`Toshl category not found: ${name} (${type})`);
    return category.id;
  }

  async categoryExists(name: string, type: EntryType): Promise<boolean> {
    return (await this.#findCategory(name, type)) !== undefined;
  }

  // With `create: false`, unknown tags resolve to a placeholder ID and nothing
  // is written.
  async tagIds(names: string[], type: EntryType, { create = true } = {}): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) ids.push(await this.#tagId(name, type, create));
    return ids;
  }

  async #findCategory(name: string, type: EntryType) {
    this.#categories ??= this.#client.categories();
    return (await this.#categories).find((item) => item?.name === name && item.type === type);
  }

  async #tagId(name: string, type: EntryType, create: boolean): Promise<string> {
    const existing = await this.#findTag(name, type);
    if (existing) return existing.id;
    if (!create) return `new:${type}:${name}`;

    try {
      return await this.#createTag(name, type);
    } catch (error) {
      if (!(error instanceof ToshlApiError) || error.status !== 409) throw error;

      this.#tags = this.#client.tags();
      const found = await this.#findTag(name, type);
      if (found) return found.id;
      if (type !== "income") throw error;

      return await this.#createTag(refundTagName(name), type);
    }
  }

  async #createTag(name: string, type: EntryType): Promise<string> {
    const created = await this.#client.createTag(name, type);

    if (created?.id) {
      (await this.#loadTags()).push({ ...created, name: created.name ?? name, type: created.type ?? type });
      return created.id;
    }

    this.#tags = this.#client.tags();
    const existing = await this.#findTag(name, type);
    if (existing) return existing.id;

    throw new Error(`Toshl created tag ${name} (${type}) but did not return an id`);
  }

  // Toshl refuses an income tag whose name is taken by an expense tag, so those
  // are stored as "Refund - <name>". Looking for both names here is what lets a
  // later import recognise the entry as already created.
  async #findTag(name: string, type: EntryType): Promise<ToshlTag | undefined> {
    const tags = await this.#loadTags();
    const find = (wanted: string) =>
      tags.find((tag) =>
        tag && !tag.deleted && tag.type === type && asciiEqual(strip(tag.name), strip(wanted))
      );

    return find(name) ?? (type === "income" ? find(refundTagName(name)) : undefined);
  }

  #loadTags(): Promise<ToshlTag[]> {
    this.#tags ??= this.#client.tags().then((tags) => [...tags]);
    return this.#tags;
  }
}

function refundTagName(name: string): string {
  return `Refund - ${name}`;
}

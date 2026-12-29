import type { EntryPayload, EntryType, ToshlCategory, ToshlEntry, ToshlTag } from "./models.ts";

const BASE_URL = "https://api.toshl.com";
const PAGE_SIZE = 500;
const TIMEOUT_MS = 20_000;

export interface ToshlApi {
  entries(range: { from: string; to: string }): Promise<ToshlEntry[]>;
  categories(): Promise<ToshlCategory[]>;
  tags(): Promise<ToshlTag[]>;
  rates(query: { main: string; date: string; currencies: string }): Promise<Record<string, number>>;
  createEntry(entry: EntryPayload): Promise<unknown>;
  createTag(name: string, type: EntryType): Promise<ToshlTag | null>;
  createCategory(name: string, type: EntryType): Promise<ToshlCategory | null>;
}

// `status` is 0 when no response arrived. The message is safe to show: it never
// contains request bodies or the token.
export class ToshlApiError extends Error {
  readonly status: number;
  readonly retryAfter: number | null;

  constructor(message: string, status: number, retryAfter: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class ToshlClient implements ToshlApi {
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    this.#token = token;
    // Called unbound: browsers and Deno reject fetch with another receiver.
    this.#fetch = (input, init) => fetchImpl(input, init);
  }

  // No type filter, so both expenses and income take part in duplicate checks.
  entries(range: { from: string; to: string }): Promise<ToshlEntry[]> {
    return this.#pages("/entries", range);
  }

  async categories(): Promise<ToshlCategory[]> {
    return (await this.#request<ToshlCategory[]>("GET", "/categories")) ?? [];
  }

  tags(): Promise<ToshlTag[]> {
    return this.#pages("/tags", { include_deleted: "true" });
  }

  // GET /rates returns one object per requested currency, for example
  // [{"code":"BRL","rate":3.9245177511}], where the rate is entry-currency
  // units per one unit of the main currency.
  async rates(query: { main: string; date: string; currencies: string }) {
    const data = await this.#request<unknown>("GET", `/rates?${new URLSearchParams(query)}`);
    if (data === null) return {};

    const table: Record<string, number> = {};

    for (const entry of Array.isArray(data) ? data : [null]) {
      const code = String(entry?.code ?? "").trim().toUpperCase();
      const rate = Number(entry?.rate ?? NaN);

      if (!code || !Number.isFinite(rate)) {
        throw new ToshlApiError(`Unexpected Toshl rates response for ${query.date}`, 502);
      }

      table[code] = rate;
    }

    return table;
  }

  createEntry(entry: EntryPayload): Promise<unknown> {
    return this.#request("POST", "/entries", entry);
  }

  createTag(name: string, type: EntryType): Promise<ToshlTag | null> {
    return this.#request("POST", "/tags", { name, type });
  }

  createCategory(name: string, type: EntryType): Promise<ToshlCategory | null> {
    return this.#request("POST", "/categories", { name, type });
  }

  // Pages are zero-based, and a short page is the last one.
  async #pages<T>(path: string, params: Record<string, string>): Promise<T[]> {
    const results: T[] = [];

    for (let page = 0; ; page += 1) {
      const query = new URLSearchParams({
        ...params,
        per_page: String(PAGE_SIZE),
        page: String(page),
      });
      const data = (await this.#request<T[]>("GET", `${path}?${query}`)) ?? [];

      results.push(...data);
      if (data.length < PAGE_SIZE) return results;
    }
  }

  // Resolves to null for an empty body, which Toshl returns for some writes.
  async #request<T>(method: string, path: string, body?: unknown): Promise<T | null> {
    let response: Response;
    let text: string;

    try {
      response = await this.#fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      const timedOut = (error as Error).name === "TimeoutError";
      throw new ToshlApiError(timedOut ? "Toshl took too long to answer" : "Could not reach Toshl", 0);
    }

    if (!response.ok) {
      const retryAfter = Number(response.headers.get("retry-after") ?? NaN);
      throw new ToshlApiError(
        describeFailure(response.status, text),
        response.status,
        Number.isFinite(retryAfter) ? retryAfter : null,
      );
    }

    if (!text.trim()) return null;

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ToshlApiError("Toshl returned an unreadable response", 502);
    }
  }
}

function describeFailure(status: number, text: string): string {
  if (status === 401 || status === 403) return "Toshl rejected the API token. Check it in Settings.";

  let description = "";
  try {
    description = String(JSON.parse(text)?.description ?? "").slice(0, 200);
  } catch {
    // Not JSON; the status is enough.
  }

  return `Toshl returned an error (status ${status})${description ? `: ${description}` : ""}`;
}

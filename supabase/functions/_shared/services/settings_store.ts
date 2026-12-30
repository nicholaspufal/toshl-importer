import type { Database } from "../db/database.ts";
import type { Settings } from "../toshl_importer/models.ts";
import { DEFAULT_SETTINGS } from "./settings_input.ts";
import type { TokenCipher } from "./token_cipher.ts";

export class SettingsStore {
  readonly #db: Database;
  readonly #userId: string;
  readonly #cipher: TokenCipher;

  constructor(db: Database, userId: string, cipher: TokenCipher) {
    this.#db = db;
    this.#userId = userId;
    this.#cipher = cipher;
  }

  // `token` is null when none is saved, or when it cannot be decrypted here.
  async read(): Promise<{ settings: Settings; token: string | null }> {
    const [row] = await this.#db.asUser(this.#userId, (query) =>
      query<Settings & { toshl_token_encrypted: string | null }>(
        `select toshl_token_encrypted, toshl_account_id, base_currency, refund_category,
           salary_minimum::float8 as salary_minimum, owners
         from public.settings`,
      ));

    if (!row) return { settings: DEFAULT_SETTINGS, token: null };

    const { toshl_token_encrypted, ...settings } = row;
    return {
      settings,
      token: toshl_token_encrypted ? await this.#cipher.decrypt(toshl_token_encrypted) : null,
    };
  }

  // An empty token keeps the saved one.
  async save(settings: Settings, token = ""): Promise<void> {
    const encrypted = token ? await this.#cipher.encrypt(token) : null;

    await this.#db.asUser(this.#userId, async (query) => {
      // What an unfinished import found in one account says nothing about
      // another.
      await query(
        `update public.import_sessions set matched_rows = '{}'
         where not exists (select 1 from public.settings where toshl_account_id = $1)`,
        [settings.toshl_account_id],
      );
      await query(
        `insert into public.settings as current
           (user_id, toshl_token_encrypted, toshl_account_id, base_currency, refund_category, salary_minimum, owners)
         values ($1, $2, $3, $4, $5, $6::text::numeric, $7::text::jsonb)
         on conflict (user_id) do update set
           toshl_token_encrypted = coalesce(excluded.toshl_token_encrypted, current.toshl_token_encrypted),
           toshl_account_id = excluded.toshl_account_id,
           base_currency = excluded.base_currency,
           refund_category = excluded.refund_category,
           salary_minimum = excluded.salary_minimum,
           owners = excluded.owners,
           updated_at = now()`,
        [
          this.#userId,
          encrypted,
          settings.toshl_account_id,
          settings.base_currency,
          settings.refund_category,
          String(settings.salary_minimum),
          JSON.stringify(settings.owners),
        ],
      );
      // What was read from Toshl may belong to another account now.
      await query("update public.import_sessions set toshl_snapshot = null where toshl_snapshot is not null");
    });
  }
}

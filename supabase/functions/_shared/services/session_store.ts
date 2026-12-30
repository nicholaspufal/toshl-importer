import { type Database, INT_ARRAY, isUniqueViolation, type Query } from "../db/database.ts";
import type { SkippedRow, Transaction } from "../toshl_importer/models.ts";
import { AppError } from "./errors.ts";
import type { ToshlSnapshot } from "./toshl_snapshot.ts";

// Longer than a function can live, so a lease never expires under a running pass.
const LEASE_SECONDS = 170;
const TTL_HOURS = 24;

export interface SessionFile {
  name: string;
  source: string;
  transactions: number;
  skipped: SkippedRow[];
  owners: string[];
  accounts: string[];
  partial: boolean;
}

export interface ImportSession {
  id: string;
  canonical: Transaction[];
  files: SessionFile[];
  cut_date: string | null;
  excluded_rows: number[];
  created_rows: number[];
  toshl_snapshot: ToshlSnapshot | null;
}

export interface ImportSummary {
  done: boolean;
  created: number;
  skipped: number;
  ignored: number;
  excluded: number;
}

const COLUMNS = `id, canonical, files, cut_date::text as cut_date, excluded_rows, created_rows, toshl_snapshot`;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class SessionStore {
  readonly #db: Database;
  readonly #userId: string;

  constructor(db: Database, userId: string) {
    this.#db = db;
    this.#userId = userId;
  }

  create(canonical: Transaction[], files: SessionFile[]): Promise<string> {
    return this.#db.asUser(this.#userId, async (query) => {
      await deleteExpiredSessions(query);
      const [row] = await query<{ id: string }>(
        `insert into public.import_sessions (user_id, canonical, files)
         values ($1::text::uuid, $2::text::jsonb, $3::text::jsonb) returning id`,
        [this.#userId, JSON.stringify(canonical), JSON.stringify(files)],
      );
      return row.id;
    });
  }

  async read(id: string): Promise<ImportSession> {
    const [row] = await this.#query<ImportSession>(
      `select ${COLUMNS} from public.import_sessions
       where id = $1::text::uuid and status <> 'done'
         and created_at > now() - make_interval(hours => ${TTL_HOURS})`,
      id,
    );
    return row ?? notFound();
  }

  async setCutDate(id: string, cutDate: string | null): Promise<void> {
    const rows = await this.#query(
      `update public.import_sessions set cut_date = $2::text::date
       where id = $1::text::uuid and (status = 'open' or (status = 'importing' and lease_until < now()))
       returning id`,
      id,
      cutDate,
    );
    if (rows.length > 0) return;

    await this.read(id);
    inProgress();
  }

  async saveSnapshot(id: string, snapshot: ToshlSnapshot): Promise<void> {
    await this.#query(
      "update public.import_sessions set toshl_snapshot = $2::text::jsonb where id = $1::text::uuid",
      id,
      JSON.stringify(snapshot),
    );
  }

  // Takes the only import slot. Two clicks, two tabs or two sessions cannot
  // both get it. A slot left behind by a crash frees itself with its lease.
  async claim(id: string, excludedRows: number[]): Promise<ImportSession & { lease_id: string }> {
    await this.read(id);

    try {
      return await this.#db.asUser(this.#userId, async (query) => {
        await query(
          "update public.import_sessions set status = 'open' where status = 'importing' and lease_until < now()",
        );
        const [row] = await query<ImportSession & { lease_id: string }>(
          `update public.import_sessions
           set status = 'importing', lease_id = gen_random_uuid(),
             lease_until = now() + make_interval(secs => ${LEASE_SECONDS}),
             excluded_rows = ${INT_ARRAY("$2")}
           where id = $1::text::uuid and status = 'open'
           returning ${COLUMNS}, lease_id`,
          [id, JSON.stringify(excludedRows)],
        );
        return row ?? inProgress();
      });
    } catch (error) {
      if (isUniqueViolation(error)) inProgress();
      throw error;
    }
  }

  // Extends the lease, or fails when another pass has taken over.
  async renew(id: string, leaseId: string): Promise<void> {
    const rows = await this.#query(
      `update public.import_sessions set lease_until = now() + make_interval(secs => ${LEASE_SECONDS})
       where id = $1::text::uuid and lease_id = $2::text::uuid and status = 'importing' returning id`,
      id,
      leaseId,
    );
    if (rows.length === 0) inProgress();
  }

  // Not tied to the lease: a saved entry is a fact, whoever saved it.
  async recordCreated(id: string, rows: number[]): Promise<void> {
    await this.#query(
      `update public.import_sessions set created_rows = created_rows || ${INT_ARRAY("$2")}
       where id = $1::text::uuid`,
      id,
      JSON.stringify(rows),
    );
  }

  // The preview must be read again after a pass, because Toshl has changed.
  async release(id: string, leaseId: string, { uncertain }: { uncertain: boolean }): Promise<void> {
    await this.#query(
      `update public.import_sessions
       set status = 'open', lease_until = null, toshl_snapshot = null, uncertain = uncertain or $3::text::boolean
       where id = $1::text::uuid and lease_id = $2::text::uuid and status = 'importing'`,
      id,
      leaseId,
      String(uncertain),
    );
  }

  async finish(id: string, leaseId: string, summary: ImportSummary): Promise<void> {
    await this.#query(
      `update public.import_sessions
       set status = 'done', lease_until = null, canonical = null, files = '[]', toshl_snapshot = null,
         summary = $3::text::jsonb
       where id = $1::text::uuid and lease_id = $2::text::uuid`,
      id,
      leaseId,
      JSON.stringify(summary),
    );
  }

  // The result of an import that already finished.
  async summary(id: string): Promise<ImportSummary | null> {
    const [row] = await this.#query<{ summary: ImportSummary | null }>(
      "select summary from public.import_sessions where id = $1::text::uuid and status = 'done'",
      id,
    );
    return row?.summary ?? null;
  }

  // The latest import that saved, or may have saved, some entries but not all.
  async interrupted(): Promise<{ session_id: string; created: number } | null> {
    const [row] = await this.#db.asUser(this.#userId, (query) =>
      query<{ session_id: string; created: number }>(
        `select id as session_id, cardinality(created_rows) as created from public.import_sessions
         where status <> 'done' and (cardinality(created_rows) > 0 or uncertain or status = 'importing')
           and created_at > now() - make_interval(hours => ${TTL_HOURS})
         order by created_at desc limit 1`,
      ));
    return row ?? null;
  }

  #query<Row = { id: string }>(text: string, id: string, ...params: unknown[]): Promise<Row[]> {
    if (!UUID.test(id)) notFound();
    return this.#db.asUser(this.#userId, (query) => query<Row>(text, [id, ...params]));
  }
}

export async function deleteExpiredSessions(query: Query): Promise<void> {
  await query(
    `delete from public.import_sessions
     where created_at < now() - make_interval(hours => ${TTL_HOURS})
       and (status <> 'importing' or lease_until < now())`,
  );
}

function notFound(): never {
  throw new AppError("session_not_found", "Import session not found or expired", 404);
}

function inProgress(): never {
  throw new AppError(
    "import_in_progress",
    "An import is already running. Wait for it to finish, then try again.",
    409,
  );
}

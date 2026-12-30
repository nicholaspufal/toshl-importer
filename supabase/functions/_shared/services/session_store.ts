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
  matched_rows: number[];
  unconfirmed_rows: number[];
  entry_tags: Record<string, string>;
  toshl_snapshot: ToshlSnapshot | null;
}

export interface TaggedRow {
  row: number;
  tag?: string;
}

export interface ImportSummary {
  done: boolean;
  created: number;
  skipped: number;
  ignored: number;
  excluded: number;
}

const COLUMNS = `id, canonical, files, cut_date::text as cut_date, excluded_rows, created_rows, matched_rows,
  unconfirmed_rows, entry_tags, toshl_snapshot`;
const UNION = (left: string, right: string) =>
  `array(select unnest(${left}) union select unnest(${right}) order by 1)`;
const EXCEPT = (left: string, right: string) =>
  `array(select unnest(${left}) except select unnest(${right}) order by 1)`;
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
    if (row) return row;

    // The browser may have missed the answer of an import that finished.
    const summary = await this.summary(id);
    if (summary) throw new AppError("import_finished", "This import has already finished.", 409, summary);
    return notFound();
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

  // Notes which rows are about to be sent and extends the lease. Fails when
  // another pass has taken over.
  async beginWrites(id: string, leaseId: string, sending: TaggedRow[]): Promise<void> {
    const rows = await this.#query(
      `update public.import_sessions
       set lease_until = now() + make_interval(secs => ${LEASE_SECONDS}),
         unconfirmed_rows = ${UNION("unconfirmed_rows", INT_ARRAY("$3"))},
         -- Toshl is about to change, even if this pass never gets to say so.
         toshl_snapshot = null,
         entry_tags = entry_tags || $4::text::jsonb
       where id = $1::text::uuid and lease_id = $2::text::uuid and status = 'importing' returning id`,
      id,
      leaseId,
      rowsOf(sending),
      tagsOf(sending),
    );
    if (rows.length === 0) inProgress();
  }

  // Keeps what a comparison with Toshl found out. After it, no row is
  // unconfirmed any more.
  async recordCheck(
    id: string,
    leaseId: string,
    { matched, confirmed, missing }: { matched: TaggedRow[]; confirmed: number[]; missing: number[] },
  ): Promise<void> {
    if (matched.length + confirmed.length + missing.length === 0) return;

    const rows = await this.#query(
      `update public.import_sessions
       set matched_rows = ${UNION("matched_rows", INT_ARRAY("$3"))},
         -- A row keeps the first tag it was found with.
         entry_tags = $4::text::jsonb || entry_tags,
         created_rows = ${UNION("created_rows", INT_ARRAY("$5"))},
         unconfirmed_rows = ${EXCEPT("unconfirmed_rows", INT_ARRAY("$6"))}
       where id = $1::text::uuid and lease_id = $2::text::uuid and status = 'importing' returning id`,
      id,
      leaseId,
      rowsOf(matched),
      tagsOf(matched),
      JSON.stringify(confirmed),
      JSON.stringify([...confirmed, ...missing]),
    );
    if (rows.length === 0) inProgress();
  }

  // Not tied to the lease: a saved entry is a fact, whoever saved it.
  async recordAnswers(id: string, { created, refused }: { created: number[]; refused: number[] }): Promise<void> {
    if (created.length + refused.length === 0) return;

    await this.#query(
      `update public.import_sessions
       set created_rows = ${UNION("created_rows", INT_ARRAY("$2"))},
         unconfirmed_rows = ${EXCEPT("unconfirmed_rows", INT_ARRAY("$3"))}
       where id = $1::text::uuid`,
      id,
      JSON.stringify(created),
      JSON.stringify([...created, ...refused]),
    );
  }

  // The preview must be read again after a pass, because Toshl has changed.
  async release(id: string, leaseId: string): Promise<void> {
    await this.#query(
      `update public.import_sessions
       set status = 'open', lease_until = null, toshl_snapshot = null
       where id = $1::text::uuid and lease_id = $2::text::uuid and status = 'importing'`,
      id,
      leaseId,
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
         where status <> 'done' and cardinality(created_rows || unconfirmed_rows) > 0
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

function rowsOf(tagged: TaggedRow[]): string {
  return JSON.stringify(tagged.map(({ row }) => row));
}

function tagsOf(tagged: TaggedRow[]): string {
  return JSON.stringify(Object.fromEntries(tagged.map(({ row, tag }) => [row, tag])));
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

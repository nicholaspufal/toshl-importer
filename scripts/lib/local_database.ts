import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { becomeUser, type Database, type Query } from "../../supabase/functions/_shared/db/database.ts";

// The one account in a local database.
export const LOCAL_USER = { id: "00000000-0000-4000-8000-000000000001", email: "dev@example.com" };

const MIGRATIONS = new URL("../../supabase/migrations/", import.meta.url);

// The parts of Supabase that the migrations rely on.
const SUPABASE_BASE = `
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create table auth.users (id uuid primary key, email text not null unique);
  create function auth.uid() returns uuid language sql stable as
    $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
  grant usage on schema auth, public to anon, authenticated;
  create schema local;
  create table local.migrations (name text primary key);
`;

// Real Postgres inside this process: no Docker, no network. Without a
// directory, everything stays in memory.
export async function openLocalDatabase(directory?: string): Promise<Database> {
  const unlock = directory ? lock(directory) : () => {};
  const pg = await startPostgres(directory);

  const transaction = <T>(work: (query: Query) => Promise<T>): Promise<T> =>
    pg.transaction((tx) =>
      work(async <Row>(text: string, params: unknown[] = []) => (await tx.query<Row>(text, params)).rows)
    ) as Promise<T>;

  return {
    asAdmin: transaction,
    asUser: (userId, work) =>
      transaction(async (query) => {
        await becomeUser(query, userId);
        return await work(query);
      }),
    close: async () => {
      await pg.close();
      unlock();
    },
  };
}

// Starts Postgres with the current schema and the local account.
export async function startPostgres(directory?: string): Promise<PGlite> {
  const pg = await PGlite.create(directory);

  const { rows } = await pg.query("select 1 from pg_namespace where nspname = 'local'");
  if (rows.length === 0) {
    await pg.exec(SUPABASE_BASE);
    await pg.query("insert into auth.users (id, email) values ($1, $2)", [LOCAL_USER.id, LOCAL_USER.email]);
  }

  for (const name of readdirSync(MIGRATIONS).filter((entry) => entry.endsWith(".sql")).sort()) {
    const applied = await pg.query("select 1 from local.migrations where name = $1", [name]);
    if (applied.rows.length > 0) continue;

    await pg.transaction(async (tx) => {
      await tx.exec(readFileSync(new URL(name, MIGRATIONS), "utf8"));
      await tx.query("insert into local.migrations (name) values ($1)", [name]);
    });
  }

  return pg;
}

// Two processes writing to the same directory would corrupt it.
function lock(directory: string): () => void {
  const path = `${directory}.lock`;
  mkdirSync(dirname(path), { recursive: true });

  if (existsSync(path) && isRunning(Number(readFileSync(path, "utf8")))) {
    throw new Error("The local database is in use. Stop `yarn dev` and try again.");
  }

  writeFileSync(path, String(process.pid));
  return () => rmSync(path, { force: true });
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

import type { Database } from "../../supabase/functions/_shared/db/database.ts";

// Import sessions are left out on purpose: they hold bank transactions and
// expire within a day.
const TABLES = ["settings", "vendor_rules"] as const;

export interface Dump {
  version: 1;
  created_at: string;
  tables: Record<(typeof TABLES)[number], Record<string, unknown>[]>;
}

// Whole rows, so new columns are included without changing this file. The Toshl
// token stays encrypted.
export async function dumpTables(db: Database, userId: string): Promise<Dump> {
  const tables = {} as Dump["tables"];

  await db.asUser(userId, async (query) => {
    for (const table of TABLES) {
      const rows = await query<{ row: Record<string, unknown> }>(
        `select to_jsonb(item) as row from public.${table} as item`,
      );
      tables[table] = rows.map(({ row }) => row);
    }
  });

  return { version: 1, created_at: new Date().toISOString(), tables };
}

// Replaces this user's rows with the ones in the dump.
export async function restoreTables(db: Database, userId: string, dump: Dump): Promise<void> {
  if (dump?.version !== 1 || TABLES.some((table) => !Array.isArray(dump.tables?.[table]))) {
    throw new Error("This file is not a dump made by `yarn db:dump`.");
  }

  await db.asUser(userId, async (query) => {
    for (const table of TABLES) {
      const rows = dump.tables[table].map((row) => ({ ...row, user_id: userId }));
      await query(`delete from public.${table}`);
      if (rows.length === 0) continue;

      // Only the columns in the dump, so that columns added since then keep
      // their defaults.
      const names = Object.keys(rows[0]);
      if (!names.every((name) => /^[a-z_]+$/.test(name))) throw new Error("The dump has an invalid column name.");
      const columns = names.join(", ");
      await query(
        `insert into public.${table} (${columns})
         select ${columns} from jsonb_populate_recordset(null::public.${table}, $1::text::jsonb)`,
        [JSON.stringify(rows)],
      );
    }
    await query("delete from public.import_sessions");
  });
}

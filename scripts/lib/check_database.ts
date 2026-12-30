import { type Database, isUniqueViolation, type Query } from "../../supabase/functions/_shared/db/database.ts";

const TABLES = ["settings", "vendor_rules", "import_sessions"];
const STRANGER = "00000000-0000-4000-8000-00000000dead";

export interface Check {
  name: string;
  passed: boolean;
}

export async function describeDatabase(db: Database): Promise<{ version: string; migrated: boolean }> {
  const [row] = await db.asAdmin((query) =>
    query<{ version: string; migrated: boolean }>(
      `select current_setting('server_version') as version,
         to_regclass('public.import_sessions') is not null as migrated`,
    )
  );
  return row;
}

// Checks that access rules and the import lock really work on this database.
// Every check runs in a transaction that is rolled back.
export async function checkDatabase(db: Database, userId: string): Promise<Check[]> {
  const checks: Check[] = [];
  const check = async (name: string, run: () => Promise<boolean>) => {
    checks.push({ name, passed: await run() });
  };

  await check("every table has row-level security", async () => {
    const rows = await db.asAdmin((query) =>
      query(
        `select 1 from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
           and relname in (select jsonb_array_elements_text($1::text::jsonb))`,
        [JSON.stringify(TABLES)],
      )
    );
    return rows.length === TABLES.length;
  });

  await check("visitors who are not signed in are refused", async () => {
    for (const table of TABLES) {
      const code = await failureCode(db.asAdmin(async (query) => {
        await query("select set_config('role', 'anon', true)");
        await query(`select 1 from public.${table}`);
      }));
      if (code !== "42501") return false;
    }
    return true;
  });

  await check("you can use your own rows", () =>
    rolledBack((work) => db.asUser(userId, work), async (query) => {
      await insertSession(query, userId, "open");
      return (await query("select 1 from public.import_sessions")).length > 0;
    }));

  await check("another account sees none of your rows", () =>
    rolledBack(db.asAdmin, async (query) => {
      await insertSession(query, userId, "open");
      await query("select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: STRANGER }),
      ]);
      for (const table of TABLES) {
        if ((await query(`select 1 from public.${table}`)).length > 0) return false;
      }
      return true;
    }));

  await check("two imports cannot run at once", async () => {
    try {
      await rolledBack((work) => db.asUser(userId, work), async (query) => {
        await insertSession(query, userId, "importing");
        await insertSession(query, userId, "importing");
        return true;
      });
      return false;
    } catch (error) {
      if (isUniqueViolation(error)) return true;
      throw error;
    }
  });

  return checks;
}

async function insertSession(query: Query, userId: string, status: string): Promise<void> {
  await query(
    `insert into public.import_sessions (user_id, canonical, files, status)
     values ($1::text::uuid, '[]', '[]', $2)`,
    [userId, status],
  );
}

class Rollback extends Error {}

// Throwing is what makes the driver roll the transaction back.
async function rolledBack(
  transaction: (work: (query: Query) => Promise<never>) => Promise<unknown>,
  work: (query: Query) => Promise<boolean>,
): Promise<boolean> {
  let result = false;

  try {
    await transaction(async (query) => {
      result = await work(query);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }

  return result;
}

async function failureCode(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

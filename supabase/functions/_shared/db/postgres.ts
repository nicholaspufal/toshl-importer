import postgres from "postgres";
import { becomeUser, type Database, type Query } from "./database.ts";

export function connectPostgres(url: string, { ssl = "require" }: { ssl?: "require" | "prefer" | false } = {}): Database {
  const sql = postgres(url, { ssl, max: 3, idle_timeout: 20, connect_timeout: 15, prepare: false });

  const transaction = <T>(work: (query: Query) => Promise<T>): Promise<T> =>
    sql.begin((tx) =>
      work(async <Row>(text: string, params: unknown[] = []) =>
        [...await tx.unsafe(text, params as never[])] as Row[]
      )
    ) as Promise<T>;

  return {
    asAdmin: transaction,
    asUser: (userId, work) =>
      transaction(async (query) => {
        await becomeUser(query, userId);
        return await work(query);
      }),
    close: () => sql.end({ timeout: 5 }),
  };
}

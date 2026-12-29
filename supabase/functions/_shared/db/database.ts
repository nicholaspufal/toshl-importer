export type Query = <Row = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<Row[]>;

// Everything the app needs from Postgres. Supabase and the local PGlite
// database both implement it, so local runs and tests use the real SQL.
export interface Database {
  // Runs as this user in one transaction, with row-level security applied.
  asUser<T>(userId: string, work: (query: Query) => Promise<T>): Promise<T>;
  // Runs with full access, for scripts and health checks.
  asAdmin<T>(work: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function becomeUser(query: Query, userId: string): Promise<void> {
  await query("select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: userId, role: "authenticated" }),
  ]);
}

// Lists travel as JSON because the drivers encode Postgres arrays differently.
export const TEXT_ARRAY = (param: string) =>
  `array(select jsonb_array_elements_text(${param}::text::jsonb))`;
export const INT_ARRAY = (param: string) =>
  `array(select jsonb_array_elements_text(${param}::text::jsonb)::integer)`;

export function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "23505";
}

import { AppError } from "./services/errors.ts";

const CACHE_MS = 60_000;

// Resolves a request to a user ID, or fails.
export type Authenticate = (request: Request) => Promise<string>;

// Asks Supabase Auth who the access token belongs to, then lets in only the
// owner. This holds even if signups are ever switched on by mistake.
export function supabaseAuth(
  { url, publishableKey, ownerEmail, fetchImpl = fetch }: {
    url: string;
    publishableKey: string;
    ownerEmail: string;
    fetchImpl?: typeof fetch;
  },
): Authenticate {
  const owner = ownerEmail.trim().toLowerCase();
  if (!owner) throw new Error("OWNER_EMAIL is not set");

  const cache = new Map<string, { userId: string; expires: number }>();

  return async (request) => {
    const authorization = request.headers.get("authorization") ?? "";
    if (!/^Bearer \S+$/i.test(authorization)) signIn();

    const cached = cache.get(authorization);
    if (cached && cached.expires > Date.now()) return cached.userId;
    cache.clear();

    const response = await fetchImpl(`${url}/auth/v1/user`, {
      headers: { apikey: publishableKey, authorization },
      signal: AbortSignal.timeout(10_000),
    });

    if (response.status >= 500 || response.status === 429) {
      throw new AppError("auth_unavailable", "Sign-in is unavailable. Try again shortly.", 503);
    }
    if (!response.ok) signIn();

    const user = await response.json();
    if (String(user.email ?? "").toLowerCase() !== owner || !user.email_confirmed_at) {
      throw new AppError("not_allowed", "This account cannot use this importer.", 403);
    }

    cache.set(authorization, { userId: user.id, expires: Date.now() + CACHE_MS });
    return user.id;
  };
}

function signIn(): never {
  throw new AppError("unauthorized", "Sign in to continue.", 401);
}

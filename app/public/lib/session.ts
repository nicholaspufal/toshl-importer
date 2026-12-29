// Set at build time from SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY. Both are
// public values.
declare const __SUPABASE_URL__: string;
declare const __SUPABASE_PUBLISHABLE_KEY__: string;

export const SUPABASE_URL = __SUPABASE_URL__;
export const PUBLISHABLE_KEY = __SUPABASE_PUBLISHABLE_KEY__;

const STORAGE_KEY = "toshl-importer-session";
const REFRESH_MARGIN_MS = 60_000;

interface Session {
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

export class SignedOutError extends Error {
  constructor(message = "Sign in to continue.") {
    super(message);
  }
}

let refreshing: Promise<string> | null = null;

export async function signIn(email: string, password: string): Promise<void> {
  store(await requestToken("password", { email, password }));
}

export async function signOut(): Promise<void> {
  const session = load();
  localStorage.removeItem(STORAGE_KEY);
  if (!session) return;

  await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, authorization: `Bearer ${session.access_token}` },
  }).catch(() => {});
}

export function forgetSession(): void {
  localStorage.removeItem(STORAGE_KEY);
}

// A valid access token, renewed shortly before it expires.
export async function accessToken(): Promise<string> {
  const session = load();
  if (!session) throw new SignedOutError();
  if (session.expires_at - Date.now() > REFRESH_MARGIN_MS) return session.access_token;

  // Refresh tokens work once, so parallel requests share one renewal.
  refreshing ??= requestToken("refresh_token", { refresh_token: session.refresh_token })
    .then((renewed) => {
      store(renewed);
      return renewed.access_token;
    })
    .finally(() => {
      refreshing = null;
    });

  return await refreshing;
}

async function requestToken(grant: string, body: Record<string, string>): Promise<Session> {
  let response: Response;

  try {
    response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=${grant}`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again.");
  }

  if (response.status === 429) throw new Error("Too many attempts. Wait a minute and try again.");
  if (response.status >= 500) throw new Error("Sign-in is unavailable. Try again shortly.");
  if (!response.ok) {
    if (grant === "password") throw new Error("Wrong email or password.");
    forgetSession();
    throw new SignedOutError("Your session ended. Sign in again.");
  }

  const token = await response.json();
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: Date.now() + token.expires_in * 1000,
  };
}

function store(session: Session): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

function load(): Session | null {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
  } catch {
    return null;
  }
}

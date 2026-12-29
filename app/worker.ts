// Serves the web app from dist/ and keeps the free Supabase project awake.
// Static files are handled by Cloudflare before this code runs.
interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  SUPABASE_URL: string;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.ASSETS.fetch(request);
  },

  // The health check runs one small query, which counts as database activity.
  async scheduled(_event: unknown, env: Env): Promise<void> {
    const response = await fetch(`${env.SUPABASE_URL}/functions/v1/api/health`);
    if (!response.ok) throw new Error(`Health check failed with status ${response.status}`);
  },
};

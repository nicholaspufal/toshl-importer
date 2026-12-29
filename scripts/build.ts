import { buildWeb } from "./lib/build_web.ts";
import { loadEnv, requireEnv } from "./lib/env.ts";

loadEnv(".env.production");
await buildWeb({
  outdir: "dist",
  supabaseUrl: requireEnv("SUPABASE_URL").replace(/\/$/, ""),
  publishableKey: requireEnv("SUPABASE_PUBLISHABLE_KEY"),
});
console.log("Built dist/");

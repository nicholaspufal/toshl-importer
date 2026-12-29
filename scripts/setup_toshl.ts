// Creates the income category used for refunds, if Toshl does not have it yet.
// This writes to your real Toshl account.
//
//   yarn toshl:setup [--production]
import { ToshlClient } from "../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { run, withTarget } from "./lib/target.ts";

await run(() =>
  withTarget(process.argv.includes("--production"), async ({ settings }) => {
    const { settings: { refund_category: name }, token } = await settings.read();
    if (!token) throw new Error("Save your Toshl API token first, in Settings or with `yarn config:import`.");

    const client = new ToshlClient(token);
    const existing = (await client.categories()).filter((category) => category.name === name);

    if (existing.some((category) => category.type === "income")) {
      console.log(`The income category "${name}" already exists.`);
    } else if (existing.length > 0) {
      throw new Error(`"${name}" exists as an expense category. Rename it, or choose another refund category in Settings.`);
    } else {
      await client.createCategory(name, "income");
      console.log(`Created the income category "${name}".`);
    }
  })
);

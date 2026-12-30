// Checks the hosted database without changing it.
//
//   yarn db:check
import { checkDatabase, describeDatabase } from "./lib/check_database.ts";
import { run, withTarget } from "./lib/target.ts";

await run(() =>
  withTarget(true, async ({ db, userId }) => {
    const { version, migrated } = await describeDatabase(db);
    console.log(`ok    connected to Postgres ${version}`);
    console.log("ok    OWNER_EMAIL has an account");

    if (!migrated) {
      console.log("The tables do not exist yet. Run `yarn deploy`, then this check again.");
      return;
    }

    const checks = await checkDatabase(db, userId);
    checks.forEach(({ name, passed }) => console.log(`${passed ? "ok   " : "FAIL "} ${name}`));
    if (checks.some(({ passed }) => !passed)) throw new Error("Do not load your data until this is fixed.");
  })
);

import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { test } from "./server.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

const reset = (page: Page, options: object = {}) => page.request.post("/__test/reset", { data: options });

async function signIn(page: Page, password = "local") {
  await page.goto("/");
  await page.getByLabel("Email").fill("dev@example.com");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function review(page: Page, ...names: string[]) {
  await page.locator("#file-input").setInputFiles(names.map(fixture));
  await page.getByRole("button", { name: "Review statements" }).click();
  await expect(page.getByRole("heading", { name: "Review before importing" })).toBeVisible();
}

const approve = (page: Page) => page.getByRole("button", { name: "Approve & import" }).click();
const complete = (page: Page) => page.getByRole("heading", { name: "Import complete" });
const card = (page: Page, name: string) => page.locator(".unmapped-card").filter({ hasText: name });

test.describe("signed in", () => {
  test.beforeEach(async ({ page }) => {
    await reset(page);
    await signIn(page);
    await expect(page.locator("#view-upload")).toBeVisible();
  });

  test("imports several statements", async ({ page }) => {
    await expect(page.locator("#env-pill")).toHaveText("Local · Fake Toshl");
    await expect(page.locator("#real-banner")).toBeHidden();

    await review(page, "amex.csv", "wealthsimple-credit-card.csv");
    await expect(page.locator("#preview-files")).toContainText("Amex");
    await expect(page.locator("#preview-files")).toContainText("Wealthsimple");
    await expect(page.locator("#stat-txns")).toHaveText("11");

    await approve(page);
    await expect(complete(page)).toBeVisible();
    await expect(page.locator("#stat-created")).toHaveText("11");

    await page.getByRole("button", { name: "Import more statements" }).click();
    await review(page, "amex.csv");
    await expect(page.locator("#mapped-summary")).toContainText("0 to create · 6 skipped");
  });

  test("shows chequing owners and salary-only statements", async ({ page }) => {
    await review(page, "wealthsimple-chequing-alex-WKTEST0001CAD.csv");
    await expect(page.locator("#preview-files")).toContainText("Alex · WKTEST0001CAD");
    await expect(page.locator("#txn-body")).toContainText("Salary");

    await page.getByRole("button", { name: "Back to upload" }).click();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await review(page, "wealthsimple-chequing-partial.csv");
    await expect(page.locator("#partial-warning")).toContainText("Only salary deposits");
    await expect(page.locator("#txn-body tr")).toHaveCount(2);
  });

  test("explains why a file cannot be read", async ({ page }) => {
    await page.locator("#file-input").setInputFiles({
      name: "other.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("date,amount\n2026-10-01,10\n"),
    });
    await page.getByRole("button", { name: "Review statements" }).click();

    await expect(page.locator("#upload-error")).toContainText("other.csv: unsupported source");
    await expect(page.locator("#parse-btn")).toBeEnabled();
  });

  test("filters by cut date before importing", async ({ page }) => {
    await review(page, "two-purchases.csv");
    await page.locator("#cut-date").fill("2026-11-13");
    await expect(page.locator("#txn-body tr")).toHaveCount(1);
    await expect(page.locator("#cut-date-status")).toContainText("2026-11-13");

    await approve(page);
    await expect(page.locator("#stat-created")).toHaveText("1");
  });

  test("excludes and restores rows without asking the server", async ({ page }) => {
    await review(page, "two-purchases.csv");
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));

    const rows = page.locator("#txn-body tr");
    await rows.nth(0).getByRole("button", { name: /Exclude/ }).click();
    await rows.nth(1).getByRole("button", { name: /Exclude/ }).click();
    await expect(page.locator("#mapped-summary")).toContainText("2 excluded");
    await expect(page.locator("#approve-btn")).toBeDisabled();
    await expect(page.locator("#approve-note")).toContainText("All transactions are excluded");

    await rows.nth(1).getByRole("button", { name: /Restore/ }).click();
    await expect(page.locator("#mapped-summary")).toContainText("1 to create");
    expect(requests).toEqual([]);

    await page.locator("#cut-date").fill("2026-11-01");
    await expect(page.locator("#cut-date-status")).toContainText("2026-11-01");
    await expect(rows.nth(0).locator(".status-badge")).toHaveText("Excluded");

    await approve(page);
    await expect(page.locator("#stat-created")).toHaveText("1");
    await expect(page.locator("#stat-excluded")).toHaveText("1");
  });

  test("filters the table and edits a mapping", async ({ page }) => {
    await review(page, "amex.csv");
    await page.getByPlaceholder("Filter vendor, category, or tag").fill("market");
    await expect(page.locator("#txn-body tr")).toHaveCount(1);

    await page.getByRole("button", { name: "Edit mapping for Test Grocer" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Applies to 1 transaction");
    await dialog.getByLabel("Canonical vendor").fill("Better Grocer");
    await dialog.getByRole("button", { name: "Save mapping" }).click();

    await expect(dialog).toBeHidden();
    await expect(page.locator("#txn-body")).toContainText("Better Grocer");
  });

  test("stages mappings and saves them together", async ({ page }) => {
    await review(page, "unmapped-multiple.json");
    await expect(page.locator(".unmapped-card")).toHaveCount(3);
    await expect(page.locator("#mapped-section")).toBeHidden();
    await expect(page.locator("#approve-btn")).toBeDisabled();

    const diner = card(page, "SAMPLE MYSTERY DINER");
    await diner.getByRole("button", { name: /Remove tag/ }).click();
    await diner.getByRole("button", { name: "Stage mapping" }).click();
    await expect(diner.locator(".form-error")).toHaveText("Add at least one tag.");

    // A tag that was typed but not confirmed with Enter still counts.
    await diner.locator(".tag-entry").fill("diner");
    await diner.getByRole("button", { name: "Stage mapping" }).click();
    await expect(diner.locator(".staged-summary")).toContainText("diner");

    await diner.getByRole("button", { name: /Edit draft/ }).click();
    await diner.getByLabel("Canonical vendor").fill("Mystery Diner");
    await diner.getByRole("button", { name: "Update draft" }).click();
    await expect(diner.locator(".staged-summary")).toContainText("Mystery Diner");

    const garage = card(page, "SAMPLE MYSTERY GARAGE");
    await garage.getByRole("button", { name: "Stage mapping" }).click();
    await garage.getByRole("button", { name: /Remove draft/ }).click();
    await garage.getByRole("button", { name: "Stage mapping" }).click();
    await card(page, "SAMPLE MYSTERY REFUND").getByRole("button", { name: "Stage mapping" }).click();
    await expect(page.locator("#bulk-bar-count")).toHaveText("3 mappings ready");
    await expect(page.locator("#approve-note")).toContainText("Save all mappings");

    await page.getByRole("button", { name: "Save all mappings" }).click();
    await expect(page.locator("#needs-mapping-section")).toBeHidden();
    await expect(page.locator("#txn-body")).toContainText("Mystery Diner");
    await approve(page);
    await expect(page.locator("#stat-created")).toHaveText("4");
  });

  test("other cards stay editable while a mapping is saving", async ({ page }) => {
    await review(page, "unmapped-progress.json");
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/api\/mappings\/bulk$/, async (route) => {
      await held;
      await route.continue();
    });

    const cafe = card(page, "SAMPLE PROGRESS CAFE");
    const books = card(page, "SAMPLE PROGRESS BOOKS");
    await cafe.getByRole("button", { name: "Stage mapping" }).click();
    await page.getByRole("button", { name: "Save all mappings" }).click();

    await expect(cafe).toContainText("Saving");
    await expect(page.locator("#bulk-bar-count")).toHaveText("Saving 1 mapping");
    await expect(page.locator("#needs-mapping-section")).toHaveAttribute("aria-busy", "true");
    await books.getByLabel("Canonical vendor").fill("Typed while saving");

    release();
    await expect(page.locator(".unmapped-card")).toHaveCount(1);
    await expect(books.getByLabel("Canonical vendor")).toHaveValue("Typed while saving");
  });

  test("a rejected mapping keeps its draft and says why", async ({ page }) => {
    await review(page, "unmapped-progress.json");
    await page.route(/\/api\/mappings\/bulk$/, (route) =>
      route.fulfill({
        status: 422,
        json: {
          error: "invalid_mapping",
          message: "No mappings were saved.",
          details: [{ match: "SAMPLE PROGRESS CAFE", message: "This one is wrong" }],
        },
      }));

    const cafe = card(page, "SAMPLE PROGRESS CAFE");
    await cafe.getByRole("button", { name: "Stage mapping" }).click();
    await page.getByRole("button", { name: "Save all mappings" }).click();

    await expect(page.locator("#bulk-error")).toHaveText("No mappings were saved.");
    await expect(cafe.locator(".staged-error")).toHaveText("This one is wrong");
    await expect(cafe.locator(".staged-summary")).toBeVisible();
  });

  test("keeps Exclude reachable without scrolling sideways", async ({ page }) => {
    await review(page, "two-purchases.csv");

    for (const width of [320, 760, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const table = page.getByRole("table");
      expect(await table.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await expect(table.getByRole("columnheader")).toHaveCount(8);
      await expect(table.getByRole("row").nth(1).getByRole("cell")).toHaveCount(8);

      const exclude = page.getByRole("button", { name: "Exclude Mock Games" });
      await exclude.scrollIntoViewIfNeeded();
      await expect(exclude).toBeInViewport({ ratio: 1 });
      if (width < 1100) expect((await exclude.boundingBox())!.height).toBeGreaterThanOrEqual(44);

      await exclude.click();
      await page.getByRole("button", { name: "Restore Mock Games" }).click();
    }
  });

  test("settings can be changed, and the token is never shown", async ({ page }) => {
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByLabel("Toshl account ID")).toHaveValue("1000001");
    await expect(page.locator("#settings-token")).toHaveValue("");
    await expect(page.locator(".owner-row")).toHaveCount(2);

    await page.getByLabel("Base currency").fill("12");
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.locator("#settings-error")).toContainText("three-letter code");

    await page.getByLabel("Base currency").fill("cad");
    await page.getByRole("button", { name: "Remove owner Sam" }).click();
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.locator("#view-upload")).toBeVisible();

    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.locator(".owner-row")).toHaveCount(1);
  });

  test("signing out locks the app, also after a reload", async ({ page }) => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });
});

test("a wrong password is refused", async ({ page }) => {
  await reset(page);
  await signIn(page, "wrong");
  await expect(page.locator("#login-error")).toHaveText("Wrong email or password.");
});

test("a new user starts in settings", async ({ page }) => {
  await reset(page, { empty: true });
  await signIn(page);

  await expect(page.locator("#settings-sub")).toContainText("Toshl API token, Toshl account ID, base currency");
  await page.locator("#settings-token").fill("token");
  await page.getByLabel("Toshl account ID").fill("42");
  await page.getByLabel("Base currency").fill("CAD");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.locator("#view-upload")).toBeVisible();
});

test("a slow import shows how far it is", async ({ page }) => {
  await reset(page);
  await signIn(page);
  await review(page, "amex.csv");
  await page.request.post("/__test/reset", { data: { delayMs: 250 } });

  // The reset removed the session, so upload again against the slow Toshl.
  await page.getByRole("button", { name: "Back to upload" }).click();
  await page.getByRole("button", { name: "Review statements" }).click();
  await expect(page.locator("#upload-status")).toContainText("Toshl");
  await expect(page.locator("#view-preview")).toBeVisible();

  await approve(page);
  await expect(page.locator("#import-status")).toContainText("4 of 6 created");
  await expect(page.locator("#import-progress")).toHaveJSProperty("value", 4);
  await expect(page.locator("#settings-btn")).toBeHidden();
  await expect(complete(page)).toBeVisible();
});

test("a failed import can be retried without duplicates", async ({ page }) => {
  await reset(page, { failAfter: 2, failWrites: 1 });
  await signIn(page);
  await review(page, "amex.csv");
  await approve(page);

  await expect(page.getByRole("heading", { name: "The import did not finish" })).toBeVisible();
  await expect(page.locator("#import-error")).toContainText("3 entries are already saved");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(complete(page)).toBeVisible();
  await expect(page.locator("#stat-created")).toHaveText("6");
});

test("an unfinished import can be resumed after closing the page", async ({ page }) => {
  await reset(page, { failAfter: 2, failWrites: 1 });
  await signIn(page);
  await review(page, "amex.csv");
  await approve(page);
  await expect(page.locator("#import-error")).toBeVisible();

  await page.reload();
  await expect(page.locator("#resume-note")).toContainText("3 entries are already in Toshl");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.locator("#mapped-summary")).toContainText("3 to create · 3 skipped");
  await expect(page.locator(".status-badge", { hasText: "Saved" })).toHaveCount(3);

  await approve(page);
  await expect(page.locator("#stat-created")).toHaveText("6");
});

test("a lost connection explains what to do", async ({ page }) => {
  await reset(page);
  await signIn(page);
  await review(page, "amex.csv");
  await page.route(/\/api\/import$/, (route) => route.abort());
  await approve(page);

  await expect(page.locator("#import-error")).toContainText("Retry checks Toshl first");
  await page.unroute(/\/api\/import$/);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(complete(page)).toBeVisible();
});

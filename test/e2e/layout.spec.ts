import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { test } from "./server.ts";

const WIDTHS = [320, 375, 721, 768, 1024, 1100, 1101, 1280, 1920];
const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(3);
const LONG_NAME = "The Extraordinarily Long Winded Neighbourhood Bakery And Coffee Roasting Company Of Nowhere";
const LONG_CATEGORY = "Home, Utilities, Repairs And Everything Else Around The House";

const fixture = (name: string) => ({
  name,
  mimeType: "text/csv",
  buffer: readFileSync(new URL(`../fixtures/${name}`, import.meta.url)),
});

const NASTY_JSON = {
  name: `${LONG_WORD}.json`,
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify([
    { vendor: LONG_WORD, amount: 1234567.89, date: "2026-10-02" },
    { vendor: LONG_NAME, amount: -98765.43, date: "2026-10-03" },
    { vendor: `TEST GROCER ${LONG_WORD}`, amount: -1234567.89, date: "2026-10-04" },
    { vendor: "SAMPLE COFFEE", amount: 4.5, date: "2026-10-05" },
    { vendor: "SAMPLE COFFEE", amount: -4.5, date: "2026-10-05" },
    { vendor: "PAYMENT RECEIVED", amount: -10, date: "2026-10-06" },
  ])),
};

const NASTY_WISE = {
  name: "a wise statement with a very long name that somebody downloaded several times (copy 12).csv",
  mimeType: "text/csv",
  buffer: Buffer.from([
    'ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note',
    '"CARD_TRANSACTION-1",COMPLETED,OUT,"2026-12-02 17:26:11","2026-12-02 17:26:11",0.00,BRL,,,"Alex Example",28500.00,BRL,"Mercado Exemplo",28500.00,BRL,1.0,,,"Alex Example",Groceries,',
    '"BALANCE-3",COMPLETED,NEUTRAL,"2026-12-01 09:00:00","2026-12-01 09:00:00",0.50,USD,,,"Alex Example",100.00,USD,"Alex Example",500.00,BRL,5.0,,,"Alex Example",,',
    "",
  ].join("\n")),
};

// Everything that would make somebody scroll sideways, or that they could not
// read or press without doing so.
async function layoutProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems = new Set<string>();
    const describe = (element: Element) =>
      `${element.tagName.toLowerCase()}${element.id && `#${element.id}`}` +
      `${[...element.classList].map((name) => `.${name}`).join("")} "${element.textContent!.trim().slice(0, 30)}"`;
    const root = document.documentElement;
    const { clientWidth: width, scrollWidth } = root;
    if (scrollWidth > width) problems.add(`the page is ${scrollWidth}px wide`);

    // Form controls scroll their own value while typing.
    const elements = [...document.body.querySelectorAll<HTMLElement>("*:not(input, select, option, svg *)")]
      .filter((element) => element.checkVisibility() && !element.closest(".visually-hidden, thead"));

    for (const element of elements) {
      const box = element.getBoundingClientRect();
      if (box.left < -1 || box.right > width + 1) problems.add(`off screen: ${describe(element)}`);
      if (element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1) {
        problems.add(`wider than its box: ${describe(element)}`);
      }
    }

    const top = document.querySelector("#mapping-modal:not([hidden])") ?? document.querySelector(".view.is-active")!;
    for (const element of elements.filter((candidate) => top.contains(candidate))) {
      const texts = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim());
      if (texts.length === 0) continue;
      element.scrollIntoView({ block: "center", behavior: "instant" });

      for (const text of texts) {
        const range = document.createRange();
        range.selectNodeContents(text);
        if (element.matches(".stat-value") && range.getClientRects().length > 1) {
          problems.add(`broken over two lines: ${describe(element)}`);
        }
        for (const line of range.getClientRects()) {
          const y = line.top + line.height / 2;
          if (line.width < 3 || y < 0 || y > innerHeight) continue;
          for (const x of [line.left + 1, line.right - 1]) {
            const hit = document.elementFromPoint(x, y);
            if (!hit || !(element.contains(hit) || hit.contains(element))) {
              problems.add(`covered by ${hit ? describe(hit) : "nothing"}: ${describe(element)}`);
            }
          }
        }
      }
    }

    return [...problems];
  });
}

async function expectFits(page: Page, state: string) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    expect.soft((await layoutProblems(page)).slice(0, 12), `${state} at ${width}px`).toEqual([]);
  }
}

async function signIn(page: Page, options: object = {}) {
  await page.request.post("/__test/reset", { data: options });
  await page.goto("/");
  await page.getByLabel("Email").fill("dev@example.com");
  await page.getByLabel("Password").fill("local");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("#view-upload, #view-settings").filter({ visible: true })).toBeVisible();
}

async function review(page: Page, files: Parameters<ReturnType<Page["locator"]>["setInputFiles"]>[0]) {
  await page.locator("#file-input").setInputFiles(files);
  await page.getByRole("button", { name: "Review statements" }).click();
  await expect(page.locator("#view-preview")).toBeVisible();
}

// Changes what the server answers, for states that are hard to reach.
async function rewrite(page: Page, url: RegExp, from: string, to: string) {
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll(from, to) });
  });
}

test.use({ contextOptions: { reducedMotion: "reduce" } });
test.setTimeout(45_000);

test.describe("nothing scrolls sideways", () => {
  test("login and settings", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("Email").fill("dev@example.com");
    await page.getByLabel("Password").fill("wrong");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("#login-error")).toBeVisible();
    await expectFits(page, "login");

    await signIn(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.locator(".owner-row")).toHaveCount(2);
    await page.getByRole("button", { name: "Add owner" }).click();
    await page.getByLabel("Base currency").fill("12");
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.locator("#settings-error")).toBeVisible();
    await expectFits(page, "settings");
  });

  test("upload", async ({ page }) => {
    await signIn(page, { failAfter: 2, failWrites: 1 });
    await review(page, fixture("amex.csv"));
    await page.getByRole("button", { name: "Approve & import" }).click();
    await expect(page.locator("#import-error")).toBeVisible();
    await expectFits(page, "failed import");

    await page.reload();
    await expect(page.locator("#resume-banner")).toBeVisible();
    await page.locator("#file-input").setInputFiles([
      NASTY_WISE,
      { name: `${LONG_WORD}.csv`, mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") },
    ]);
    await page.getByRole("button", { name: "Review statements" }).click();
    await expect(page.locator("#upload-error")).toBeVisible();
    await expectFits(page, "upload");

    await page.getByRole("button", { name: "Resume" }).click();
    await expect(page.locator(".status-badge", { hasText: "Saved" })).toHaveCount(3);
    await expectFits(page, "resumed review");
  });

  test("review, from mapping to success", async ({ page }) => {
    await signIn(page);
    await rewrite(page, /\/api\/(preview|sessions\/.*\/refresh)$/, "Home & Utilities", LONG_CATEGORY);
    await review(page, [NASTY_JSON, NASTY_WISE, fixture("wealthsimple-chequing-partial.csv")]);
    for (const toggle of await page.locator(".skipped-toggle").all()) await toggle.click();
    await expect(page.locator(".unmapped-card")).toHaveCount(2);

    const [first, second] = [page.locator(".unmapped-card").nth(0), page.locator(".unmapped-card").nth(1)];
    for (const tag of [LONG_WORD, LONG_NAME, ..."abcdefghijkl".split("").map((letter) => `reporting ${letter}`)]) {
      await first.locator(".tag-entry").fill(tag);
      await first.locator(".tag-entry").press("Enter");
    }
    await expectFits(page, "needs mapping");

    await first.getByRole("button", { name: "Stage mapping" }).click();
    await second.getByRole("button", { name: "Stage mapping" }).click();
    await expect(page.locator("#bulk-bar-count")).toHaveText("2 mappings ready");
    await expectFits(page, "staged mappings");

    await page.getByRole("button", { name: "Save all mappings" }).click();
    await expect(page.locator("#mapped-section")).toBeVisible();
    await expect(page.locator("#toast")).toBeVisible();
    await expect(page.locator("#txn-body")).toContainText("-R$28,500.00 BRL");
    await expect(page.locator("#txn-body")).toContainText("Create refund");
    await page.getByRole("button", { name: "Exclude Sample Coffee" }).first().click();
    await expectFits(page, "review");

    await expect(page.locator("#toast")).toBeHidden();
    await page.getByRole("button", { name: /^Edit mapping for Supercali/ }).click();
    await expectFits(page, "mapping editor");
    await page.getByRole("button", { name: "Close mapping editor" }).click();

    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/api\/import$/, async (route) => {
      await held;
      await route.continue();
    });
    await page.getByRole("button", { name: "Approve & import" }).click();
    await expect(page.locator("#view-importing")).toBeVisible();
    await expectFits(page, "importing");

    release();
    await expect(page.getByRole("heading", { name: "Import complete" })).toBeVisible();
    await expectFits(page, "success");
  });

  test("missing categories", async ({ page }) => {
    await signIn(page);
    await rewrite(page, /\/api\/preview$/, '"missing_categories":[]',
      `"missing_categories":[{"name":"${LONG_CATEGORY}","type":"expense"},{"name":"${LONG_WORD}","type":"income"}]`);
    await review(page, fixture("amex.csv"));
    await expect(page.locator("#missing-categories")).toContainText(LONG_WORD);
    await expectFits(page, "missing categories");
  });
});

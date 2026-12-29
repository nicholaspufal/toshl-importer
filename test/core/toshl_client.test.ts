import assert from "node:assert/strict";
import { test } from "node:test";
import { ToshlApiError, ToshlClient } from "../../supabase/functions/_shared/toshl_importer/toshl_client.ts";

function clientWith(...responses: (Response | Error)[]) {
  const requests: { url: URL; init: RequestInit }[] = [];
  const client = new ToshlClient("secret-token", (input, init) => {
    requests.push({ url: new URL(String(input)), init: init! });
    const response = responses.shift() ?? Response.json([]);
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  });

  return { client, requests };
}

test("entries fetches every type and sends the token", async () => {
  const { client, requests } = clientWith();
  await client.entries({ from: "2026-10-01", to: "2026-10-31" });

  assert.equal(requests[0].url.origin, "https://api.toshl.com");
  assert.equal(requests[0].url.searchParams.get("from"), "2026-10-01");
  assert.equal(requests[0].url.searchParams.has("type"), false);
  assert.equal(new Headers(requests[0].init.headers).get("authorization"), "Bearer secret-token");
});

test("lists follow pages until a short one", async () => {
  const full = Array.from({ length: 500 }, (_, index) => ({ id: String(index) }));
  const { client, requests } = clientWith(Response.json(full), Response.json([{ id: "last" }]));

  assert.equal((await client.tags()).length, 501);
  assert.deepEqual(requests.map(({ url }) => url.searchParams.get("page")), ["0", "1"]);
  assert.equal(requests[0].url.searchParams.get("include_deleted"), "true");
});

test("rates asks for one date and currency", async () => {
  const { client, requests } = clientWith(Response.json([{ code: "BRL", rate: 3.9245177511 }]));
  const rates = await client.rates({ main: "CAD", date: "2026-12-02", currencies: "BRL" });

  assert.deepEqual(rates, { BRL: 3.9245177511 });
  assert.equal(requests[0].url.search, "?main=CAD&date=2026-12-02&currencies=BRL");
});

test("rates rejects an unexpected shape", async () => {
  for (const body of [{ BRL: 4 }, [{ code: "BRL" }]]) {
    const { client } = clientWith(Response.json(body));
    await assert.rejects(client.rates({ main: "CAD", date: "2026-12-02", currencies: "BRL" }), /Unexpected/);
  }
});

test("tags and categories are created with a name and type", async () => {
  const { client, requests } = clientWith(Response.json({ id: "1" }), new Response(""));

  assert.deepEqual(await client.createTag("Example", "income"), { id: "1" });
  assert.equal(await client.createCategory("Refund", "income"), null);
  assert.deepEqual(requests.map(({ url, init }) => [url.pathname, JSON.parse(String(init.body))]), [
    ["/tags", { name: "Example", type: "income" }],
    ["/categories", { name: "Refund", type: "income" }],
  ]);
});

test("errors carry a status and never the request", async () => {
  const { client } = clientWith(
    Response.json({ description: "Amount is invalid" }, { status: 400 }),
    new Response("", { status: 429, headers: { "retry-after": "7" } }),
    new Response("", { status: 401 }),
    new TypeError("network secret-token"),
  );
  const failure = async () => {
    try {
      await client.createTag("private name", "expense");
    } catch (error) {
      assert.ok(error instanceof ToshlApiError);
      assert.doesNotMatch(error.message, /private name|secret-token/);
      return error;
    }
    throw new Error("expected a failure");
  };

  assert.match((await failure()).message, /status 400\): Amount is invalid/);
  assert.equal((await failure()).retryAfter, 7);
  assert.match((await failure()).message, /Check it in Settings/);
  assert.equal((await failure()).status, 0);
});

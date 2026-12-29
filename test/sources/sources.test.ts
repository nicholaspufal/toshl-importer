import assert from "node:assert/strict";
import { test } from "node:test";
import type { SkippedRow, SourceFile } from "../../supabase/functions/_shared/toshl_importer/models.ts";
import { ADAPTERS, detectSource } from "../../supabase/functions/_shared/toshl_importer/sources.ts";
import { ParseError } from "../../supabase/functions/_shared/toshl_importer/sources/base.ts";
import { ingest, IngestError } from "../../supabase/functions/_shared/toshl_importer/sources/ingestor.ts";
import { fixture, readJson, SETTINGS } from "../support/helpers.ts";

const FIXTURES = [
  "amex",
  "wealthsimple-credit-card",
  "wealthsimple-chequing-alex-WKTEST0001CAD",
  "wealthsimple-chequing-activities",
  "wealthsimple-chequing-partial",
  "wise",
];

const parse = (file: SourceFile) => {
  const adapter = detectSource(file);
  assert.ok(adapter, `${file.name} was not detected`);
  return new adapter(file, SETTINGS).call();
};

// A fixture with its header kept and its rows replaced.
const withRows = (name: string, rows: string[], fileName?: string): SourceFile => {
  const file = fixture(`${name}.csv`);
  return { name: fileName ?? file.name, text: [file.text.split("\n")[0], ...rows, ""].join("\n") };
};

for (const name of FIXTURES) {
  test(`${name}: matches the output of the original implementation`, () => {
    const file = fixture(`${name}.csv`);
    const expected = readJson(`${name}.expected.json`);
    const { transactions, skipped } = parse(file);

    assert.equal((detectSource(file) as unknown as { name: string }).name, expected.adapter);
    // Skipped amounts are display text, so only their value has to agree.
    const comparable = (rows: SkippedRow[]) => rows.map((row) => ({ ...row, amount: Number(row.amount) }));
    assert.deepEqual(transactions, expected.transactions);
    assert.deepEqual(comparable(skipped), comparable(expected.skipped));
  });

  test(`${name}: is recognised by content, by one adapter only`, () => {
    const file = { ...fixture(`${name}.csv`), name: "mystery.txt" };
    assert.equal(ADAPTERS.filter((adapter) => adapter.detect(file)).length, 1);
  });

  test(`${name}: is not recognised without its first column`, () => {
    const file = fixture(`${name}.csv`);
    assert.equal(detectSource({ ...file, text: file.text.replace(/^"?[\w ]+"?,/, "other,") }), undefined);
  });
}

test("unknown and damaged files are not recognised", () => {
  for (const text of ["# notes\n", "", "date,amount\n2026-10-01,10\n", '{"vendor":"Shop"}', 'Date,"Amount\n']) {
    assert.equal(detectSource({ name: "file.csv", text }), undefined, text);
  }
});

test("bad rows fail with their row number", () => {
  const amex = (row: string) => withRows("amex", [row]);
  const wise = (changes: Record<number, string>) => {
    const cells = ["ID-1", "COMPLETED", "OUT", "2026-12-02 10:00:00", "", "0.00", "BRL", "", "", "Alex", "10.00", "BRL", "Shop", "10.00", "BRL", "1", "", "", "", "", ""];
    Object.entries(changes).forEach(([index, value]) => (cells[Number(index)] = value));
    return withRows("wise", [cells.join(",")]);
  };
  const cases: [SourceFile, RegExp][] = [
    [amex("01 Oct 2026,01 Oct 2026,   ,ALEX,-1,10.00"), /row 2 has an empty description/],
    [amex("not-a-date,01 Oct 2026,Shop,ALEX,-1,10.00"), /row 2 has an invalid date "not-a-date"/],
    [amex("01 Oct 2026,01 Oct 2026,Shop,ALEX,-1,nope"), /row 2 has an invalid amount "nope"/],
    [amex("01 Oct 2026,01 Oct 2026,Shop,ALEX,-1,"), /row 2 has an invalid amount ""/],
    [withRows("wealthsimple-credit-card", ["not-a-date,Purchase,Completed,Shop,-10.00,CAD,,"]), /invalid date/],
    [withRows("wealthsimple-chequing-activities", ["2026-10-14,10:00:00,99999999,Chequing,Deposit,Aft,Completed,Employer,,5.00,CAD,"]), /unknown chequing account "99999999"/],
    [withRows("wealthsimple-chequing-partial", ["2026-10-14,10:00:00,,WKOTHERCAD,Chequing,MoneyMovement,AFT_IN,Direct deposit,,,,CAD,,,,5000.00"]), /unknown chequing account "WKOTHERCAD"/],
    [wise({ 5: "0.07", 6: "USD" }), /USD fee on a BRL amount/],
    [wise({ 10: "-10.00" }), /negative source amount/],
    [wise({ 12: "   " }), /empty target name/],
  ];

  for (const [file, message] of cases) {
    assert.throws(() => parse(file), (error) => error instanceof ParseError && message.test(error.message), String(message));
  }
});

test("rows that cannot be imported are skipped with a reason", () => {
  const cases: [SourceFile, string][] = [
    [withRows("amex", ["01 Oct 2026,01 Oct 2026,Shop,ALEX,-1,0.00"]), "zero amount"],
    [withRows("wealthsimple-credit-card", ["2026-10-01,Purchase,Pending,Shop,-10.00,CAD,,"]), 'status "Pending"'],
    [withRows("wealthsimple-credit-card", ["2026-10-01,Purchase,Completed,Shop,-10.00,USD,,"]), 'unsupported currency "USD"'],
    [withRows("wealthsimple-chequing-alex-WKTEST0001CAD", ["2026-08-01,SPEND,Shop,-10.00,1.00,USD"]), 'unsupported currency "USD"'],
    [withRows("wise", ["ID-1,CANCELLED,OUT,2026-12-02,,0,BRL,,,Alex,10.00,BRL,Shop,10.00,BRL,1,,,,,"]), "status CANCELLED"],
    [withRows("wise", ["ID-1,COMPLETED,SIDEWAYS,2026-12-02,,0,BRL,,,Alex,10.00,BRL,Shop,10.00,BRL,1,,,,,"]), "unsupported direction"],
    [withRows("wise", ["ID-1,COMPLETED,OUT,2026-12-02,,0,BRL,,,Alex,0.00,BRL,Shop,0.00,BRL,1,,,,,"]), "zero amount"],
  ];

  for (const [file, reason] of cases) {
    const { transactions, skipped } = parse(file);
    assert.deepEqual([transactions, skipped.map((row) => row.reason)], [[], [reason]]);
  }
});

test("a purchase posted as a credit becomes a refund", () => {
  const { transactions } = parse(withRows("wealthsimple-credit-card", [
    "2026-10-01,Purchase,Completed,Shop,-10.00,CAD,,",
    "2026-10-01,Purchase,Completed,Shop,10.00,CAD,,",
  ]));
  assert.deepEqual(transactions.map(({ amount }) => amount), [10, -10]);
});

test("monthly chequing finds the owner in the file name", () => {
  const { text } = fixture("wealthsimple-chequing-alex-WKTEST0001CAD.csv");
  const byName = parse({ name: "sam-primary-statement.csv", text });

  assert.ok(byName.transactions.every((row) => row.owner === "Sam" && row.account === undefined));
  assert.throws(() => parse({ name: "sample.csv", text }), /could not determine chequing account owner/);
});

test("the salary threshold comes from settings", () => {
  const file = fixture("wealthsimple-chequing-partial.csv");
  const count = (salary_minimum: number) =>
    new (detectSource(file)!)(file, { ...SETTINGS, salary_minimum }).call().transactions.length;

  assert.deepEqual([count(5000), count(3000), count(0)], [1, 2, 3]);
});

test("canonical JSON keeps only the known fields", () => {
  const file = (value: unknown) => ({ name: "data.json", text: JSON.stringify(value) });
  const row = { vendor: " Shop ", amount: 10, date: "2026-10-01" };

  assert.deepEqual(parse(file([{ ...row, extra: true }])).transactions, [{ ...row, vendor: "Shop" }]);
  for (const change of [{ amount: "nope" }, { amount: 0 }, { date: "nope" }, { vendor: " " }]) {
    assert.throws(() => parse(file([{ ...row, ...change }])), ParseError);
  }
});

test("ingest combines files newest first", () => {
  const { files, transactions } = ingest([fixture("canonical.json"), fixture("amex.csv")], SETTINGS);
  const dates = transactions.map(({ date }) => date);

  assert.deepEqual(files.map(({ adapter }) => adapter.label), ["Canonical JSON", "Amex"]);
  assert.equal(transactions.length, 16);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test("ingest reports every bad file and imports none", () => {
  const broken = { name: "broken.json", text: '[{"vendor":"Shop","amount":"nope","date":"2026-10-01"}]' };

  assert.throws(
    () => ingest([fixture("amex.csv"), { name: "notes.md", text: "# notes" }, broken], SETTINGS),
    (error) => {
      assert.ok(error instanceof IngestError);
      assert.deepEqual(error.errors.map(({ name }) => name), ["notes.md", "broken.json"]);
      assert.match(error.message, /unsupported source[^]*invalid amount/);
      return true;
    },
  );
});

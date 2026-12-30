import assert from "node:assert/strict";
import { test } from "node:test";
import { MalformedCsvError, parseCsv } from "../../supabase/functions/_shared/toshl_importer/support/csv.ts";
import { addDays, parseDayMonthYear, parseIsoDate } from "../../supabase/functions/_shared/toshl_importer/support/dates.ts";
import { amountKey, Decimal, roundMoney } from "../../supabase/functions/_shared/toshl_importer/support/decimal.ts";
import { asciiEqual, strip } from "../../supabase/functions/_shared/toshl_importer/support/text.ts";

test("decimals reject anything that is not a plain number", () => {
  for (const value of ["", " ", "nope", "12abc", "0x10", "NaN", "Infinity", "1_000", "1,000", null]) {
    assert.equal(Decimal.parse(value), null, String(value));
  }
});

test("decimals add exactly and round half away from zero", () => {
  assert.equal(Decimal.parse("0.1")!.add(Decimal.parse("0.2")!).toString(), "0.3");
  assert.equal(Decimal.parse("28.85")!.divideRounded(Decimal.parse(4)!, 2).toNumber(), 7.21);
  assert.equal(Decimal.parse("0.125")!.divideRounded(Decimal.parse(1)!, 2).toNumber(), 0.13);
  assert.equal(Decimal.parse("-0.125")!.divideRounded(Decimal.parse(1)!, 2).toNumber(), -0.13);
  assert.equal(roundMoney(0.1 + 0.2), 0.3);
});

test("equal amounts share one key", () => {
  for (const value of [-25, "-25.0", "-25.00", "-2.5e1"]) assert.equal(amountKey(value), "-25");
  assert.equal(amountKey(1e-7), "0.0000001");
  assert.equal(Object.is(Decimal.parse("0")!.negate().toNumber(), 0), true);
});

test("dates are validated against the calendar", () => {
  assert.equal(parseIsoDate("2026-12-02 17:26:11"), "2026-12-02");
  assert.equal(parseIsoDate("2026-12-02T17:26:11Z"), "2026-12-02");
  assert.equal(parseIsoDate("2026-02-30"), null);
  assert.equal(parseIsoDate("not-a-date"), null);
  assert.equal(parseDayMonthYear("1 Oct 2026"), "2026-10-01");
  assert.equal(parseDayMonthYear("01 October 2026"), "2026-10-01");
  assert.equal(parseDayMonthYear("22 Sept 2026"), "2026-09-22");
  assert.equal(parseDayMonthYear("31 Feb 2026"), null);
  assert.equal(addDays("2026-12-31", 2), "2027-01-02");
  assert.equal(addDays("2026-03-01", -2), "2026-02-27");
});

test("csv handles quotes, commas, newlines, a BOM and short rows", () => {
  const { headers, rows } = parseCsv('\uFEFF a ,b\r\n"x, ""y""\nz",2\r\n\r\nonly\r\n');

  assert.deepEqual(headers, ["a", "b"]);
  assert.deepEqual(
    rows.map((row) => [row.number, row.get("a"), row.get("b"), row.get("missing")]),
    [[2, 'x, "y"\nz', "2", ""], [4, "only", "", ""]],
  );
});

test("csv rejects damaged files", () => {
  for (const text of ['a\n"open', 'a\nst"ray', 'a\n"x"y', "a\nb\r\nc"]) {
    assert.throws(() => parseCsv(text), MalformedCsvError, JSON.stringify(text));
  }
});

test("text helpers only treat ASCII specially", () => {
  assert.equal(strip(" \t x\u00a0 "), "x\u00a0");
  assert.equal(asciiEqual("Bell", "BELL"), true);
  assert.equal(asciiEqual("CAFÉ", "café"), false);
});

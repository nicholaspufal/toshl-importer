import assert from "node:assert/strict";
import { test } from "node:test";
import { VendorMapper } from "../../supabase/functions/_shared/toshl_importer/vendor_mapper.ts";
import { normalizeVendor } from "../../supabase/functions/_shared/toshl_importer/vendor_normalizer.ts";
import { RULES } from "../support/helpers.ts";

const mapper = new VendorMapper(RULES);

test("normalizes vendor strings", () => {
  const cases = {
    "EXAMPLE.COM/BILL SPRINGFIELD": "EXAMPLE COM BILL SPRINGFIELD",
    "TEST GROCER #28 SPRINGFIELD": "TEST GROCER 28 SPRINGFIELD",
    "PET SHOP 001 SPRINGFIELD": "PET SHOP 001 SPRINGFIELD",
    "MKTP CA*5E3ED86U0 866-216-1072": "MKTP CA 5E3ED86U0 866 216",
    "Placeholder Air  0144115727694": "PLACEHOLDER AIR",
    "Interac e-Transfer® Received": "INTERAC E TRANSFER RECEIVED",
    " 山田太郎 ": "山田太郎",
    "12345678": "12345678",
    "山田 A": "山田 A",
    "CAFÉ 山田": "CAF 山田",
    "CAFÉ": "CAF",
  };

  for (const [raw, expected] of Object.entries(cases)) assert.equal(normalizeVendor(raw), expected);
});

test("maps vendors with their category and tags", () => {
  const mapping = mapper.call("DEMO PHARMACY #081 SPRINGFIELD");

  assert.equal(mapping.mapped, true);
  assert.equal(mapping.vendor, "Demo Pharmacy");
  assert.equal(mapping.category, "Health & Personal Care");
  assert.deepEqual(mapping.tags, ["Pharmacy", "market", "health"]);
});

test("the first matching rule wins", () => {
  const rule = (match: string, vendor: string) => ({ ...RULES[6], id: vendor, match, vendor });
  const specificFirst = new VendorMapper([rule("RIDE EATS", "Ride Eats"), rule("RIDE", "Ride")]);

  assert.equal(specificFirst.call("Ride Eats Toronto").vendor, "Ride Eats");
  assert.equal(specificFirst.call("Ride").vendor, "Ride");
});

test("an unknown vendor is not mapped", () => {
  const mapping = mapper.call("MYSTERY SHOP SPRINGFIELD");

  assert.equal(mapping.mapped, false);
  assert.equal(mapping.vendor, "MYSTERY SHOP SPRINGFIELD");
});

test("ignore rules are mapped and ignored", () => {
  const mapping = mapper.call("PAYMENT RECEIVED - THANK YOU");

  assert.equal(mapping.mapped, true);
  assert.equal(mapping.ignore, true);
});

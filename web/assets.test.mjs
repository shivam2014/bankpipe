import test from "node:test";
import assert from "node:assert/strict";
import { importFillPlan, CATEGORIES, NEW_ASSET_CATEGORIES, NEW_DEMAT_KINDS, categoryOf, typesFor, assetValue, totalAssets, groupAssets, allocationGroups, holdingsDateLabel } from "./assets.js";

test("legacy account types map to an asset category", () => {
  assert.equal(categoryOf({ type: "savings" }), "bank");
  assert.equal(categoryOf({ type: "current" }), "bank");
  assert.equal(categoryOf({ type: "demat" }), "demat");
  assert.equal(categoryOf({ type: "fd" }), "fd");
  assert.equal(categoryOf({ acct_type: "gold" }), "gold");
  assert.equal(categoryOf({ type: "something-else" }), "other");
});

test("an explicit category wins over the legacy type", () => {
  assert.equal(categoryOf({ category: "bonds", type: "savings" }), "bonds");
});

test("a bank asset is valued from its latest statement", () => {
  const v = assetValue({ category: "bank", facts: 12, balance: 13477950, value_paise: 999 });
  assert.equal(v.paise, 13477950);
  assert.equal(v.source, "latest statement");
});

test("a manual asset is valued from the entered amount and date", () => {
  const v = assetValue({ facts: 0, balance: null, value_paise: 50000000, value_date: "2026-03-31" });
  assert.equal(v.paise, 50000000);
  assert.equal(v.source, "manual · 2026-03-31");
});

test("a bank with no statement falls back to the manual value", () => {
  const v = assetValue({ facts: 0, balance: null, value_paise: 250000 });
  assert.equal(v.paise, 250000);
  assert.equal(v.source, "manual");
});

test("a matured fixed deposit stays in net worth until a credit is matched", () => {
  const fd = { category: "fd", principal_paise: 10000000, rate_bps: 700,
    start_date: "2024-01-01", maturity_date: "2025-01-01" };
  const v = assetValue(fd);
  assert.ok(v.paise > 0);
  assert.match(v.source, /matured/);
  assert.match(v.source, /awaiting payment/);
  assert.equal(totalAssets([fd]), v.paise);
});

test("a bond portfolio keeps a matured lot in the value it reports", () => {
  const portfolio = { category: "bonds", holdings_count: 2,
    holdings_cost: 60000000, holdings_value: 60000000 };
  assert.equal(assetValue(portfolio).paise, 60000000);
});

test("no statement and no manual value is not zero", () => {
  assert.equal(assetValue({ facts: 0, balance: null }).paise, null);
  assert.equal(assetValue({}).source, "no value yet");
});

test("totals skip assets with no value", () => {
  assert.equal(totalAssets([
    { category: "bank", facts: 2, balance: 1000 }, { value_paise: 2500 }, { facts: 0 },
  ]), 3500);
});

test("grouping keeps category order and drops empty groups", () => {
  const groups = groupAssets([
    { id: "a", category: "gold", value_paise: 100 },
    { id: "b", category: "bank", facts: 1, balance: 500 },
    { id: "c", category: "gold", value_paise: 200 },
  ]);
  assert.deepEqual(groups.map((g) => g.id), ["bank", "gold"]);
  assert.equal(groups[1].total, 300);
  assert.equal(groups[1].rows.length, 2);
});

test("every category offers at least one kind", () => {
  for (const c of CATEGORIES) {
    assert.ok(c.types.length > 0, c.id);
    assert.equal(typesFor(c.id).length, c.types.length);
  }
});

test("the New asset list is containers and simple assets only, in order", () => {
  assert.deepEqual(NEW_ASSET_CATEGORIES.map((c) => c.id),
    ["bank", "demat", "gold", "cash", "property", "insurance"]);
  assert.deepEqual(NEW_ASSET_CATEGORIES.map((c) => c.label),
    ["Bank account", "Demat", "Gold", "Cash", "Property", "Insurance"]);
  assert.deepEqual(NEW_DEMAT_KINDS, ["equity"]);
  const ids = NEW_ASSET_CATEGORIES.map((c) => c.id);
  for (const missing of ["fd", "bonds", "other"]) {
    assert.equal(ids.includes(missing), false, `${missing} is not a New asset category`);
  }
  assert.equal(CATEGORIES.some((c) => c.id === "fd"), true,
    "an existing FD still maps to its category");
  assert.equal(CATEGORIES.some((c) => c.id === "bonds"), true,
    "an existing bond portfolio still maps to its category");
});

test("a non-bank asset is never valued by a bank balance", () => {
  const v = assetValue({ category: "gold", facts: 3, balance: 100, value_paise: 999 });
  assert.equal(v.paise, 999);
});

test("insurance premiums are added to net worth, cover is not", () => {
  assert.equal(categoryOf({ type: "insurance" }), "insurance");
  assert.equal(totalAssets([
    { category: "bank", facts: 1, balance: 5000 },
    { category: "insurance", value_paise: 999999,
      meta: { premium_paise: 250000, sum_assured_paise: 999999 } },
  ]), 255000);
});

test("allocation groups fixed deposits under bank accounts", () => {
  const groups = allocationGroups([
    { category: "bank", facts: 1, balance: 500 },
    { category: "fd", value_paise: 1000 },
    { category: "gold", value_paise: 200 },
  ]);
  assert.deepEqual(groups.map((g) => g.id), ["bank", "gold"]);
  assert.equal(groups[0].total, 1500);
  assert.deepEqual(groups[0].children.map((c) => c.id), ["bank", "fd"]);
  assert.equal(groups[0].children[1].total, 1000);
});

test("an import fills an empty account and leaves typed values alone", () => {
  const filled = importFillPlan({ number: "", holder: "", bank: "" },
    { demat: "1234567890123456", holder: "TEST HOLDER", broker: "DigiFinn" });
  assert.deepEqual(filled, { number: "1234567890123456", holder: "TEST HOLDER", bank: "DigiFinn" });

  const kept = importFillPlan({ number: "9999", holder: "Typed", bank: "" },
    { demat: "1234567890123456", holder: "TEST HOLDER", broker: "DigiFinn" });
  assert.deepEqual(kept, { bank: "DigiFinn" });

  assert.deepEqual(importFillPlan({}), {});
});

test("the holdings chip uses dateLabel and the word to", () => {
  const label = (day) => `D${day}`;
  assert.equal(holdingsDateLabel([], label), "");
  assert.equal(holdingsDateLabel(["2026-09-30"], label), "holdings D2026-09-30");
  assert.equal(holdingsDateLabel(["2026-11-25", "2026-09-30", "2026-09-30"], label),
    "holdings D2026-09-30 to D2026-11-25");
  assert.doesNotMatch(holdingsDateLabel(["2026-09-30", "2026-11-25"], label), /…|\.\.\./);
});

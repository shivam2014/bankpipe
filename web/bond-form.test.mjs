import test from "node:test";
import assert from "node:assert/strict";

import { bondFactChanged, bondFactPatch, bondFormLabel, bondFormPlan,
  bondFrequencyOption } from "./bond-form.js";

const TODAY = "2026-12-09";
const minimal = { name: "TEST BOND", units: "2", cost: 19900000 };

test("a bond needs a name, units and what was paid, and nothing else", () => {
  const plan = bondFormPlan(minimal, TODAY);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.holding.label, "TEST BOND");
  assert.equal(plan.holding.quantity, 2);
  assert.equal(plan.holding.cost_paise, 19900000);
  assert.equal(plan.holding.coupon_pct, undefined);
  assert.equal(plan.holding.maturity, undefined);
  assert.equal(plan.holding.purchase_date, "");

  for (const missing of [{}, { ...minimal, name: "" }, { ...minimal, units: "0" },
    { ...minimal, cost: 0 }]) {
    const bad = bondFormPlan(missing, TODAY);
    assert.ok(bad.errors.length >= 1, `${JSON.stringify(missing)} is refused`);
  }
});

test("optional terms travel with a manual source and today's date", () => {
  const plan = bondFormPlan({ ...minimal, coupon: "7.25", maturity: "2030-02-10",
    frequency: "Quarterly" }, TODAY);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.holding.coupon_pct, 7.25);
  assert.equal(plan.holding.coupon_source, "Manual");
  assert.equal(plan.holding.coupon_as_of, TODAY);
  assert.equal(plan.holding.maturity, "2030-02-10");
  assert.equal(plan.holding.maturity_source, "Manual");
  assert.equal(plan.holding.maturity_as_of, TODAY);
  assert.equal(plan.holding.frequency, "Quarterly");
  assert.match(plan.holding.label, /^7\.25% TEST BOND 10 FEB 2030$/);
});

test("a frequency of Other keeps the typed words", () => {
  const plan = bondFormPlan({ ...minimal, frequency: "Other",
    frequencyOther: "Every two years" }, TODAY);
  assert.equal(plan.holding.frequency, "Every two years");
});

test("a maturity before the buy date is refused", () => {
  const plan = bondFormPlan({ ...minimal, buyDate: "2030-02-10",
    maturity: "2029-02-10" }, TODAY);
  assert.match(plan.errors.join(" "), /Maturity must be after the buy date/);
});

test("the label invents no terms it was not given", () => {
  assert.equal(bondFormLabel({ name: "TEST BOND" }), "TEST BOND");
  assert.equal(bondFormLabel({ name: "TEST BOND", coupon: 8 }), "8% TEST BOND");
  assert.equal(bondFormLabel({ name: "TEST BOND", maturity: "2030-02-10" }),
    "TEST BOND 10 Feb 2030");
});

test("an inline value becomes manual with today's date", () => {
  assert.deepEqual(bondFactPatch("value_paise", 2500000, TODAY),
    { value_paise: 2500000, value_source: "Manual", as_of: TODAY });
  assert.deepEqual(bondFactPatch("value_paise", null, TODAY),
    { value_paise: null, value_source: "", as_of: "" });
  assert.deepEqual(bondFactPatch("coupon_pct", 8.1, TODAY),
    { coupon_pct: 8.1, coupon_source: "Manual", coupon_as_of: TODAY });
  assert.deepEqual(bondFactPatch("maturity", "", TODAY),
    { maturity: "", maturity_source: "cleared", maturity_as_of: TODAY });
  assert.deepEqual(bondFactPatch("quantity", "3", TODAY), { quantity: 3 });
  assert.deepEqual(bondFactPatch("face_paise", 120000, TODAY),
    { face_paise: 120000, face_source: "Manual", face_as_of: TODAY });
  assert.deepEqual(bondFactPatch("security_id", "ine000000123", TODAY),
    { security_id: "INE000000123" });
});

test("a focus and blur with no typing is not a change", () => {
  assert.equal(bondFactChanged({ kind: "money", value: 2500000,
    original: "2500000" }), false, "a statement value keeps its CAS source");
  assert.equal(bondFactChanged({ kind: "percent", value: 7.4,
    original: "7.4" }), false, "a stored coupon keeps its source");
  assert.equal(bondFactChanged({ kind: "date", value: "2030-02-10",
    original: "2030-02-10" }), false);
  assert.equal(bondFactChanged({ kind: "text", value: "AA", original: "AA" }), false);
  assert.equal(bondFactChanged({ kind: "frequency", value: "Yearly",
    original: "Annual", selected: "Yearly" }), false,
  "the friendlier spelling is the same stored term");
  assert.equal(bondFrequencyOption("Cumulative"), "At maturity");
  assert.equal(bondFactChanged({ kind: "money", value: 2600000,
    original: "2500000" }), true);
  assert.equal(bondFactChanged({ kind: "frequency", value: "At maturity",
    original: "Annual", selected: "At maturity" }), true);
});

test("a cleared term is marked, not left for the label to refill", () => {
  assert.deepEqual(bondFactPatch("coupon_pct", null, TODAY),
    { coupon_pct: null, coupon_source: "cleared", coupon_as_of: TODAY });
  assert.deepEqual(bondFactPatch("maturity", null, TODAY),
    { maturity: "", maturity_source: "cleared", maturity_as_of: TODAY });
});

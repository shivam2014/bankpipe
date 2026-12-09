import test from "node:test";
import assert from "node:assert/strict";

import { bondMaturityItems, bondUpcomingItems, bondWhenText }
  from "./bond-upcoming.js";

const TODAY = "2026-12-09";

const demat = { id: "demat-1", label: "Demat", category: "demat",
  subtype: "equity", number: "IN99990001344321" };
const portfolio = { id: "bonds-1", label: "Bonds", category: "bonds",
  subtype: "bond" };

const future = {
  id: "lot-future", category: "bond", label: "7.40% TEST BOND 10 Feb 2027",
  security_id: "INE000000123", quantity: 2, face_paise: 100000,
  cost_paise: 19900000, maturity: "2027-02-10",
};
const matured = {
  id: "lot-matured", category: "bond", label: "7.40% TEST BOND 10 Feb 2026",
  security_id: "INE000000124", quantity: 1, face_paise: 100000,
  cost_paise: 10000000, maturity: "2026-02-10",
};
const noFace = {
  id: "lot-inferred", category: "bond", label: "TEST BOND 10 Mar 2027",
  security_id: "INE000000125", quantity: 1, cost_paise: 9950000,
  maturity: "2027-03-10",
};
const disposed = { ...future, id: "lot-sold", disposed_at: "2026-01-01" };
const undated = { ...future, id: "lot-undated", label: "TEST UNDATED", maturity: "" };
const share = { id: "share-1", category: "equity", label: "TEST SHARE",
  security_id: "INE000000126", quantity: 10, value_paise: 100000 };

const map = {
  "demat-1": [future, matured, noFace, disposed, undated, share],
  "bonds-1": [{ ...future, id: "lot-folio", maturity: "2028-01-15" }],
};

test("a live future bond is a coming-up item at face value", () => {
  const items = bondUpcomingItems([demat, portfolio], map, TODAY);
  const item = items.find((row) => row.holding.id === "lot-future");
  assert.ok(item, "the future lot is present");
  assert.equal(item.date, "2027-02-10");
  assert.equal(item.days, 63);
  assert.equal(item.value, 200000, "face per unit x units, not the statement value");
  assert.equal(item.name, "TEST BOND");
  assert.equal(item.matured, false);
});

test("a matured or unpaid lot is not a coming-up item", () => {
  const upcoming = bondUpcomingItems([demat], map, TODAY);
  assert.equal(upcoming.some((row) => row.holding.id === "lot-matured"), false);
  const all = bondMaturityItems([demat], map, TODAY);
  const old = all.find((row) => row.holding.id === "lot-matured");
  assert.ok(old);
  assert.equal(old.matured, true);
  assert.equal(old.days, -302);
});

test("a missing face is inferred from cost; a missing date is skipped", () => {
  const upcoming = bondUpcomingItems([demat], map, TODAY);
  const inferred = upcoming.find((row) => row.holding.id === "lot-inferred");
  assert.ok(inferred);
  assert.equal(inferred.value, 10000000, "one unit at the inferred 1,000 face");
  assert.equal(inferred.inferred, true, "the row can say the face was inferred");
  assert.equal(upcoming.some((row) => row.holding.id === "lot-undated"), false);
});

test("a sold lot and a non-bond row stay out", () => {
  const upcoming = bondUpcomingItems([demat], map, TODAY);
  assert.equal(upcoming.some((row) => row.holding.id === "lot-sold"), false);
  assert.equal(upcoming.some((row) => row.holding.id === "share-1"), false);
});

test("a bond portfolio's lot is included, sorted by date", () => {
  const upcoming = bondUpcomingItems([demat, portfolio], map, TODAY);
  assert.equal(upcoming.some((row) => row.holding.id === "lot-folio"), true);
  const dates = upcoming.map((row) => row.date);
  assert.deepEqual([...dates].sort(), dates);
});

test("the row says in N days, today or tomorrow", () => {
  assert.equal(bondWhenText(3), "in 3 days");
  assert.equal(bondWhenText(1), "tomorrow");
  assert.equal(bondWhenText(0), "today");
  assert.equal(bondWhenText(-4), "4 days ago");
});

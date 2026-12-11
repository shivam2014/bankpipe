// The CAS card and the CAS writer read one holdings plan. The seed here is a
// demat that holds one security in two live lots: the merge planner updates one
// lot, while the writer keeps both and refuses the statement's row. Before this
// change the card said "Update 1" and the write changed nothing.
import test from "node:test";
import assert from "node:assert/strict";

import { accountFieldState, planImportChains, planMerge,
  planNetChange } from "./import-flow.js";
import { casReceiptCounts, casReplacePlan } from "./cas-apply.js";

const ISIN = "INE000000031";
const OTHER = "INE000000032";
const BO = "IN99990001344321";
const TODAY = "2026-12-11";

const lot = (over = {}) => ({
  id: 1, security_id: ISIN, label: "9% TEST BOND 31 Dec 2028", category: "bond",
  quantity: 50, cost_paise: 100000, value_paise: 500000,
  purchase_date: "2024-01-01", source: "report", as_of: "2026-09-30", ...over,
});
const existingTwoLots = () => [
  lot(),
  lot({ id: 2, cost_paise: 140000, purchase_date: "2024-06-06" }),
];
const parsed = {
  depository: "CDSL", demat: BO, asOf: "2026-10-31",
  counts: { quarantined: 0 }, printedTotalPaise: null, transactions: [],
  holdings: [{ isin: ISIN, label: "TEST BOND", kind: "bond", category: "bond",
    quantity: 100, valuePaise: 1000000 }],
};
const account = {
  id: "demat-1", label: "Demat · Test DP · …4321", category: "demat",
  subtype: "equity", number: BO,
  meta: JSON.stringify({
    identity_source: "cas", identity_as_of: "2026-09-01",
    holdings_source: "cas", holdings_as_of: "2026-09-30",
  }),
};

function mergeFor(existing, rows = parsed.holdings) {
  return planMerge({
    incoming: { kind: "cas", label: "CDSL CAS", asOf: parsed.asOf,
      identity: { kind: "bo", value: BO }, categories: ["bond"], rows },
    existing: { ...accountFieldState(account, existing), holdings: existing },
    today: TODAY,
  });
}

test("two live lots: the card and the writer both report no update", () => {
  const existing = existingTwoLots();
  const merge = mergeFor(existing);
  // The merge engine alone would claim one update. This is the defect.
  assert.equal(merge.summary.updated, 1);

  const writer = casReplacePlan({ parsed, existing, holdings: parsed.holdings,
    asOf: parsed.asOf, existingAsOf: "2026-09-30", assetId: "demat-1",
    accounts: [BO], route: true, events: [], confirmed: false });
  assert.equal(writer.warnings.length, 1);
  assert.match(writer.warnings[0], /2 live lots/);
  const writtenNet = planNetChange(existing, writer.rows);
  assert.equal(writtenNet.updated, 0);
  assert.equal(writtenNet.kept, 2);

  const chain = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings: existing, contributions: [{
      key: "cas:bo", bundleKey: "cas", family: "cas", label: "CDSL CAS",
      asOf: parsed.asOf, accountKey: BO, identity: { kind: "bo", value: BO },
      rows: parsed.holdings, plan: merge,
      writerRows: writer.rows,
      writerWarnings: [...(merge.relationWarnings || []), ...writer.warnings],
      attributed: false,
    }] }],
    today: TODAY,
  });
  assert.deepEqual(
    { added: chain.net.added, updated: chain.net.updated,
      history: chain.net.history, removed: chain.net.removed },
    { added: writtenNet.added, updated: writtenNet.updated,
      history: writtenNet.history, removed: writtenNet.removed });
  assert.equal(chain.summary.updated, 0,
    "the card's per-file role reads the writer's count");
  assert.match(chain.warnings.join(" "), /2 live lots/);
  assert.doesNotMatch(chain.warnings.join(" "), /changed quantity without a cost/);
});

test("a stale preview count is replaced by the rows the writer stored", () => {
  const before = [lot({ quantity: 12, id: 7 })];
  const after = [lot({ quantity: 12, id: 7 })];
  const expected = { added: 0, updated: 1, history: 0, removed: 0, soldCost: 0 };
  const receipt = casReceiptCounts({ expected, changes: [{ before, after }] });
  assert.equal(receipt.updated, 0, "the write changed nothing");
  assert.equal(receipt.differs, true);
  assert.match(receipt.note, /no holding change/);
  assert.match(receipt.note, /1 updated/);
});

test("a receipt that matches its preview carries no difference note", () => {
  const row = lot({ quantity: 12, id: 8 });
  const receipt = casReceiptCounts({
    expected: { added: 0, updated: 1, history: 0, removed: 0, soldCost: 0 },
    changes: [{ before: [lot({ quantity: 10, id: 8 })], after: [row] }],
  });
  assert.equal(receipt.updated, 1);
  assert.equal(receipt.differs, false);
  assert.equal(receipt.note, "");
});

test("a new row is the only add the writer counts", () => {
  const existing = [lot()];
  const merge = mergeFor(existing, [
    ...parsed.holdings,
    { isin: OTHER, label: "TEST SHARE", kind: "equity", category: "equity",
      quantity: 5, valuePaise: 50000 },
  ]);
  const writer = casReplacePlan({ parsed: {
    ...parsed,
    holdings: [
      ...parsed.holdings,
      { isin: OTHER, label: "TEST SHARE", kind: "equity", category: "equity",
        quantity: 5, valuePaise: 50000 },
    ],
  }, existing, holdings: [{
    isin: OTHER, label: "TEST SHARE", kind: "equity", category: "equity",
    quantity: 5, valuePaise: 50000,
  }], asOf: parsed.asOf, existingAsOf: "2026-09-30", assetId: "demat-1",
  accounts: [BO], route: true, events: [], confirmed: false });
  const chain = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings: existing, contributions: [{
      key: "cas:bo", bundleKey: "cas", family: "cas", label: "CDSL CAS",
      asOf: parsed.asOf, accountKey: BO, identity: { kind: "bo", value: BO },
      rows: parsed.holdings, plan: merge,
      writerRows: writer.rows, writerWarnings: writer.warnings, attributed: false,
    }] }],
    today: TODAY,
  });
  assert.equal(chain.net.added, 1);
  assert.equal(chain.net.updated, 0);
});

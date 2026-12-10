// A payout report has no account line. These tests pin how it finds one: the
// holdings file beside it first, then the demat whose live bonds share its
// ISINs. The writer only fills payout fields; a row or a quantity is never
// created by a payout file.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parseUpcomingCashflowMatrix, parsePayoutReport }
  from "./digifinn-reports.js";
import { groupBundles, matchPayoutAccount, payoutFileIsins }
  from "./import-flow.js";
import { applyPayoutSchedule, previewPayoutSchedule } from "./payout-file.js";
import { escapeHtml } from "./escape.js";

const require = createRequire(import.meta.url);
const XLSX = require("./vendor/xlsx.full.min.js");
const FIXTURES = fileURLToPath(new URL("./fixtures/import/digifinn/",
  import.meta.url));
const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const TODAY = "2026-11-27";

const isin = (n) => `INE${String(n).padStart(9, "0")}`;

function workbookFile(name) {
  const wb = XLSX.read(readFileSync(`${FIXTURES}${name}`), { type: "buffer" });
  const matrix = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],
    { header: 1, raw: true, defval: "" })
    .map((row) => {
      let end = row.length;
      while (end > 0 && row[end - 1] === "") end -= 1;
      return row.slice(0, end);
    });
  const parsed = parseUpcomingCashflowMatrix(matrix, name, TODAY);
  assert.equal(parsed.error, null);
  return {
    kind: "digifinn-cashflow", name, asOf: "", accountKey: "", accountKind: "",
    parsed, rows: [],
    termsByIsin: parsed.groups.map((group) => ({
      isin: group.isin, frequency: group.frequency,
      interestDate: group.interest_date, payoutPaise: group.amount_paise,
      futureInterestPaise: group.future_interest_paise,
      futurePrincipalPaise: group.future_principal_paise,
      yieldPct: group.yield_pct, investmentPaise: group.investment_paise,
      investmentDate: group.investment_date,
    })),
  };
}

function payoutsFile() {
  const parsed = parsePayoutReport(
    readFileSync(`${FIXTURES}upcoming-payouts.csv`, "utf8"),
    "upcoming-payouts.csv");
  assert.equal(parsed.error, undefined);
  return {
    kind: "digifinn-payouts", name: "upcoming-payouts.csv", asOf: "",
    accountKey: "", accountKind: "", parsed, rows: [],
  };
}

// The holdings file beside the cashflow: the same two bonds, one demat.
function holdingsFile(groups, over = {}) {
  return {
    kind: "digifinn-portfolio", name: "holdings-report.xlsx", asOf: TODAY,
    accountKey: "1200000000000001", accountKind: "bo",
    parsed: { identity: {}, demat: "1200000000000001" },
    rows: groups.map((group) => ({
      isin: group.isin, label: group.name || group.isin, category: "bond",
      quantity: group.quantity, costPaise: group.investment_paise,
      purchaseDate: group.investment_date, sourceRow: 1,
    })),
    ...over,
  };
}

function account(id, isins, over = {}) {
  return {
    id, label: `Demat ${id}`, category: "demat", subtype: "equity",
    number: "1200000000000001",
    meta: JSON.stringify({ dp: "DigiFinn", broker_source: "digifinn" }),
    holdings: isins.map((value) => ({
      security_id: value, label: `BOND ${value}`, category: "bond",
      quantity: 10, cost_paise: 10000000, purchase_date: "2026-01-15",
    })),
    ...over,
  };
}

test("the holdings file beside the cashflow keeps one bundle and carries the schedule", () => {
  const cashflow = workbookFile("upcoming-cashflows.xlsx");
  const groups = cashflow.parsed.groups;
  const bundles = groupBundles([holdingsFile(groups), cashflow]);
  assert.equal(bundles.length, 1);
  const bundle = bundles[0];
  assert.equal(bundle.base.kind, "digifinn-portfolio");
  assert.equal(bundle.payout, null, "a payout beside its holdings file is an enrichment");
  assert.equal(bundle.rows.length, groups.length);
  assert.equal(bundle.rows[0].isin, groups[0].isin);
  assert.equal(bundle.rows[0].frequency, "Monthly");
  assert.ok(bundle.rows[0].futureInterestPaise > 0);
  assert.ok(bundle.rows[0].futurePrincipalPaise > 0);
  assert.equal(bundle.rows[0].quantity, 10);
});

test("a cashflow alone is not a row set; it names the ISINs it wants to enrich", () => {
  const bundles = groupBundles([workbookFile("upcoming-cashflows.xlsx")]);
  assert.equal(bundles.length, 1);
  const bundle = bundles[0];
  assert.equal(bundle.base, null);
  assert.ok(bundle.payout);
  assert.equal(bundle.rows.length, 0);
  assert.equal(bundle.payout.groups.length, 2);
  assert.deepEqual(payoutFileIsins(bundle.payout.groups),
    ["INE000000031", "INE000000032"]);
});

test("one demat holding the ISINs is the one home the file attaches to", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const groups = file.parsed.groups;
  const match = matchPayoutAccount({
    groups,
    accounts: [account("demat-a", groups.map((group) => group.isin))],
  });
  assert.equal(match.total, 2);
  assert.equal(match.matches.length, 1);
  assert.equal(match.tie, false);
  assert.equal(match.attachId, "demat-a");
  assert.equal(match.bestId, "demat-a");
});

test("a payout file shares the same overlap rule as a holdings report", () => {
  const file = payoutsFile();
  const groups = file.parsed.groups;
  const match = matchPayoutAccount({
    groups,
    accounts: [account("demat-a", ["INE000000001", "INE000000002"])],
  });
  assert.equal(match.total, 2);
  assert.equal(match.matches[0].hits, 2);
  assert.equal(match.attachId, "demat-a");
});

test("two plausible demats ask and recommend the larger overlap", () => {
  const groups = [1, 2, 3, 4, 5].map((n) => ({ isin: isin(n) }));
  const match = matchPayoutAccount({
    groups,
    accounts: [
      account("demat-a", groups.map((group) => group.isin)),
      account("demat-b", groups.slice(0, 4).map((group) => group.isin)),
    ],
  });
  assert.equal(match.tie, true, "two demats above the bar are never an automatic attach");
  assert.equal(match.attachId, "");
  assert.equal(match.plausible.length, 2);
  assert.equal(match.bestId, "demat-a", "the best overlap leads the choice");
});

test("equal overlap is still a question, never a pick by order", () => {
  const groups = [1, 2].map((n) => ({ isin: isin(n) }));
  const match = matchPayoutAccount({
    groups,
    accounts: [
      account("demat-a", groups.map((group) => group.isin)),
      account("demat-b", groups.map((group) => group.isin)),
    ],
  });
  assert.equal(match.tie, true);
  assert.equal(match.attachId, "");
  assert.equal(match.bestId, "demat-a");
  assert.equal(match.matches.length, 2);
});

test("no demat holding an ISIN leaves the file unplaced", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const match = matchPayoutAccount({
    groups: file.parsed.groups,
    accounts: [account("demat-other", ["INE000000001"])],
  });
  assert.equal(match.matches.length, 0);
  assert.equal(match.attachId, "");
  assert.equal(match.tie, false);
  assert.equal(match.bestId, "");
});

test("a cost record and a fund folio are not custody homes for a payout file", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const isins = file.parsed.groups.map((group) => group.isin);
  const match = matchPayoutAccount({
    groups: file.parsed.groups,
    accounts: [
      account("cost-record", isins, {
        category: "bonds", subtype: "bond",
        meta: JSON.stringify({ cost_only: true }),
      }),
      account("fund-folio", isins, { subtype: "mutual fund",
        number: "999900001234" }),
    ],
  });
  assert.equal(match.matches.length, 0);
  assert.equal(match.attachId, "");
});

test("saving a schedule fills payout fields and never adds or resizes a position", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const groups = file.parsed.groups;
  const positions = [
    { security_id: groups[0].isin, label: "BOND A", category: "bond", quantity: 10,
      cost_paise: 10000000, value_paise: 11000000, payout_paise: 1,
      interest_date: "2020-01-01", returned_paise: null, source: "cas" },
    { security_id: groups[1].isin, label: "BOND B", category: "bond", quantity: 20,
      cost_paise: 20000000, value_paise: 21000000, payout_paise: 2,
      interest_date: "2020-01-01", returned_paise: 0, source: "cas" },
    { security_id: "INE000000099", label: "BOND C", category: "bond", quantity: 5,
      cost_paise: 5000000, value_paise: 5100000, source: "manual" },
  ];
  const applied = applyPayoutSchedule({
    positions, groups, fileName: file.name, source: "cashflow",
    brokerLabel: "DigiFinn", today: TODAY,
  });
  assert.equal(applied.matched, 2);
  assert.equal(applied.rows.length, positions.length, "a payout file never adds a row");
  assert.equal(applied.rows[2], positions[2], "a row outside the file is untouched");
  for (const index of [0, 1]) {
    assert.equal(applied.rows[index].quantity, positions[index].quantity);
    assert.equal(applied.rows[index].cost_paise, positions[index].cost_paise);
    assert.equal(applied.rows[index].label, positions[index].label);
    assert.equal(applied.rows[index].source, positions[index].source);
    assert.equal(applied.rows[index].frequency,
      index === 0 ? "Monthly" : "Quarterly");
    assert.ok(applied.rows[index].future_interest_paise > 0);
    assert.ok(applied.rows[index].future_principal_paise > 0);
  }
  assert.deepEqual(applied.unheld, []);
  assert.equal(applied.meta.payout_source, "DigiFinn Cashflow Future");
  assert.equal(applied.meta.payout_file, "upcoming-cashflows.xlsx");
});

test("saving the same schedule twice changes nothing the second time", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const positions = file.parsed.groups.map((group) => ({
    security_id: group.isin, category: "bond", quantity: group.quantity,
    cost_paise: group.investment_paise,
  }));
  const once = applyPayoutSchedule({
    positions, groups: file.parsed.groups, fileName: file.name,
    source: "cashflow", today: TODAY,
  });
  const twice = applyPayoutSchedule({
    positions: once.rows, groups: file.parsed.groups, fileName: file.name,
    source: "cashflow", today: TODAY,
  });
  assert.equal(twice.matched, once.matched);
  assert.equal(twice.changed, 0);
});

test("an ISIN the account does not hold has no schedule to save and is named", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const groups = file.parsed.groups;
  const positions = [{ security_id: groups[0].isin, label: "BOND A",
    category: "bond", quantity: 10, cost_paise: 10000000 }];
  const applied = applyPayoutSchedule({
    positions, groups, fileName: file.name, source: "cashflow", today: TODAY,
  });
  assert.equal(applied.matched, 1);
  assert.equal(applied.rows.length, 1);
  assert.deepEqual(applied.unheld, [groups[1].isin]);
});

test("a matured row is history, not a home for a new schedule", () => {
  const file = workbookFile("upcoming-cashflows.xlsx");
  const groups = file.parsed.groups;
  const positions = groups.map((group) => ({
    security_id: group.isin, category: "bond", quantity: 0,
    cost_paise: 10000000,
  }));
  const applied = applyPayoutSchedule({
    positions, groups, fileName: file.name, source: "cashflow", today: TODAY,
  });
  assert.equal(applied.matched, 0);
  assert.deepEqual(applied.unheld.sort(), groups.map((group) => group.isin).sort());
});

// --- two lots of one ISIN ---------------------------------------------------

// The cashflow export prints one block per lot, each with the lot's units and
// invested amount. Two blocks of one ISIN are two lots, never one schedule.
function cashflowLots(over = {}) {
  const base = { isin: "INE000000041", frequency: "Monthly Payout",
    interest_date: "2026-12-01", principal_dates: ["2027-06-01"] };
  return [
    { ...base, units: 10, quantity: 10, investment_paise: 10000000,
      investment_date: "2026-01-15", amount_paise: 80000,
      future_interest_paise: 960000, future_principal_paise: 10000000,
      ...over[0] },
    { ...base, units: 25, quantity: 25, investment_paise: 25000000,
      investment_date: "2026-02-10", amount_paise: 200000,
      future_interest_paise: 2400000, future_principal_paise: 25000000,
      ...over[1] },
  ];
}

test("two lots of one ISIN each keep their own schedule, not the last block", () => {
  const groups = cashflowLots();
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT 10", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: groups[1].isin, label: "BOND LOT 25", category: "bond",
      quantity: 25, cost_paise: 25000000 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups, fileName: "upcoming-cashflows.xlsx",
    source: "cashflow", today: TODAY,
  });
  assert.equal(applied.rows[0].payout_paise, 80000, "the 10-unit lot keeps its own payout");
  assert.equal(applied.rows[0].future_interest_paise, 960000);
  assert.equal(applied.rows[0].future_principal_paise, 10000000);
  assert.equal(applied.rows[1].payout_paise, 200000, "the 25-unit lot keeps its own payout");
  assert.equal(applied.rows[1].future_interest_paise, 2400000);
  assert.equal(applied.rows[1].future_principal_paise, 25000000);
  assert.equal(applied.matched, 2);
  assert.equal(applied.changed, 2);
  assert.deepEqual(applied.refused, []);
});

test("two lots that cannot be told apart refuse the block instead of taking the last", () => {
  const groups = cashflowLots({
    0: { units: 10, quantity: 10, investment_paise: 10000000, amount_paise: 80000 },
    1: { units: 10, quantity: 10, investment_paise: 10000000, amount_paise: 120000 },
  });
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT A", category: "bond",
      quantity: 10, cost_paise: 10000000, payout_paise: 1 },
    { security_id: groups[0].isin, label: "BOND LOT B", category: "bond",
      quantity: 10, cost_paise: 10000000, payout_paise: 2 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups, fileName: "upcoming-cashflows.xlsx",
    source: "cashflow", today: TODAY,
  });
  assert.equal(applied.matched, 0, "no lot takes a schedule it cannot prove is its own");
  assert.equal(applied.changed, 0);
  assert.equal(applied.rows[0].payout_paise, 1, "the first lot is left as it was");
  assert.equal(applied.rows[1].payout_paise, 2, "the second lot is left as it was");
  assert.equal(applied.refused.length, 2, "each skipped lot is named once");
  assert.equal(applied.refused[0].isin, groups[0].isin);
  assert.equal(applied.refused[0].message,
    `${groups[0].isin}: BOND LOT A (10 units) was skipped; `
      + "more than one payout block matched it equally.");
  assert.equal(applied.refused[1].message,
    `${groups[0].isin}: BOND LOT B (10 units) was skipped; `
      + "more than one payout block matched it equally.");
});

test("a partial refusal names the lot it skipped, not the lot it saved", () => {
  const groups = cashflowLots({
    0: { units: 10, quantity: 10, investment_paise: 10000000, amount_paise: 80000 },
    1: { units: 30, quantity: 30, investment_paise: 30000000, amount_paise: 240000 },
  });
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT 10", category: "bond",
      quantity: 10, cost_paise: 10000000, payout_paise: 1 },
    { security_id: groups[0].isin, label: "BOND LOT 20", category: "bond",
      quantity: 20, cost_paise: 20000000, payout_paise: 2 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups, fileName: "upcoming-cashflows.xlsx",
    source: "cashflow", today: TODAY,
  });
  assert.equal(applied.matched, 1);
  assert.equal(applied.rows[0].payout_paise, 80000, "the matched lot saves");
  assert.equal(applied.rows[1].payout_paise, 2, "the unmatched lot is untouched");
  assert.equal(applied.refused.length, 1);
  assert.equal(applied.refused[0].message,
    `${groups[0].isin}: BOND LOT 20 (20 units) was skipped; `
      + "no payout block matched its invested amount or units.");
});

test("one lot still takes its one block, unchanged", () => {
  const groups = cashflowLots();
  const applied = applyPayoutSchedule({
    positions: [{ security_id: groups[0].isin, label: "BOND LOT 10",
      category: "bond", quantity: 10, cost_paise: 10000000 }],
    groups, fileName: "upcoming-cashflows.xlsx", source: "cashflow", today: TODAY,
  });
  assert.equal(applied.matched, 1);
  assert.equal(applied.changed, 1);
  assert.deepEqual(applied.refused, []);
  assert.equal(applied.rows[0].payout_paise, 80000);
  assert.equal(applied.rows[0].future_interest_paise, 960000);
});

test("the units-only payouts file matches each lot by its units", () => {
  const parsed = parsePayoutReport([
    '"Date","Issuer","ISIN","Amount","Frequency","Units"',
    '"2026-11-30","TEST BOND","INE000000041","800.00","Monthly Payout","10"',
    '"2026-11-30","TEST BOND","INE000000041","2000.00","Monthly Payout","25"',
  ].join("\n"), "upcoming-payouts.csv");
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.groups.length, 2);
  const positions = [
    { security_id: "INE000000041", label: "BOND LOT 10", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: "INE000000041", label: "BOND LOT 25", category: "bond",
      quantity: 25, cost_paise: 25000000 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups: parsed.groups, fileName: parsed.fileName,
    source: parsed.source, today: TODAY,
  });
  assert.equal(applied.rows[0].payout_paise, 80000);
  assert.equal(applied.rows[1].payout_paise, 200000);
  assert.deepEqual(applied.refused, []);
});

test("the inbox keeps every block of one ISIN so each lot gets its own", () => {
  const groups = cashflowLots();
  const file = { kind: "digifinn-cashflow", name: "upcoming-cashflows.xlsx",
    accountKey: "", accountKind: "", rows: [], trades: [],
    parsed: { groups } };
  const bundles = groupBundles([file]);
  assert.equal(bundles.length, 1);
  const payout = bundles[0].payout;
  assert.ok(payout);
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT 10", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: groups[1].isin, label: "BOND LOT 25", category: "bond",
      quantity: 25, cost_paise: 25000000 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups: payout.groups, fileName: payout.fileName,
    source: payout.source, today: TODAY,
  });
  assert.equal(applied.rows[0].payout_paise, 80000, "the inbox kept the first lot's block");
  assert.equal(applied.rows[1].payout_paise, 200000, "the inbox kept the second lot's block");
  assert.equal(applied.lots, 2, "the plan counts two lots, not one ISIN");
  assert.equal(payout.groups.length, 2);
  assert.deepEqual(payout.isins, [groups[0].isin],
    "the distinct ISIN count is one, not the block count");
});

test("two payout files merge by lot instead of stacking duplicate blocks", () => {
  const [first, second] = cashflowLots();
  const file = (name, groups) => ({ kind: "digifinn-cashflow", name,
    accountKey: "", accountKind: "", rows: [], trades: [], parsed: { groups } });
  const duplicate = groupBundles([
    file("a-upcoming.xlsx", [first, second]),
    file("b-upcoming.xlsx", [{ ...first }, { ...second }]),
  ]);
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].payout.groups.length, 2,
    "the same two snapshots stay two, not four");
  const complementary = groupBundles([
    file("a-upcoming.xlsx", [first]),
    file("b-upcoming.xlsx", [second]),
  ]);
  assert.equal(complementary[0].payout.groups.length, 2,
    "different lots from different files both stay");
});

test("two same-file lots that look identical stay two blocks and refuse", () => {
  const [first] = cashflowLots();
  const file = { kind: "digifinn-cashflow", name: "a-upcoming.xlsx",
    accountKey: "", accountKind: "", rows: [], trades: [],
    parsed: { groups: [{ ...first }, { ...first }] } };
  const bundles = groupBundles([file]);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].payout.groups.length, 2,
    "same-file blocks are never deduped against each other");
  const positions = [
    { security_id: first.isin, label: "LOT A", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: first.isin, label: "LOT B", category: "bond",
      quantity: 10, cost_paise: 10000000 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups: bundles[0].payout.groups, today: TODAY,
  });
  assert.equal(applied.matched, 0, "the writer refuses the indistinguishable pair");
  assert.equal(applied.refused.length, 2);
});

test("a cashflow CSV and a payouts CSV name both files when they conflict", () => {
  const isin = "INE000000041";
  const file = (kind, name, group) => ({ kind, name, accountKey: "",
    accountKind: "", rows: [], trades: [], parsed: { groups: [group] } });
  const cashflow = file("digifinn-cashflow", "a-cashflow.csv", {
    isin, units: null, investment_paise: 10000000, amount_paise: 80000,
    frequency: "Monthly Payout", future_interest_paise: 960000,
    future_principal_paise: 10000000, principal_dates: [] });
  const payouts = file("digifinn-payouts", "b-payouts.csv", {
    isin, units: 10, amount_paise: 80000, frequency: "Monthly Payout" });
  const bundles = groupBundles([cashflow, payouts]);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].payout.groups.length, 2, "both formats survive as blocks");
  const positions = [{ security_id: isin, label: "BOND LOT 10", category: "bond",
    quantity: 10, cost_paise: 10000000 }];
  const applied = applyPayoutSchedule({
    positions, groups: bundles[0].payout.groups, today: TODAY,
  });
  assert.equal(applied.matched, 0);
  assert.equal(applied.refused.length, 1);
  assert.equal(applied.refused[0].message,
    `${isin}: BOND LOT 10 (10 units) was skipped; its invested amount is in `
      + "a-cashflow.csv and its units are in b-payouts.csv, which are different blocks.");
});

test("a later file replaces one prior slot at most once", () => {
  const [first] = cashflowLots();
  const file = (name, groups) => ({ kind: "digifinn-cashflow", name,
    accountKey: "", accountKind: "", rows: [], trades: [], parsed: { groups } });
  const bundles = groupBundles([
    file("a-upcoming.xlsx", [{ ...first }]),
    file("b-upcoming.xlsx", [{ ...first }, { ...first }]),
  ]);
  assert.equal(bundles.length, 1);
  const payout = bundles[0].payout;
  assert.equal(payout.groups.length, 2, "one B block replaces A, the second stays");
  assert.equal(payout.fileName, "b-upcoming.xlsx", "the surviving file is named");
  const positions = [
    { security_id: first.isin, label: "LOT A", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: first.isin, label: "LOT B", category: "bond",
      quantity: 10, cost_paise: 10000000 },
  ];
  const applied = applyPayoutSchedule({
    positions, groups: payout.groups, fileName: payout.fileName,
    source: payout.source, today: TODAY,
  });
  assert.equal(applied.matched, 0, "the writer refuses the indistinguishable pair");
  assert.equal(applied.refused.length, 2);
  assert.equal(applied.meta.payout_file, "b-upcoming.xlsx");
});

test("blocks that differ only in yield or row frequency stay apart", () => {
  const [first] = cashflowLots();
  const file = (name, groups) => ({ kind: "digifinn-cashflow", name,
    accountKey: "", accountKind: "", rows: [], trades: [], parsed: { groups } });
  const byYield = groupBundles([
    file("a.xlsx", [{ ...first, yield_pct: 8.5 }]),
    file("b.xlsx", [{ ...first, yield_pct: 9.5 }]),
  ]);
  assert.equal(byYield[0].payout.groups.length, 2, "yield is part of the snapshot");
  const withRow = { ...first,
    rows: [{ date: "2026-12-01", amount_paise: 80000, frequency: "Monthly Payout" }] };
  const byRowFrequency = groupBundles([
    file("a.xlsx", [{ ...withRow }]),
    file("b.xlsx", [{ ...withRow, rows: [{ ...withRow.rows[0],
      frequency: "Quarterly Payout" }] }]),
  ]);
  assert.equal(byRowFrequency[0].payout.groups.length, 2,
    "a row frequency is part of the schedule");
});

test("the account-page preview counts two lots as the save writes them", () => {
  const groups = cashflowLots();
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT 10", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: groups[1].isin, label: "BOND LOT 25", category: "bond",
      quantity: 25, cost_paise: 25000000 },
  ];
  const preview = previewPayoutSchedule({ positions, groups });
  const applied = applyPayoutSchedule({
    positions, groups, fileName: "upcoming-cashflows.xlsx",
    source: "cashflow", today: TODAY,
  });
  assert.equal(preview.matched, 2);
  assert.equal(preview.matched, applied.matched, "the press count is the saved row count");
  assert.equal(preview.lots, 2);
  assert.equal(preview.frequency, 2);
  assert.equal(preview.next, 2);
  assert.equal(preview.schedule, 2);
  assert.deepEqual(preview.refused, []);
});

test("the preview refuses the same two-lot tie the save refuses", () => {
  const groups = cashflowLots({
    0: { units: 10, quantity: 10, investment_paise: 10000000, amount_paise: 80000 },
    1: { units: 10, quantity: 10, investment_paise: 10000000, amount_paise: 120000 },
  });
  const positions = [
    { security_id: groups[0].isin, label: "BOND LOT A", category: "bond",
      quantity: 10, cost_paise: 10000000 },
    { security_id: groups[0].isin, label: "BOND LOT B", category: "bond",
      quantity: 10, cost_paise: 10000000 },
  ];
  const preview = previewPayoutSchedule({ positions, groups });
  const applied = applyPayoutSchedule({
    positions, groups, fileName: "upcoming-cashflows.xlsx",
    source: "cashflow", today: TODAY,
  });
  assert.equal(preview.matched, 0);
  assert.equal(preview.lots, 2);
  assert.equal(preview.frequency, 0);
  assert.equal(preview.next, 0);
  assert.equal(preview.schedule, 0);
  assert.deepEqual(preview.refused, applied.refused);
  assert.match(preview.refused[0].message, /BOND LOT A \(10 units\) was skipped/);
});

// --- the page wiring --------------------------------------------------------

const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

test("a payout row has one press, and an unplaced file says what to add", () => {
  const status = between("function bpImportPlanStatus", "function bpImportPlanAccountDetails");
  assert.match(status, /if \(plan\.payout\)/);
  assert.match(status, /refused\.map\(\(item\) => item\.message\)/,
    "an ambiguous block names every skipped lot");
  assert.match(status, /label: "Unplaced"/);
  assert.match(status, /No account on file holds these ISINs/);
  assert.match(status, /Which account holds this file\?/);
  assert.doesNotMatch(status, /80%/, "the threshold sentence is gone");
  const suggested = between("function bpImportSuggestedId",
    "function bpImportChoiceHoldingsHtml");
  assert.match(suggested, /if \(bundle\.payout\) return bundle\.match\?\.bestId/,
    "the best overlap is the recommendation, never a silent pick");
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /status\.key === "ready" && plan\.payout && press/,
    "the payout row press waits for the one owner");
  assert.doesNotMatch(actions, /\$\{busy \? " disabled" : ""\}/,
    "the row is absent while the bar is busy, not a disabled button");
  assert.match(actions, /Save \$\{count\} payout schedule/);
  const resolve = between("function bpImportResolvePayout", "function bpImportResolveBroker");
  assert.match(resolve, /matchPayoutAccount\(\{ groups: bundle\.payout\.groups, accounts \}\)/);
  assert.match(resolve, /bundle\.rows = \[\]/, "a payout file never becomes a row set");
  assert.match(resolve, /bundle\.locked = true/);
});

test("the account page counts its payout preview through the writer", () => {
  const preview = between("window.bpCashflowFile = async",
    "window.bpCashflowApply = async");
  assert.match(preview, /previewPayoutSchedule\(\{ positions, groups: parsed\.groups \}\)/);
  assert.match(preview, /preview\.matched/);
  assert.match(preview, /preview\.frequency/);
  assert.doesNotMatch(preview, /const matched = live\.filter/,
    "the preview no longer counts the map's last block");
  assert.doesNotMatch(preview, /category \|\| ""\) === "bond"/,
    "the preview uses the same holdings the save does");
});

test("an unplaced or tied payout file builds its plan without a preview", () => {
  const planSource = [
    between("function bpImportPlanFiles", "function bpImportBundleEntryIds"),
    between("function bpImportPayoutPlan", "function bpImportPlanForBundles"),
  ].join("\n");
  const { bpImportPayoutPlan } = new Function(`${planSource}
    return { bpImportPayoutPlan };`)();
  const statusSource = between("function bpImportPlanStatus",
    "function bpImportCasCreateTargets");
  const { bpImportPlanStatus } = new Function(`${statusSource}
    return { bpImportPlanStatus };`)();
  const group = { key: "payout-plan", accounts: [] };
  const base = { key: "digifinn:optional:upcoming-cashflows.xlsx", files: [],
    payoutPreview: null, targetId: "", needsChoice: false };
  const unplaced = bpImportPayoutPlan(group, { ...base,
    match: { matches: [], plausible: [], tie: false } });
  assert.equal(unplaced.ready, false);
  assert.equal(bpImportPlanStatus(unplaced).label, "Unplaced");
  const tied = bpImportPayoutPlan(group, { ...base,
    match: { matches: [{ id: "a" }, { id: "b" }],
      plausible: [{ id: "a" }, { id: "b" }], tie: true } });
  const tiedStatus = bpImportPlanStatus(tied);
  assert.equal(tied.ready, false);
  assert.equal(tiedStatus.label, "Needs an account");
  assert.equal(tiedStatus.note, "Which account holds this file?");
  assert.equal(tiedStatus.noteDetail, "", "the radio rows carry the counts, not a second note");
  const allSkipped = bpImportPayoutPlan(group, { ...base,
    payoutPreview: { matched: 0, refused: [
      { message: "INE1: first lot was skipped." },
      { message: "INE1: second lot was skipped." }] } });
  const allStatus = bpImportPlanStatus(allSkipped);
  assert.match(allStatus.note, /first lot/);
  assert.match(allStatus.note, /second lot/, "the fail path names every skipped lot");
});

test("the account card names a skipped lot before the press", () => {
  const card = between("window.bpCashflowFile = async",
    "window.bpCashflowApply = async");
  const refusedAt = card.indexOf("preview.refused");
  const pressAt = card.indexOf("Apply payouts to");
  assert.ok(refusedAt >= 0, "the card reads the preview's refusals");
  assert.ok(pressAt > refusedAt, "the skip is above the press");
  assert.match(card, /preview\.refused\.map\(\(item\) => esc\(item\.message\)\)/);
});

test("a skipped lot with angle brackets is escaped on the fail path", () => {
  const source = between("function bpPayoutRefusalHtml",
    "window.bpCashflowFile = async");
  const refusalHtml = new Function("esc", `${source}
    return bpPayoutRefusalHtml;`)(escapeHtml);
  assert.equal(refusalHtml({ refused: [
    { message: "INE1: A <B> (10 units) was skipped." },
    { message: "INE2: C <D> (5 units) was skipped." }] }),
  "INE1: A &lt;B&gt; (10 units) was skipped.<br>"
    + "INE2: C &lt;D&gt; (5 units) was skipped.");
  const card = between("window.bpCashflowFile = async",
    "window.bpCashflowApply = async");
  assert.match(card, /fail\(bpPayoutRefusalHtml\(preview\)\)/);
});

test("the matched-0 apply alert names every skipped lot", () => {
  const apply = between("window.bpCashflowApply = async", "window.bpCashflowCancel");
  const at = apply.indexOf("if (!applied.matched)");
  assert.ok(at >= 0, "the apply path has a zero-match branch");
  const branch = apply.slice(at, apply.indexOf("return;", at));
  assert.match(branch,
    /\(applied\.refused \|\| \[\]\)\.map\(\(item\) => item\.message\)\.join/);
});

test("the payout receipt names every skipped lot past the third", async () => {
  const source = between("async function bpImportFinishPayout",
    "window.bpImportApplyPlan = async");
  const state = { entries: [], choices: {}, acceptAsk: {}, receipts: [] };
  const finish = new Function("bpImportInboxState", "bpImportInboxPrepare",
    "bpImportInboxStatus", `${source}
    return bpImportFinishPayout;`)(
    () => state, async () => {}, () => {});
  const refused = [1, 2, 3, 4].map((n) => ({
    isin: `INE00000000${n}`,
    message: `INE00000000${n}: LOT ${n} (10 units) was skipped; `
      + "no payout block matched its invested amount or units.",
  }));
  await finish({ key: "payout-plan", files: [], bundles: [] },
    { matched: 4, changed: 4, accountLabel: "Demat", unheld: [], refused },
    ["upcoming-cashflows.xlsx"], { silent: true });
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].facts.length, 4,
    "every skipped lot is named, not only the first three");
  assert.equal(state.receipts[0].facts[3], refused[3].message);
});

test("the payout consequence counts lots, not distinct ISINs", () => {
  const consequence = between("function bpImportEntryConsequence",
    "const receipt = plan.head === bundle");
  assert.match(consequence, /const lots = Number\(plan\.payoutLots \|\| 0\)/);
  assert.match(consequence, /matched} of \$\{lots} payout schedule/);
});

test("a saved payout plan leaves the queue and its ready count", () => {
  const apply = between("window.bpImportApplyPlan = async",
    "window.bpImportApplyAll = async");
  assert.match(apply, /if \(plan\.payout\)/);
  assert.match(apply, /bpImportApplyPayout\(plan, opts\)/);
  assert.match(apply, /bpImportFinishPayout\(plan, applied, receiptFiles, opts\)/);
  const finish = between("async function bpImportFinishPayout",
    "window.bpImportApplyPlan = async");
  assert.match(finish, /state\.entries = state\.entries\.filter/);
  assert.match(finish, /bpImportInboxPrepare\(true\)/);
  assert.match(finish, /state\.receipts/);
  assert.match(finish, /schedule.*saved to/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { applyCasEvents, applyCasEventsToPortfolio, casEventKey, casLegacyEventKey,
  casLinkedWrite, casReplacePlan, linkedCostPortfolios, planLinkedSales }
  from "./cas-apply.js";

const ISIN = "INE000000031";
const sale = (over = {}) => ({ isin: ISIN, date: "2026-08-12", type: "SALE",
  description: "SALE", side: "debit", kind: "sale", quantity: 60,
  openingPaise: 10000, creditPaise: 0, debitPaise: 6000, closingPaise: 4000, ...over });
const lot = (over = {}) => ({ security_id: ISIN, label: "TEST BOND", category: "bond",
  quantity: 50, cost_paise: 50000, purchase_date: "2024-01-01",
  as_of: "2026-07-31", value_paise: 500000, ...over });

const demat = { id: "demat-a", label: "Demat A", category: "demat", number: "IN99990001344321" };
const otherDemat = { id: "demat-b", label: "Demat B", category: "demat",
  number: "IN99990005344322" };
const costA = { id: "cost-a", label: "Cost portfolio A", category: "bonds",
  meta: JSON.stringify({ linked_asset: "demat-a" }) };
const costB = { id: "cost-b", label: "Cost portfolio B", category: "bonds",
  meta: JSON.stringify({ linked_asset: "demat-b" }) };

test("the linked cost portfolio is found through the demat link", () => {
  const accounts = [demat, otherDemat, costA, costB];
  const holdings = new Map([
    ["demat-a", [{ security_id: ISIN, category: "bond", quantity: 100 }]],
    ["demat-b", [{ security_id: "INE000000099", category: "bond", quantity: 10 }]],
    ["cost-a", [lot()]],
    ["cost-b", [lot({ security_id: "INE000000099" })]],
  ]);
  const rowsOf = (id) => holdings.get(id) || [];
  assert.deepEqual(linkedCostPortfolios("demat-a", accounts, rowsOf).map((a) => a.id),
    ["cost-a"]);
  assert.deepEqual(linkedCostPortfolios("demat-b", accounts, rowsOf).map((a) => a.id),
    ["cost-b"]);
  assert.deepEqual(linkedCostPortfolios("demat-a", [demat], rowsOf), []);
});

test("a foreign holder's demat does not take the portfolio's sale", () => {
  const called = { ...demat, meta: JSON.stringify({ ucid: "9990001" }) };
  const portfolio = { ...costA, meta: JSON.stringify({ linked_asset: "demat-a",
    ucid: "9990002" }) };
  const accounts = [called, portfolio];
  const holdings = new Map([
    ["demat-a", [{ security_id: ISIN, category: "bond", quantity: 100 }]],
    ["cost-a", [lot()]],
  ]);
  const rowsOf = (id) => holdings.get(id) || [];
  assert.deepEqual(linkedCostPortfolios("demat-a", accounts, rowsOf), [],
    "a different UCID names another holder, so the sale cannot use its lots");
});

test("a disposed lot does not decide which demat a portfolio feeds", () => {
  const OTHER = "INE000000032";
  const portfolio = { id: "cost-a", label: "Cost portfolio A", category: "bonds" };
  const accounts = [demat, otherDemat, portfolio];
  const holdings = new Map([
    ["demat-a", [{ security_id: ISIN, category: "bond", quantity: 100 }]],
    ["demat-b", [{ security_id: OTHER, category: "bond", quantity: 10 }]],
    ["cost-a", [
      { security_id: ISIN, category: "bond", quantity: 0, disposed_at: "2026-08-01" },
      { security_id: OTHER, category: "bond", quantity: 10, cost_paise: 10000 },
    ]],
  ]);
  const rowsOf = (id) => holdings.get(id) || [];
  assert.deepEqual(linkedCostPortfolios("demat-b", accounts, rowsOf).map((a) => a.id),
    ["cost-a"]);
});

test("link inference counts distinct ISINs, not lot occurrences", () => {
  const OTHER_A = "INE000000041";
  const OTHER_B = "INE000000042";
  const portfolio = { id: "cost-a", label: "Cost portfolio A", category: "bonds" };
  const accounts = [demat, otherDemat, portfolio];
  const holdings = new Map([
    ["demat-a", [{ security_id: ISIN, category: "bond", quantity: 1 }]],
    ["demat-b", [
      { security_id: OTHER_A, category: "bond", quantity: 1 },
      { security_id: OTHER_B, category: "bond", quantity: 1 },
    ]],
    ["cost-a", [
      { security_id: ISIN, category: "bond", quantity: 1, cost_paise: 1 },
      { security_id: ISIN, category: "bond", quantity: 1, cost_paise: 1 },
      { security_id: ISIN, category: "bond", quantity: 1, cost_paise: 1 },
      { security_id: OTHER_A, category: "bond", quantity: 1, cost_paise: 1 },
      { security_id: OTHER_B, category: "bond", quantity: 1, cost_paise: 1 },
    ]],
  ]);
  const rowsOf = (id) => holdings.get(id) || [];
  // Three lots of one ISIN used to outvote two other ISINs. Distinct ISINs make
  // demat-b (two ISINs) the home, not demat-a (one ISIN, three lots).
  assert.deepEqual(linkedCostPortfolios("demat-b", accounts, rowsOf).map((a) => a.id),
    ["cost-a"]);
});

test("the linked portfolio consumes lots FIFO and records the sum of their costs", () => {
  const rows = [
    lot({ quantity: 50, cost_paise: 50000, purchase_date: "2024-01-01" }),
    lot({ quantity: 50, cost_paise: 60000, purchase_date: "2024-06-01" }),
    lot({ quantity: 20, cost_paise: 24000, purchase_date: "2024-03-01" }),
  ];
  const plan = applyCasEventsToPortfolio(rows, [sale()], { assetId: "cost-a",
    asOf: "2026-08-31" });
  assert.equal(plan.sold.length, 1);
  assert.equal(plan.sold[0].disposed_quantity, 60);
  assert.equal(plan.sold[0].disposed_cost_paise, 62000);
  assert.equal(plan.sold[0].disposed_type, "sale");
  assert.equal(plan.sold[0].txn_key, casEventKey(sale(), "cost-a"));
  const live = plan.rows.filter((row) => !row.disposed_at);
  const jan = live.find((row) => row.purchase_date === "2024-01-01");
  const mar = live.find((row) => row.purchase_date === "2024-03-01");
  const jun = live.find((row) => row.purchase_date === "2024-06-01");
  assert.equal(jan, undefined);
  assert.equal(mar.quantity, 10);
  assert.equal(mar.cost_paise, 12000);
  assert.equal(jun.quantity, 50);
  assert.equal(jun.cost_paise, 60000);
});

test("a re-import does not consume the linked lots twice", () => {
  const rows = [lot({ quantity: 100, cost_paise: 100000 })];
  const first = applyCasEventsToPortfolio(rows, [sale()], { assetId: "cost-a",
    asOf: "2026-08-31" });
  const again = applyCasEventsToPortfolio(first.rows, [sale()], { assetId: "cost-a",
    asOf: "2026-08-31" });
  assert.equal(again.sold.length, 0);
  assert.equal(again.applied[0].status, "already");
  assert.deepEqual(again.rows, first.rows);
});

test("a lot without a purchase date is left in place with a warning", () => {
  const rows = [
    lot({ quantity: 40, cost_paise: 40000, purchase_date: "2024-01-01" }),
    lot({ quantity: 20, cost_paise: 20000, purchase_date: "" }),
  ];
  const plan = applyCasEventsToPortfolio(rows, [sale({ quantity: 10 })],
    { assetId: "cost-a" });
  assert.equal(plan.sold[0].disposed_cost_paise, 10000);
  assert.equal(plan.rows.find((row) => row.purchase_date === "").quantity, 20);
  assert.match(plan.warnings.join(" "), /no purchase date/i);
});

test("the demat sold cost reconciles to the FIFO cost and the live cost stays whole", () => {
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 120000,
    txn_key: casEventKey(sale(), "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 80000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [sale()], sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(linked.reconciliations.length, 1);
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 134000);
  assert.equal(linked.portfolios[0].plan.sold.length, 1);
});

test("no linked cost portfolio is not an error", () => {
  const sell = sale();
  const dematPlan = { events: [sell], sold: [], rows: [] };
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    portfolios: [] });
  assert.deepEqual(linked.portfolios, []);
  assert.deepEqual(linked.warnings, []);
  assert.deepEqual(linked.reconciliations, []);
});

test("a partial sale scales the live lot's value but not its per-unit face", () => {
  const rows = [lot({ quantity: 100, cost_paise: 110000, value_paise: 1000000,
    face_paise: 10000000 })];
  const plan = applyCasEventsToPortfolio(rows, [sale({ quantity: 60 })],
    { assetId: "cost-a", asOf: "2026-08-31" });
  const live = plan.rows.find((row) => !row.disposed_at);
  assert.equal(live.quantity, 40);
  assert.equal(live.cost_paise, 44000);
  assert.equal(live.value_paise, 400000);
  assert.equal(live.face_paise, 10000000);
});

test("a cost basis that differs from the demat row is surfaced, not overwritten", () => {
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 120000,
    txn_key: casEventKey(sale(), "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 80000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [sale()], sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 134000);
  assert.match(linked.warnings.join(" "),
    /linked cost portfolio holds 440\.00 in cost after the sale/);
});

test("a demat cost that matches the remaining portfolio cost raises no warning", () => {
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 66000,
    txn_key: casEventKey(sale(), "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 44000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [sale()], sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(liveRow.cost_paise, 44000);
  assert.deepEqual(linked.warnings, []);
});

test("a null live demat cost takes the linked portfolio's remaining cost", () => {
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: null,
    txn_key: casEventKey(sale(), "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: null, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [sale()], sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 44000);
  assert.deepEqual(linked.warnings, []);
});

test("a balance-bearing sale reconciles to the linked sold row and only once", () => {
  const event = sale({ quantity: 60, openingPaise: 10000, debitPaise: 6000,
    closingPaise: 4000 });
  const demat = applyCasEvents([{ security_id: ISIN, label: "TEST BOND",
    category: "bond", quantity: 100, cost_paise: 120000, value_paise: 100000,
    as_of: "2026-07-31" }], [event], { asOf: "2026-08-31", assetId: "demat-a" });
  const dematPlan = { ...demat, events: demat.applied };
  assert.equal(casEventKey(demat.applied[0], "demat-a"), demat.sold[0].txn_key);
  const portfolio = { id: "cost-a", label: "Cost portfolio A", category: "bonds" };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: portfolio, rows }] });
  assert.equal(demat.sold[0].disposed_cost_paise, 66000);
  assert.equal(linked.portfolios[0].plan.sold.length, 1);
  assert.equal(linked.reconciliations.length, 1);
  const again = planLinkedSales({ dematPlan: { ...dematPlan, events: dematPlan.events },
    dematAssetId: "demat-a", asOf: "2026-08-31",
    portfolios: [{ account: portfolio, rows: linked.portfolios[0].plan.rows }] });
  assert.equal(again.portfolios[0].plan.sold.length, 0);
  assert.equal(again.portfolios[0].plan.applied[0].status, "already");
});

test("a legacy-keyed sold row still reconciles to the linked FIFO cost", () => {
  const event = sale();
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 72000,
    txn_key: casLegacyEventKey(event, "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 48000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [{ ...event, txn_key: casEventKey(event, "demat-a") }],
    sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 54000);
  assert.equal(linked.reconciliations.length, 1);
});

test("a legacy sold row on file is reconciled through the real plan", () => {
  const ACCOUNT = "1200000000000001";
  const event = sale();
  const legacySold = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 72000,
    txn_key: casLegacyEventKey(event, "demat-a") };
  const live = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 48000, value_paise: 400000, as_of: "2026-08-31" };
  const parsed = { holdings: [], asOf: "2026-08-31", transactions: [event],
    counts: { rows: 0, quarantined: 0 }, printedTotalPaise: null };
  const plan = casReplacePlan({ parsed, existing: [legacySold, live], holdings: [],
    events: [event], assetId: "demat-a", asOf: "2026-08-31", confirmed: true,
    accounts: [ACCOUNT], route: true });
  assert.equal(plan.sold.length, 0);
  assert.equal(plan.rows.find((row) => !row.disposed_at).quantity, 40);
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan: plan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  const sold = plan.rows.find((row) => row.disposed_at);
  assert.equal(sold.disposed_cost_paise, 66000);
  assert.equal(plan.rows.find((row) => !row.disposed_at).cost_paise, 54000);
  assert.equal(linked.reconciliations.length, 1);
});

// --- the fifth review round --------------------------------------------------

test("a null live cost takes the linked remaining cost, not the old sold difference", () => {
  const event = sale();
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 72000,
    txn_key: casLegacyEventKey(event, "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: null, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [{ ...event, txn_key: casEventKey(event, "demat-a") }],
    sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 44000);
  assert.equal(linked.reconciliations.length, 1);
});

test("a sold row with a zero cost does not change a known live cost", () => {
  const event = sale();
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 0,
    txn_key: casEventKey(event, "demat-a") };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 48000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [{ ...event, txn_key: casEventKey(event, "demat-a") }],
    sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 48000);
  assert.equal(linked.reconciliations.length, 1);
});

test("an unscoped legacy sold row is reconciled when it is the only candidate", () => {
  const event = sale();
  const soldRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: 72000,
    txn_key: casLegacyEventKey(event) };
  const liveRow = { security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 40, cost_paise: 48000, value_paise: 400000, as_of: "2026-08-31" };
  const dematPlan = { events: [{ ...event, txn_key: casEventKey(event, "demat-a") }],
    sold: [soldRow], rows: [liveRow, soldRow] };
  const rows = [lot({ quantity: 100, cost_paise: 110000 })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
  assert.equal(soldRow.disposed_cost_paise, 66000);
  assert.equal(liveRow.cost_paise, 54000);
  assert.equal(linked.reconciliations.length, 1);
});

test("two disposed rows with one unscoped legacy key are left alone", () => {
  const event = sale();
  const key = casLegacyEventKey(event);
  const sold = (cost) => ({ security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 60, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", disposed_cost_paise: cost, txn_key: key });
  const check = (first, second) => {
    const soldA = sold(first);
    const soldB = sold(second);
    const live = { security_id: ISIN, label: "TEST BOND", category: "bond",
      quantity: 40, cost_paise: 48000, value_paise: 400000, as_of: "2026-08-31" };
    const dematPlan = { events: [{ ...event, txn_key: casEventKey(event, "demat-a") }],
      sold: [soldA, soldB], rows: [live, soldA, soldB] };
    const rows = [lot({ quantity: 100, cost_paise: 110000 })];
    const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
      asOf: "2026-08-31", portfolios: [{ account: costA, rows }] });
    assert.equal(linked.reconciliations.length, 0);
    assert.match(linked.warnings.join(" "),
      /2 old sold rows share this movement's key/);
    assert.equal(soldA.disposed_cost_paise, first);
    assert.equal(soldB.disposed_cost_paise, second);
    assert.equal(live.cost_paise, 48000);
  };
  check(72000, 50000);
  check(50000, 72000);
});

// The demat plan's reflected sale did not move the demat row, so the linked
// cost record must not move either.
const staleSaleParsed = (holdings, event) => ({
  asOf: "2026-10-31", holdings,
  transactions: [event], counts: { rows: holdings.length, quarantined: 0 },
  printedTotalPaise: holdings.length ? 1000000 : null,
});

test("a reflected stale sale does not reduce the linked cost portfolio", () => {
  const parsed = staleSaleParsed([{ isin: ISIN, label: "TEST BOND", kind: "bond",
    quantity: 100, valuePaise: 1000000 }],
  { isin: ISIN, security: "TEST BOND", date: "2026-10-15", type: "SALE",
    description: "SALE", quantity: 20, openingPaise: 12000, creditPaise: 0,
    debitPaise: 2000, closingPaise: 10000 });
  const existing = [{ security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 150, cost_paise: 150000, value_paise: 1500000,
    as_of: "2026-11-05" }];
  const dematPlan = casReplacePlan({ parsed, existing, holdings: parsed.holdings,
    events: parsed.transactions, asOf: parsed.asOf, existingAsOf: "2026-11-05",
    confirmed: true, assetId: "demat-a" });
  assert.equal(dematPlan.events[0].status, "reflected");
  const rows = [lot({ quantity: 150, cost_paise: 150000, as_of: "2026-11-05" })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-10-31", portfolios: [{ account: costA, rows }] });
  const plan = linked.portfolios[0].plan;
  const live = plan.rows.filter((row) => !row.disposed_at);
  assert.equal(live.length, 1);
  assert.equal(live[0].quantity, 150);
  assert.equal(live[0].cost_paise, 150000);
  assert.equal(plan.sold.length, 0);
  assert.equal(linked.reconciliations.length, 0);
});

test("a reflected stale full sale does not empty the linked cost portfolio", () => {
  const parsed = staleSaleParsed([],
  { isin: ISIN, security: "TEST BOND", date: "2026-10-15", type: "SALE",
    description: "SALE", quantity: 100, openingPaise: 10000, creditPaise: 0,
    debitPaise: 10000, closingPaise: 0 });
  const existing = [{ security_id: ISIN, label: "TEST BOND", category: "bond",
    quantity: 100, cost_paise: 100000, value_paise: 1000000,
    as_of: "2026-11-05" }];
  const dematPlan = casReplacePlan({ parsed, existing, holdings: [],
    events: parsed.transactions, asOf: parsed.asOf, existingAsOf: "2026-11-05",
    confirmed: true, assetId: "demat-a" });
  assert.equal(dematPlan.events[0].status, "reflected");
  const rows = [lot({ quantity: 100, cost_paise: 100000, as_of: "2026-11-05" })];
  const linked = planLinkedSales({ dematPlan, dematAssetId: "demat-a",
    asOf: "2026-10-31", portfolios: [{ account: costA, rows }] });
  const plan = linked.portfolios[0].plan;
  const live = plan.rows.filter((row) => !row.disposed_at);
  assert.equal(live.length, 1);
  assert.equal(live[0].quantity, 100);
  assert.equal(live[0].cost_paise, 100000);
  assert.equal(plan.sold.length, 0);
});

test("the linked write reports consumed units, not the printed sale", () => {
  const rows = [lot({ quantity: 60, cost_paise: 60000 })];
  const event = sale({ quantity: 100, openingPaise: 10000, debitPaise: 10000,
    closingPaise: 0 });
  const plan = applyCasEventsToPortfolio(rows, [event], { assetId: "cost-a",
    asOf: "2026-10-31" });
  assert.equal(plan.sold.length, 1);
  assert.equal(plan.sold[0].disposed_quantity, 100);
  assert.equal(plan.applied[0].matchedQuantity, 60);
  assert.deepEqual(casLinkedWrite(plan), { units: 60, printed: 100, remainder: 40 });
});

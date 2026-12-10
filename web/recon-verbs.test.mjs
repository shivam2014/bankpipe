import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { makeStore, useDemoStore, listHoldings, moveCostSource, reconAccept,
  reconAcceptances, reconFor, setQuantityFromStatement } from "./db.js";
import { planQuantityLots, quantityReceipt, acceptanceReceipt,
  useDematLabel, keepLabel, MOVE_COST_LABEL, INCOMPLETE_LABEL, PRICE_LABEL } from "./recon-verbs.js";
import { reconRows, reconCardHtml } from "./recon-card.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const AS_OF = "2026-10-31";
const BOND = "INE999900272";
const OTHER = "INE999900001";

const bond = (isin, quantity, extra = {}) => ({
  security_id: isin, label: `Bond ${isin}`, category: "bond",
  quantity, cost_paise: null, purchase_date: "2025-05-15", ...extra,
});
const meta = (value) => JSON.stringify(value);

async function seed(accounts, holdings = {}) {
  const store = makeStore(SQL, null);
  await store.open();
  for (const account of accounts) store.createAccount(account);
  for (const [id, rows] of Object.entries(holdings)) {
    store.replaceHoldings(id, rows, AS_OF);
  }
  await useDemoStore(store);
  return store;
}

const base = () => [
  { id: "d1", label: "ICICI demat", category: "demat", subtype: "equity",
    number: "IN99990001344321", meta: meta({ holdings_as_of: AS_OF }) },
  { id: "d2", label: "Motilal demat", category: "demat", subtype: "equity",
    number: "IN99990000987654", meta: meta({ holdings_as_of: AS_OF }) },
  { id: "p1", label: "Motilal portfolio", category: "bonds", subtype: "bond",
    meta: meta({ cost_only: "1", linked_asset: "d1" }) },
];

const withQuantityBreak = () => ({
  d1: [bond(BOND, 14)],
  d2: [],
  p1: [bond(BOND, 10, { cost_paise: 90000 })],
});

const withMissingLot = () => ({
  d1: [bond(OTHER, 5)],
  d2: [bond(BOND, 10)],
  p1: [bond(BOND, 10, { cost_paise: 90000 })],
});

// --- use the demat's quantity ----------------------------------------------

test("a quantity press writes the demat's 14 onto the cost lots and keeps their cost", async () => {
  await seed(base(), withQuantityBreak());
  const result = await reconFor("d1", "2026-12-01");
  const line = result.lines.find((entry) => entry.isin === BOND);
  assert.equal(line.state, "quantity_differs");

  const out = await setQuantityFromStatement({
    assetId: "p1", isin: BOND, quantity: line.custodianQty,
  });
  assert.equal(out.ok, true);
  assert.equal(out.changed.length, 1);
  assert.equal(out.receipt,
    "Wrote 14 units on the cost lots for Bond INE999900272. "
    + "Their cost of ₹900 stays as it was.");

  const [row] = await listHoldings("p1");
  assert.equal(row.quantity, 14);
  assert.equal(row.cost_paise, 90000, "the cost is untouched");
  const after = await reconFor("d1", "2026-12-01");
  assert.equal(after.lines.find((entry) => entry.isin === BOND).state, "matched");
});

test("the quantity planner keeps every lot and states what it will write", () => {
  const plan = planQuantityLots([
    bond(BOND, 4), bond(BOND, 6), bond(OTHER, 2),
  ], BOND, 14);
  assert.equal(plan.ok, true);
  assert.equal(plan.total, 10);
  assert.deepEqual(plan.changed.map((patch) => [patch.from, patch.to]),
    [[6, 10]]);
  assert.deepEqual(planQuantityLots([], BOND, 14), {
    ok: false, reason: "no-lot", total: 0, costPaise: 0, changed: [],
  });
});

// --- keep / incomplete: accepted facts, scoped to one statement date --------

test("Keep 10 records an acceptance that stops the line asking again until the statement date changes", async () => {
  await seed(base(), withQuantityBreak());
  const result = await reconFor("d1", "2026-12-01");
  const kept = await reconAccept("d1", BOND, {
    asOf: result.asOf, reason: "kept-quantity", quantity: 10,
    label: `Bond ${BOND}`,
  });
  assert.equal(kept.reason, "kept-quantity");
  const accepts = await reconAcceptances("d1");
  assert.equal(accepts[BOND].asOf, AS_OF);
  assert.equal(acceptanceReceipt(accepts[BOND]),
    "Kept portfolio 10 units against the statement of 31 Oct 2026 for Bond INE999900272.");

  const rows = reconRows(result, { acceptances: accepts });
  const line = rows.find((entry) => entry.isin === BOND);
  assert.equal(line.accepted, true);
  assert.equal(line.actionable, false);
  const html = reconCardHtml(result, { acceptances: accepts, dismissId: "d1" });
  assert.match(html, /Accepted/);
  assert.doesNotMatch(html, /Keep 10/);
});

test("an acceptance never hides a line from a newer statement", async () => {
  await seed(base(), withQuantityBreak());
  const result = await reconFor("d1", "2026-12-01");
  await reconAccept("d1", BOND, {
    asOf: result.asOf, reason: "kept-quantity", quantity: 10,
  });
  const accepts = await reconAcceptances("d1");
  const newer = { ...result, asOf: "2026-11-30", lines: result.lines.map((line) =>
    ({ ...line, asOf: "2026-11-30" })) };
  const rows = reconRows(newer, { acceptances: accepts });
  const line = rows.find((entry) => entry.isin === BOND);
  assert.equal(line.accepted, false);
  assert.equal(line.actionable, true);
  const html = reconCardHtml(newer, { acceptances: accepts, dismissId: "d1" });
  assert.match(html, /Keep 10/);
});

test("This statement is incomplete accepts a not-settled lot for that statement date only", async () => {
  await seed(base(), withMissingLot());
  const result = await reconFor("d1", "2026-12-01");
  const line = result.lines.find((entry) => entry.isin === BOND);
  assert.equal(line.state, "not_settled");
  await reconAccept("d1", BOND, {
    asOf: result.asOf, reason: "incomplete-statement", label: `Bond ${BOND}`,
  });
  const accepts = await reconAcceptances("d1");
  assert.equal(acceptanceReceipt(accepts[BOND]),
    "Accepted that the statement of 31 Oct 2026 does not list Bond INE999900272.");
  const rows = reconRows(result, { acceptances: accepts });
  assert.equal(rows.find((entry) => entry.isin === BOND).accepted, true);
  const html = reconCardHtml(result, { acceptances: accepts, dismissId: "d1",
    demats: [{ id: "d2", label: "Motilal demat" }] });
  assert.match(html, /Accepted/);
  assert.doesNotMatch(html, /This statement is incomplete/);

  const newer = { ...result, asOf: "2026-11-30", lines: result.lines.map((entry) =>
    ({ ...entry, asOf: "2026-11-30" })) };
  const again = reconCardHtml(newer, { acceptances: accepts, dismissId: "d1",
    demats: [{ id: "d2", label: "Motilal demat" }] });
  assert.match(again, /This statement is incomplete/);
});

// --- the words on each line -------------------------------------------------

test("each line type offers its one verb, and nothing else gets a verb", () => {
  const result = {
    reason: "ok", asset: { id: "d1" }, asOf: AS_OF, total: 3, breaks: 3,
    counts: { matched: 0 },
    lines: [
      { isin: BOND, label: "Bond A", state: "quantity_differs",
        lotQty: 10, custodianQty: 14, costPaise: 90000 },
      { isin: OTHER, label: "Bond B", state: "not_settled", lotQty: 5,
        firstPurchase: "2026-01-01" },
      { isin: "INE999900003", label: "Bond C", state: "cost_missing",
        custodianQty: 7 },
      { isin: "INE999900004", label: "Bond D", state: "in_transit",
        lotQty: 2, firstPurchase: "2026-11-20" },
    ],
  };
  const html = reconCardHtml(result, { dismissId: "d1",
    demats: [{ id: "d2", label: "Motilal demat" }] });
  assert.match(html, new RegExp(useDematLabel(14).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(html, new RegExp(keepLabel(10).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(html, new RegExp(MOVE_COST_LABEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(html, new RegExp(INCOMPLETE_LABEL));
  assert.match(html, new RegExp(PRICE_LABEL));
  assert.equal((html.match(/Move this cost to/g) || []).length, 1);
  assert.equal((html.match(/Add purchase price/g) || []).length, 1);
});

test("a move press re-points the cost file and leaves a receipt", async () => {
  await seed(base(), withMissingLot());
  const out = await moveCostSource("p1", "d2");
  assert.equal(out.ok, true);
  assert.equal(out.receipt,
    "Moved 1 cost lot from ICICI demat to Motilal demat. No holding row changed.");
  const after = await reconFor("d2", "2026-12-01");
  assert.equal(after.lines.find((entry) => entry.isin === BOND).state, "matched");
});

test("the page wires every verb and the cost-file move control", () => {
  const ui = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  for (const handler of ["bpReconUseDemat", "bpReconKeep", "bpReconMoveCost",
    "bpReconIncomplete", "bpReconPrice", "bpCostMove", "bpCostMoveNote"]) {
    assert.match(ui, new RegExp(handler), `${handler} is on the page`);
  }
  assert.match(ui, /reconAcceptances\(id\)/, "the card reads its acceptances");
  assert.match(ui, /const demats = liveDemats\(assets\)/,
    "the move control lists the other demats");
  assert.match(ui, /moveSentence\(plan\)/,
    "the note before the press is the shared sentence");
});

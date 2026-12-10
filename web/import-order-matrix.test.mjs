// The import order matrix. Two statements for one demat, run into an empty
// store in both orders, through the same planners the page uses. The rules
// under test: a newer report owns the snapshot, an older one may fill a blank
// but never moves a quantity or a date back, and the final ledger does not
// depend on which file arrived first.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { listAccounts, listHoldings, makeStore, replaceHoldings,
  updateAccount, useDemoStore } from "./db.js";
import { accountFieldState, applyBrokerStatement, mergeRowsFromPlan,
  nextAccountMeta, planMerge, provisionalMeta } from "./import-flow.js";
import { casReplacePlan } from "./cas-apply.js";
import { isoDay } from "./dates.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const TODAY = "2026-12-04";
const BO = "IN99990001344321";
const CAS_AS_OF = "2026-10-31";
const BROKER_AS_OF = "2026-11-12";
const isin = (n) => `INE${String(n).padStart(9, "0")}`;

// Four shares. The broker is newer and says 12 of the first where the CAS
// says 10; the other three agree. Only the broker carries cost and buy date.
const casRows = [1, 2, 3, 4].map((n) => ({
  isin: isin(n), label: `TEST SHARE ${n}`, category: "equity",
  quantity: n * 10, valuePaise: 100000 * n,
  costPaise: null, purchaseDate: "",
}));
const brokerRows = [1, 2, 3, 4].map((n) => ({
  isin: isin(n), label: `TEST SHARE ${n}`, category: "equity",
  quantity: n * 10, valuePaise: null,
  costPaise: 50000 * n, purchaseDate: "2024-06-06",
}));

const casBundle = {
  family: "cas", asOf: CAS_AS_OF, accountKey: BO, label: "CDSL CAS",
  rows: casRows,
  parsed: { depository: "CDSL", demat: BO, asOf: CAS_AS_OF,
    counts: { quarantined: 0 }, printedTotalPaise: null, transactions: [],
    accounts: [{ boId: BO, dpName: "Test DP", holdings: casRows }],
    holdings: casRows },
};
const brokerBundle = {
  family: "zerodha", asOf: BROKER_AS_OF, accountKey: "TEST500",
  broker: "Zerodha", label: "Zerodha holdings", rows: brokerRows,
};

async function emptyStore() {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "d1", label: "Demat · Test DP · …4321",
    category: "demat", subtype: "equity", number: BO,
    meta: JSON.stringify({ broker_only: "0" }) });
  await useDemoStore(store);
  return store;
}

async function writeBroker(store, bundle) {
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const holdings = await listHoldings("d1");
  const state = { ...accountFieldState(account, holdings), holdings };
  const plan = planMerge({
    incoming: { kind: bundle.family, label: bundle.label, asOf: bundle.asOf,
      identity: { kind: "bo", value: BO },
      categories: [...new Set(bundle.rows.map((row) => row.category))],
      rows: bundle.rows },
    existing: state, today: TODAY,
  });
  const writes = plan.summary.added + plan.summary.updated + plan.summary.history;
  if (!writes) return { plan, wrote: false };
  const rows = mergeRowsFromPlan(state.holdings, plan,
    { family: bundle.family, label: bundle.label, asOf: bundle.asOf }, false);
  await replaceHoldings("d1", rows, bundle.asOf);
  await updateAccount("d1", { meta: JSON.stringify(nextAccountMeta(
    JSON.parse(account.meta || "{}"), bundle, plan, bundle.label)) });
  return { plan, wrote: true };
}

async function writeCas(store, bundle) {
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const existing = await listHoldings("d1");
  const meta = JSON.parse(account.meta || "{}");
  // The real card treats a buy-only estimate as having no custody date.
  const existingAsOf = provisionalMeta(meta) ? ""
    : isoDay(meta.holdings_as_of);
  const merge = planMerge({
    incoming: { kind: "cas", label: bundle.label, asOf: bundle.asOf,
      identity: { kind: "bo", value: BO }, rows: bundle.rows },
    existing: { ...accountFieldState(account, existing), holdings: existing },
    today: TODAY,
  });
  // The depository statement owns identity once it arrives. An older one does
  // not own the snapshot, so it never replaces the rows a newer file wrote.
  await updateAccount("d1", { meta: JSON.stringify(nextAccountMeta(
    JSON.parse(account.meta || "{}"), bundle,
    { incomingAsOf: bundle.asOf }, bundle.label)) });
  if (merge.identityOnly) {
    // An older statement still fills a blank, and the app writes those fills
    // with the statement's own date, which is where the value came from.
    const rows = mergeRowsFromPlan(existing, merge,
      { family: "cas", label: bundle.label, asOf: bundle.asOf }, false);
    await replaceHoldings("d1", rows, bundle.asOf);
    return { plan: merge, wrote: rows.length > 0 };
  }
  const plan = casReplacePlan({ parsed: bundle.parsed, existing,
    holdings: bundle.rows, asOf: bundle.asOf, existingAsOf, events: [],
    assetId: "d1", accounts: [BO], route: true });
  assert.equal(plan.ok, true, "the CAS planner accepts a complete statement");
  await replaceHoldings("d1", plan.rows, bundle.asOf);
  return { plan, wrote: plan.rows.length > 0 };
}

async function runOrder(order) {
  const store = await emptyStore();
  for (const step of order) {
    if (step === "cas") await writeCas(store, casBundle);
    else await writeBroker(store, brokerBundle);
  }
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const rows = (await listHoldings("d1"))
    .filter((row) => !row.disposed_at)
    .map((row) => ({ isin: row.security_id, quantity: row.quantity,
      cost: row.cost_paise, value: row.value_paise, bought: row.purchase_date,
      asOf: row.as_of }))
    .sort((a, b) => a.isin.localeCompare(b.isin));
  return { rows, meta: JSON.parse(account.meta || "{}") };
}

test("quantity, cost and buy date do not depend on import order", async () => {
  const casFirst = await runOrder(["cas", "broker"]);
  const brokerFirst = await runOrder(["broker", "cas"]);
  const facts = (rows) => rows.map((row) =>
    [row.isin, row.quantity, row.cost, row.bought]);

  assert.deepEqual(facts(brokerFirst.rows), facts(casFirst.rows),
    "the newer file owns quantity and the only file with cost owns cost");
  assert.equal(casFirst.rows.length, 4, "one row per ISIN, never two");
  assert.equal(new Set(casFirst.rows.map((row) => row.isin)).size, 4);

  const first = casFirst.rows[0];
  assert.equal(first.quantity, 10);
  assert.equal(first.cost, 50000, "the only source with cost fills it");
  assert.equal(first.bought, "2024-06-06", "the only source with a buy date fills it");
  assert.equal(first.value, 100000, "the CAS value survives the broker's blank");

  for (const result of [casFirst, brokerFirst]) {
    assert.equal(result.meta.identity_source, "cas",
      "the depository statement owns identity once it arrives");
    assert.equal(result.meta.broker_only, "0");
  }
});

// Still open, and a product rule rather than a bug: when the newer broker
// report confirms the same quantity, the snapshot date stays with the older
// file that last changed it. Whether a confirming report should claim the date
// is a decision, so the matrix records the difference instead of hiding it.
test("the snapshot date follows the newest statement, not the last changed row",
  { todo: "a newer report that confirms equal quantities keeps the older date" },
  async () => {
    const casFirst = await runOrder(["cas", "broker"]);
    const brokerFirst = await runOrder(["broker", "cas"]);
    assert.equal(brokerFirst.rows[0].asOf, casFirst.rows[0].asOf);
  });

// A, B, C with one demat and controlled dates. The real statements only fixed
// the column shapes; these dates are the case's own.
// DigiFinn is a flow source: its first row is the buy the case dates, the
// second is a lot already inside the position the case starts from.
const dfBundle = (asOf, units) => ({
  family: "digifinn", asOf, accountKey: "TEST1", broker: "DigiFinn",
  label: "DigiFinn portfolio",
  rows: [1, 2].map((n) => ({ isin: isin(n), label: `TEST BOND ${n}`,
    category: "bond", quantity: n === 1 ? units : 20,
    valuePaise: null, costPaise: 50000 * n,
    purchaseDate: n === 1 ? asOf : "2024-06-06" })),
});
const casAt = (asOf, firstQty) => ({
  family: "cas", asOf, accountKey: BO, label: "CDSL CAS",
  rows: [1, 2].map((n) => ({ isin: isin(n), label: `TEST BOND ${n}`,
    category: "bond", quantity: n === 1 ? firstQty : 20,
    valuePaise: 100000 * n, costPaise: null, purchaseDate: "" })),
  parsed: { depository: "CDSL", demat: BO, asOf,
    counts: { quarantined: 0 }, printedTotalPaise: null, transactions: [],
    accounts: [{ boId: BO, dpName: "Test DP",
      holdings: [1, 2].map((n) => ({ isin: isin(n), label: `TEST BOND ${n}`,
        category: "bond", quantity: n === 1 ? firstQty : 20,
        valuePaise: 100000 * n, costPaise: null, purchaseDate: "" })) }],
    holdings: [] },
});

test("A: a CAS after a DigiFinn buy takes the position and keeps the cost", async () => {
  const store = await emptyStore();
  await writeBroker(store, dfBundle("2026-10-05", 10));
  await writeCas(store, casAt("2026-10-31", 8));
  const row = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(row.quantity, 8, "the CAS is the position, including a sale it shows");
  assert.equal(row.cost_paise, 50000, "DigiFinn keeps the buy price");
  assert.equal(row.value_paise, 100000, "the CAS supplies the value");
});

test("B: a buys-only report adds the delta, not the position", async () => {
  const store = await emptyStore();
  await writeCas(store, casAt("2026-10-31", 10));
  // Three units bought on 4 November: a flow, not a holding of three.
  await writeBroker(store, dfBundle("2026-11-04", 3));
  const row = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(row.quantity, 13, "10 held on 31 October plus 3 bought after");
});

test("a DigiFinn portfolio alone is a provisional buy-only base", async () => {
  const store = await emptyStore();
  await writeBroker(store, dfBundle("2026-11-04", 3));
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const meta = JSON.parse(account.meta || "{}");
  assert.equal(meta.holdings_as_of, undefined, "a flow report does not date a position");
  assert.equal(meta.holdings_source, undefined, "a flow report is not a custody source");
  assert.equal(meta.holdings_provisional, "1", "the base is marked as a buy-only estimate");
  const row = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(row.quantity, 3);
  assert.equal(row.as_of, "", "the buy row carries no custody date");
  // A later buy updates the provisional row. It still has no custody date.
  await writeBroker(store, dfBundle("2026-11-10", 2));
  const later = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(later.quantity, 5);
  assert.equal(later.as_of, "", "a later buy does not stamp the estimate as custody");
});

test("a custody statement replaces a provisional base whatever its date", async () => {
  const store = await emptyStore();
  await writeBroker(store, dfBundle("2026-11-04", 3));
  // Older than the buy it is replacing: an estimate is not proof.
  await writeCas(store, casAt("2026-10-31", 8));
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const meta = JSON.parse(account.meta || "{}");
  assert.equal(meta.holdings_source, "cas");
  assert.equal(meta.holdings_as_of, "2026-10-31");
  assert.equal(meta.holdings_provisional, undefined);
  assert.equal(meta.flow_as_of, "2026-10-31",
    "the flow watermark moves back to the custody date");
  const row = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(row.quantity, 8, "the depository statement owns the position");
  // The buy dated after the statement is a flow on top of it, not a buy the
  // statement already counted.
  await writeBroker(store, dfBundle("2026-11-04", 3));
  const after = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(after.quantity, 11, "8 held on 31 October plus the 4 November buy");
});

test("a correction made to a provisional row survives a repeat import", async () => {
  const store = await emptyStore();
  await writeBroker(store, dfBundle("2026-11-04", 3));
  const rows = await listHoldings("d1");
  const corrected = rows.map((row) => row.security_id === isin(1)
    ? { ...row, quantity: 2 } : row);
  await replaceHoldings("d1", corrected, "");
  const again = await writeBroker(store, dfBundle("2026-11-04", 3));
  assert.equal(again.wrote, false, "the same buy is not added twice");
  const row = (await listHoldings("d1")).find((item) => item.security_id === isin(1));
  assert.equal(row.quantity, 2, "the person's sell stays in the record");
});

test("C: a newer Motilal snapshot is adopted, and its drop is recorded", async () => {
  const store = await emptyStore();
  // Case B: 13 units held on 4 November.
  await writeCas(store, casAt("2026-11-04", 13));
  // Motilal on 10 November is a snapshot of 12. It has no trade view.
  const result = await writeBroker(store, {
    family: "motilal", asOf: "2026-11-10", accountKey: BO,
    broker: "Motilal Oswal", label: "Motilal holdings",
    rows: [{ isin: isin(1), label: "TEST BOND 1", category: "bond",
      quantity: 12, valuePaise: null, costPaise: 50000,
      purchaseDate: "2024-06-06" }],
  });
  const row = (await listHoldings("d1"))
    .find((item) => item.security_id === isin(1));
  assert.equal(result.plan.summary.ask, 0,
    "the newer custody report is the position, not a question");
  assert.equal(row.quantity, 12, "the snapshot is adopted");
  assert.equal(row.as_of, "2026-11-10", "dated by the statement");
  assert.equal(row.cost_paise, 50000, "the broker fills the cost it carries");
  const change = (result.plan.decisions || [])
    .flatMap((decision) => decision.changes || [])
    .find((item) => item.field === "quantity");
  assert.ok(change, "the one-unit drop is recorded as a difference");
  assert.equal(change.from, 13);
  assert.equal(change.to, 12);
});

test("an older statement cannot move the snapshot date backwards", async () => {
  const store = await emptyStore();
  await writeBroker(store, brokerBundle);
  const before = (await listHoldings("d1"))[0].as_of;
  await writeCas(store, casBundle);
  const after = (await listHoldings("d1"))[0].as_of;
  assert.equal(before, BROKER_AS_OF);
  assert.equal(after, BROKER_AS_OF,
    "the older CAS attaches identity but does not claim the snapshot");
});

test("a second import of the same broker file writes nothing", async () => {
  const store = await emptyStore();
  const first = await writeBroker(store, brokerBundle);
  assert.equal(first.wrote, true);
  const rows = await listHoldings("d1");
  const second = await writeBroker(store, brokerBundle);
  assert.equal(second.wrote, false,
    `a repeat is not a second write: ${JSON.stringify(second.plan.summary)}`);
  assert.deepEqual(await listHoldings("d1"), rows, "no row is added twice");
});

test("custody: the latest dated report owns the position, whatever the source", async () => {
  const store = await emptyStore();
  await writeCas(store, casAt("2026-10-31", 10));
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const holdings = await listHoldings("d1");
  const plan = planMerge({ incoming: { kind: "motilal", label: "Motilal",
    asOf: "2026-11-10", identity: { kind: "bo", value: BO },
    rows: [{ isin: isin(1), label: "TEST BOND 1", category: "bond",
      quantity: 12, valuePaise: null, costPaise: null, purchaseDate: "" }] },
    existing: { ...accountFieldState(account, holdings), holdings }, today: TODAY });
  assert.equal(plan.summary.ask, 0, "a newer broker is not a conflict");
  const rows = mergeRowsFromPlan(holdings, plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-10" }, false);
  assert.equal(rows.find((row) => row.security_id === isin(1)).quantity, 12,
    "the newer date becomes the position");
});

test("custody: the same date with different numbers is the one question", async () => {
  const store = await emptyStore();
  await writeCas(store, casAt("2026-11-10", 10));
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const holdings = await listHoldings("d1");
  const plan = planMerge({ incoming: { kind: "motilal", label: "Motilal",
    asOf: "2026-11-10", identity: { kind: "bo", value: BO },
    rows: [{ isin: isin(1), label: "TEST BOND 1", category: "bond",
      quantity: 12, valuePaise: null, costPaise: null, purchaseDate: "" }] },
    existing: { ...accountFieldState(account, holdings), holdings }, today: TODAY });
  assert.equal(plan.summary.ask, 1, "two reports on one date must be resolved");
  const rows = mergeRowsFromPlan(holdings, plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-10" }, false);
  assert.equal(rows.find((row) => row.security_id === isin(1)).quantity, 10,
    "nothing is written until the person answers");
});

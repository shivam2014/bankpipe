import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { makeStore } from "./db.js";
import { applyHoldingsFile } from "./holdings-file.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const account = (store, id) =>
  store.query("SELECT * FROM account WHERE id=?", [id])[0];

const manual = { security_id: "INE000000001",
  label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
  cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01",
  rating: "AA" };
const fileRow = { security_id: "INE000000001",
  label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
  cost_paise: 200000, value_paise: 1200000, purchase_date: "2024-06-06",
  rating: "AAA" };
const dropped = { security_id: "INE000000002", label: "8.00% DROPPED BOND",
  category: "bond", quantity: 4, cost_paise: 40000, value_paise: 40000 };
const sold = { security_id: "INE000000003", label: "7.00% SOLD BOND",
  category: "bond", quantity: 0, cost_paise: 0, value_paise: 0,
  disposed_at: "2026-08-12", disposed_quantity: 4, disposed_type: "sale",
  disposed_source: "CAS", disposed_reason: "SALE" };

test("a plain holdings file declines and accepts through the store writer", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "plain-file", label: "Bonds", category: "bonds" });
  store.upsertHolding("plain-file", manual);
  store.replaceHoldings("plain-file", [dropped, sold], "2026-09-30",
    { caller: "test seed" });
  const acct = account(store, "plain-file");

  const declined = await applyHoldingsFile({ store, account: acct,
    rows: [fileRow], file: "holdings.xlsx", asOf: "2026-11-12",
    defaultCategory: "bond", acceptAsk: false });
  assert.equal(declined.plan.summary.ask, 1);
  let rows = store.listHoldings("plain-file");
  assert.equal(rows.length, 2, "the file drops the report row it does not name");
  const kept = rows.find((row) => row.security_id === "INE000000001");
  assert.equal(kept.quantity, 8);
  assert.equal(kept.cost_paise, 150000);
  assert.equal(kept.value_paise, 700000);
  assert.equal(kept.rating, "AA");
  assert.equal(kept.source, "manual");
  assert.equal(kept.adopted_at, "");
  assert.ok(rows.some((row) => row.security_id === "INE000000003" && row.disposed_at),
    "a disposal stays history");

  const accepted = await applyHoldingsFile({ store, account: acct,
    rows: [fileRow], file: "holdings.xlsx", asOf: "2026-11-12",
    defaultCategory: "bond", acceptAsk: true });
  assert.equal(accepted.plan.summary.ask, 1);
  rows = store.listHoldings("plain-file");
  const written = rows.find((row) => row.security_id === "INE000000001");
  assert.equal(written.quantity, 10);
  assert.equal(written.cost_paise, 200000);
  assert.equal(written.value_paise, 1200000);
  assert.equal(written.rating, "AAA");
  assert.equal(written.source, "manual");
  assert.equal(written.adopted_at, "2026-11-12");
  assert.ok(rows.some((row) => row.security_id === "INE000000003" && row.disposed_at),
    "the disposal survives the accepted replace too");
});

test("a matching holdings file leaves a hand-entered row manual and unadopted", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "plain-same", label: "Bonds", category: "bonds" });
  store.upsertHolding("plain-same", manual);
  const acct = account(store, "plain-same");
  const same = await applyHoldingsFile({ store, account: acct,
    rows: [{ ...manual, rating: "AA" }], file: "holdings.xlsx",
    asOf: "2026-11-12", defaultCategory: "bond", acceptAsk: false });
  assert.equal(same.plan.summary.ask, 0);
  const [row] = store.listHoldings("plain-same");
  assert.equal(row.source, "manual");
  assert.equal(row.adopted_at, "");
  assert.equal(row.quantity, 8);
});

test("a statement account keeps its hand-entered row out of a plain holdings file", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "cas-file", label: "Demat", category: "demat",
    meta: JSON.stringify({ holdings_source: "cas", holdings_as_of: "2026-09-30" }) });
  store.upsertHolding("cas-file", { ...manual, adopted_at: "2026-10-01" });
  store.replaceHoldings("cas-file", [{
    security_id: "INE000000002", label: "8.00% REPORT BOND", category: "bond",
    quantity: 5, cost_paise: 40000, value_paise: 50000, source_row: 2,
  }], "2026-09-30", { caller: "test seed" });
  const acct = account(store, "cas-file");
  const applied = await applyHoldingsFile({ store, account: acct,
    rows: [fileRow, { security_id: "INE000000002", label: "8.00% REPORT BOND",
      category: "bond", quantity: 8, cost_paise: 60000, value_paise: 80000 }],
    asOf: "2026-11-12",
    snapshot: { fileAsOf: "2026-11-12", statementAsOf: "2026-09-30" } });
  assert.equal(applied.plan.manualKept, 1);
  const rows = store.listHoldings("cas-file");
  const kept = rows.find((row) => row.security_id === "INE000000001");
  assert.equal(kept.quantity, 8);
  assert.equal(kept.cost_paise, 150000);
  assert.equal(kept.value_paise, 700000);
  assert.equal(kept.rating, "AA");
  assert.equal(kept.source, "manual");
  assert.equal(kept.adopted_at, "2026-10-01");
  assert.equal(rows.find((row) => row.security_id === "INE000000002").quantity, 8);
});

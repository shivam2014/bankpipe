import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { makeStore, useDemoStore, listAccounts, listHoldings, moveCostSource,
  reconFor } from "./db.js";
import { moveCostPlan, moveSentence, moveReceipt, costSourceDate } from "./cost-move.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const AS_OF = "2026-10-31";
const MOVED = "INE999900272";
const OWN = "INE999900001";

const bond = (isin, quantity, extra = {}) => ({
  security_id: isin, label: `Bond ${isin}`, category: "bond",
  quantity, cost_paise: 100000, purchase_date: "2025-05-15", ...extra,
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
  { id: "icici", label: "ICICI demat", category: "demat", subtype: "equity",
    number: "IN99990001344321", meta: meta({ holdings_as_of: AS_OF }) },
  { id: "motilal", label: "Motilal demat", category: "demat", subtype: "equity",
    number: "IN99990000987654", meta: meta({ holdings_as_of: AS_OF }) },
  { id: "cost-file", label: "MINENDER BHALLA cost", category: "bonds",
    subtype: "bond",
    meta: meta({ cost_only: "1", linked_asset: "icici",
      linked_label: "ICICI demat",
      cost_source: "Motilal Oswal Portfolio Holding Summary",
      cost_as_of: "2026-11-25" }) },
];

const rows = () => ({
  icici: [bond(OWN, 5, { cost_paise: null, value_paise: 500000,
    purchase_date: "", as_of: AS_OF })],
  motilal: [bond(MOVED, 10, { cost_paise: null, value_paise: 1000000,
    purchase_date: "", as_of: AS_OF })],
  "cost-file": [bond(MOVED, 10)],
});

// --- the move ---------------------------------------------------------------

test("a cost file imported into A, moved to B, leaves A without those positions and gives B their cost; no holding row changes", async () => {
  await seed(base(), rows());
  const before = {
    icici: await listHoldings("icici"),
    motilal: await listHoldings("motilal"),
    file: await listHoldings("cost-file"),
  };
  const out = await moveCostSource("cost-file", "motilal");
  assert.equal(out.ok, true);
  assert.equal(out.receipt,
    "Moved 1 cost lot from ICICI demat to Motilal demat. No holding row changed.");

  assert.deepEqual(await listHoldings("icici"), before.icici,
    "the ICICI holding rows are unchanged");
  assert.deepEqual(await listHoldings("motilal"), before.motilal,
    "the Motilal holding rows are unchanged");
  assert.deepEqual(await listHoldings("cost-file"), before.file,
    "the cost lots themselves are not duplicated or edited");

  const a = await reconFor("icici", "2026-12-01");
  assert.equal(a.lines.some((line) => line.isin === MOVED), false,
    "A's reconcile no longer lists the moved lots");
  const b = await reconFor("motilal", "2026-12-01");
  assert.equal(b.lines.find((line) => line.isin === MOVED)?.state, "matched",
    "B's reconcile now reads the lots as its cost");

  const back = await moveCostSource("cost-file", "icici");
  assert.equal(back.ok, true);
  const restored = await reconFor("icici", "2026-12-01");
  assert.equal(restored.lines.find((line) => line.isin === MOVED)?.state,
    "not_settled", "moving back restores the original finding");
});

test("a move onto a target whose own rows carry cost is refused and names those rows", async () => {
  await seed(base(), { ...rows(),
    motilal: [bond(MOVED, 10, { cost_paise: 70000 })] });
  const before = await listHoldings("motilal");
  const out = await moveCostSource("cost-file", "motilal");
  assert.equal(out.ok, false);
  assert.equal(out.message,
    "Motilal demat already holds cost on its own rows for Bond " + MOVED
    + ". Nothing was moved, so the two cost bases cannot double up.");
  assert.deepEqual(await listHoldings("motilal"), before, "the target is untouched");
  const source = (await listAccounts()).find((account) => account.id === "cost-file");
  assert.equal(JSON.parse(source.meta).linked_asset, "icici",
    "the file stays where it was");
});

test("a move to an account that already carries cost for a shared ISIN is refused, not merged", async () => {
  await seed([
    ...base(),
    { id: "other-file", label: "Other cost file", category: "bonds", subtype: "bond",
      meta: meta({ cost_only: "1", linked_asset: "motilal" }) },
  ], { ...rows(), "other-file": [bond(MOVED, 4)] });
  const before = (await listHoldings("cost-file")).map((row) => ({ ...row }));
  const out = await moveCostSource("cost-file", "motilal");
  assert.equal(out.ok, false);
  assert.match(out.message,
    /Motilal demat already holds cost for this bond from Other cost file/);
  assert.deepEqual(await listHoldings("cost-file"), before,
    "the refusal writes nothing");
  const account = (await listAccounts()).find((a) => a.id === "cost-file");
  assert.equal(JSON.parse(account.meta).linked_asset, "icici",
    "the source stays linked where it was");
});

test("the sentence before the press names both accounts and says what stays", () => {
  const plan = moveCostPlan({
    source: base()[2],
    sourceLots: [bond(MOVED, 10)],
    target: base()[1],
    fromAccount: base()[0],
    targetCosts: [],
  });
  assert.equal(plan.ok, true);
  assert.equal(moveSentence(plan),
    "Move 1 cost lot (as of 25 Nov 2026) from ICICI demat to Motilal demat? "
    + "Both accounts keep every holding row; only the cost's home changes.");
  assert.equal(moveReceipt(plan),
    "Moved 1 cost lot from ICICI demat to Motilal demat. No holding row changed.");
});

test("a cost source cannot move to itself or to a fund folio", () => {
  const self = moveCostPlan({ source: base()[2], sourceLots: [bond(MOVED, 10)],
    target: base()[0], targetCosts: [] });
  assert.equal(self.ok, false);
  const folio = moveCostPlan({ source: base()[2], sourceLots: [bond(MOVED, 10)],
    target: { id: "folio", label: "Folio", category: "demat", subtype: "mutual fund",
      number: "TESTFOLIO" }, targetCosts: [] });
  assert.equal(folio.ok, false);
});

test("the source date is the report's date, not the import day", () => {
  assert.equal(costSourceDate(base()[2]), "2026-11-25");
  assert.equal(costSourceDate({ meta: meta({ cost_at: "2026-11-26" }) }), "2026-11-26");
  assert.equal(costSourceDate({ meta: "{" }), "");
});

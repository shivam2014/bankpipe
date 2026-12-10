import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { makeStore, useDemoStore, listAccounts, listHoldings, moveDealerCost,
  costSources, reconFor } from "./db.js";
import { pricedIsins, mergeCostSource, dealerMoveSentence } from "./cost-sources.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const AS_OF = "2026-10-31";
const BOND = "INE999900272";
const OWN = "INE999900001";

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
  { id: "icici", label: "ICICI demat", category: "demat", subtype: "equity",
    number: "IN99990001344321", holder: "BABITA BHALLA",
    meta: meta({ holdings_as_of: AS_OF, ucid: "9999002",
      report_holder: "MINENDER BHALLA",
      cost_source: "Motilal Oswal Portfolio Holding Summary",
      cost_file: "motilal-portfolio.pdf", cost_as_of: "2026-11-25",
      broker_source: "motilal" }) },
  { id: "motilal", label: "Motilal demat", category: "demat", subtype: "equity",
    number: "IN99990000987654", holder: "MINENDER BHALLA",
    meta: meta({ holdings_as_of: AS_OF, ucid: "9999002" }) },
];

const rows = () => ({
  icici: [bond(BOND, 10, { cost_paise: 90000, purchase_date: "2024-06-06" }),
    bond(OWN, 5, { cost_paise: 50000, value_paise: 500000, purchase_date: "2024-01-01" })],
  motilal: [bond(BOND, 10, { value_paise: 1000000 }),
    bond(OWN, 5, { value_paise: 500000 })],
});

test("a report written into a demat's own rows appears as a source and moves to another demat", async () => {
  await seed(base(), rows());
  const sources = await costSources("icici");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].label, "Motilal Oswal Portfolio Holding Summary");
  assert.equal(sources[0].asOf, "2026-11-25");
  assert.deepEqual(sources[0].isins.sort(), [OWN, BOND].sort(),
    "the backfill names the bonds the report priced");

  const out = await moveDealerCost("icici", sources[0].id, "motilal");
  assert.equal(out.ok, true);
  assert.equal(out.receipt,
    "Moved the Motilal Oswal Portfolio Holding Summary cost, 2 lots, "
    + "from ICICI demat to Motilal demat. The ICICI demat rows keep their units and value.");

  const icici = await listHoldings("icici");
  const moved = icici.find((row) => row.security_id === BOND);
  assert.equal(moved.quantity, 10, "the row keeps its units");
  assert.equal(moved.cost_paise, null, "the cost leaves the row");
  const own = icici.find((row) => row.security_id === OWN);
  assert.equal(own.cost_paise, null);
  assert.equal(own.value_paise, 500000, "the value stays on the row");

  const motilal = await listHoldings("motilal");
  assert.deepEqual(motilal.map((row) => row.cost_paise), [null, null],
    "the target's own rows are unchanged");

  const costFile = (await listAccounts()).find((account) =>
    account.category === "bonds" && JSON.parse(account.meta).linked_asset === "motilal");
  assert.ok(costFile, "a cost file now holds the report");
  const lots = await listHoldings(costFile.id);
  assert.deepEqual(lots.map((row) => [row.security_id, row.cost_paise]),
    [[BOND, 90000], [OWN, 50000]].sort());
  assert.equal((await reconFor("motilal", "2026-12-01")).reason, "ok");
  assert.equal((await reconFor("icici", "2026-12-01")).lines
    .some((line) => line.isin === BOND), false, "the ICICI card loses the false line");
});

test("an existing spliced report without a setting is backfilled from the account's own source and date", async () => {
  await seed(base(), rows());
  const first = await costSources("icici");
  assert.equal(first.length, 1);
  const second = await costSources("icici");
  assert.deepEqual(second.map((source) => source.id), first.map((source) => source.id),
    "the backfilled marker is stored once");
  const stored = (await costSources("icici"))[0];
  assert.equal(stored.file, "motilal-portfolio.pdf");
  assert.equal(stored.holder, "MINENDER BHALLA");
  assert.equal(stored.ucid, "9999002");
});

test("the move refuses when the target already carries cost for the same bond", async () => {
  await seed(base(), { ...rows(),
    motilal: [bond(BOND, 10, { cost_paise: 70000 }), bond(OWN, 5)] });
  const [source] = await costSources("icici");
  const before = await listHoldings("icici");
  const out = await moveDealerCost("icici", source.id, "motilal");
  assert.equal(out.ok, false);
  assert.match(out.message, /already holds cost for this bond/i);
  assert.deepEqual(await listHoldings("icici"), before, "nothing was written");
  const files = (await listAccounts()).filter((account) => account.category === "bonds");
  assert.equal(files.length, 0, "no cost file was left behind");
});

test("the sentence before the press names the report and both accounts", async () => {
  const plan = {
    ok: true, count: 12, date: "2026-11-25",
    sourceLabel: "Motilal Oswal Portfolio Holding Summary",
    sourceAccountLabel: "ICICI demat", targetLabel: "Motilal demat",
  };
  assert.equal(dealerMoveSentence(plan),
    "Move the Motilal Oswal Portfolio Holding Summary cost, 12 lots "
    + "(as of 25 Nov 2026), from ICICI demat to Motilal demat? "
    + "The ICICI demat rows keep their units and value.");
});

test("the plan's cost changes name the ISINs a report filled", () => {
  const isins = pricedIsins({ decisions: [
    { isin: BOND, action: "update", changes: [
      { group: "cost", field: "cost", from: null, to: 90000 }] },
    { isin: OWN, action: "skip", changes: [] },
    { isin: "INE999900003", action: "add", next: { costPaise: 1234 } },
    { isin: "INE999900004", action: "add", next: { costPaise: null } },
  ] });
  assert.deepEqual(isins.sort(), [BOND, "INE999900003"].sort());
});

test("recording a new source takes each ISIN from the older source", () => {
  const older = { id: "a", isins: [BOND, OWN], label: "Older" };
  const next = mergeCostSource([older], { id: "b", isins: [BOND], label: "Newer" });
  assert.deepEqual(next.find((source) => source.id === "a").isins, [OWN]);
  assert.deepEqual(next.find((source) => source.id === "b").isins, [BOND]);
});

test("the dealer files card lists the spliced source and wires its move", () => {
  const ui = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  assert.match(ui, /kind: "dealer"/, "the card has a spliced-source row");
  assert.match(ui, /bpCostMoveDealer/, "the row can move");
  assert.match(ui, /recordCostSource\(/, "imports record the source");
});

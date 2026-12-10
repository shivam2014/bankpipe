import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { makeStore, useDemoStore, listAccounts, listHoldings, moveDealerCost,
  costSources, recordCostSource, reconFor } from "./db.js";
import { pricedIsins, mergeCostSource, dealerMoveSentence, importSourceEntry,
  costSourcesKey, noWorkSourceBundles, brokerCreatedAccount, quietSourceEntries,
  sourceRecordableAccount } from "./cost-sources.js";
import { planHasWork } from "./import-flow.js";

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
      identity_source: "cas", holdings_source: "cas",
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

test("a backfilled report is listed with what it priced but its move is refused", async () => {
  await seed(base(), rows());
  const sources = await costSources("icici");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].label, "Motilal Oswal Portfolio Holding Summary");
  assert.equal(sources[0].asOf, "2026-11-25");
  assert.equal(sources[0].origin, "backfill");
  assert.deepEqual(sources[0].isins.sort(), [OWN, BOND].sort(),
    "the backfill names the bonds it would move");

  const before = await listHoldings("icici");
  const out = await moveDealerCost("icici", sources[0].id, "motilal");
  assert.equal(out.ok, false);
  assert.equal(out.message,
    "This report was written into the account before its file was recorded, so the "
    + "app cannot tell which rows it priced. Re-import the file to make it movable.");
  assert.deepEqual(await listHoldings("icici"), before, "no row is cleared");
  assert.equal((await listAccounts()).filter((a) => a.category === "bonds").length, 0,
    "no cost file is left behind");
});

test("a report recorded by the import moves and clears only its own rows", async () => {
  await seed(base(), rows());
  await recordCostSource("icici", {
    label: "Motilal Oswal Portfolio Holding Summary",
    file: "motilal-portfolio.pdf",
    asOf: "2026-11-25",
    holder: "MINENDER BHALLA",
    ucid: "9999002",
    isins: [BOND, OWN],
  });
  const [source] = await costSources("icici");
  assert.equal(source.origin, "import");
  const out = await moveDealerCost("icici", source.id, "motilal");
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
  assert.equal(stored.origin, "backfill");
});

test("the move refuses when the target already carries cost for the same bond", async () => {
  await seed(base(), { ...rows(),
    motilal: [bond(BOND, 10, { cost_paise: 70000 }), bond(OWN, 5)] });
  await recordCostSource("icici", {
    label: "Motilal Oswal Portfolio Holding Summary",
    file: "motilal-portfolio.pdf",
    asOf: "2026-11-25",
    holder: "MINENDER BHALLA",
    ucid: "9999002",
    isins: [BOND, OWN],
  });
  const [source] = await costSources("icici");
  const before = await listHoldings("icici");
  const out = await moveDealerCost("icici", source.id, "motilal");
  assert.equal(out.ok, false);
  assert.match(out.message, /already holds cost on its own rows/i);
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

test("a no-change dealer re-import still names the bonds its file priced", () => {
  const entry = importSourceEntry({
    bundle: {
      family: "motilal", base: { name: "motilal-portfolio.pdf" },
      asOf: "2026-11-25", holder: "MINENDER BHALLA", accountKey: "9999002",
      rows: [
        { isin: BOND, cost_paise: 90000 },
        { isin: OWN, cost_paise: null },
        { isin: "INE999900003", costPaise: 1234 },
      ],
    },
    label: "Motilal Oswal Portfolio Holding Summary",
  });
  assert.equal(entry.label, "Motilal Oswal Portfolio Holding Summary");
  assert.equal(entry.file, "motilal-portfolio.pdf");
  assert.equal(entry.asOf, "2026-11-25");
  assert.equal(entry.holder, "MINENDER BHALLA");
  assert.equal(entry.ucid, "9999002");
  assert.deepEqual(entry.isins.sort(), [BOND, "INE999900003"].sort(),
    "only the rows the file priced are named");
});

test("a broker-created account shows no dealer row", async () => {
  await seed([
    { id: "broker", label: "Motilal holdings", category: "demat", subtype: "equity",
      number: "", holder: "MINENDER BHALLA",
      meta: meta({ broker_only: "1", broker_source: "motilal",
        holdings_source: "motilal", cost_source: "Motilal holdings report",
        cost_file: "motilal.pdf", cost_as_of: "2026-11-25" }) },
  ], { broker: [bond(BOND, 10, { cost_paise: 90000 })] });
  assert.deepEqual(await costSources("broker"), [],
    "the broker's own rows are not a dealer file written into a statement");
});

test("a marker without an origin is import only when its file and date match the account", async () => {
  const store = await seed([
    { id: "icici", label: "ICICI demat", category: "demat", subtype: "equity",
      number: "IN99990001344321", holder: "BABITA BHALLA",
      meta: meta({ cost_file: "motilal.pdf", cost_as_of: "2026-11-25" }) },
  ], { icici: [bond(BOND, 10, { cost_paise: 90000 })] });
  const marker = { id: "old", label: "Motilal report", file: "motilal.pdf",
    asOf: "2026-11-25", isins: [BOND] };
  store.setSetting(costSourcesKey("icici"), JSON.stringify([marker]));
  const [same] = await costSources("icici");
  assert.equal(same.origin, "import", "the account names the same file and date");

  store.setSetting(costSourcesKey("icici"),
    JSON.stringify([{ ...marker, file: "other.pdf" }]));
  const [different] = await costSources("icici");
  assert.equal(different.origin, "backfill", "a different file is not evidence");

  store.setSetting(costSourcesKey("icici"),
    JSON.stringify([{ ...marker, file: "", asOf: "" }]));
  const [blank] = await costSources("icici");
  assert.equal(blank.origin, "backfill", "no file and date is not evidence");
});

test("a no-change dealer beside a writing file is still recordable", () => {
  const bundles = [
    { key: "dealer", family: "motilal", targetId: "d1",
      plan: { summary: { added: 0, updated: 0 } } },
    { key: "cashflow", family: "digifinn", targetId: "d1",
      plan: { summary: { added: 2, updated: 0 } } },
    { key: "cas", family: "cas", targetId: "d2",
      plan: { summary: { added: 0, updated: 0 } } },
  ];
  const hasWork = (plan) => (plan?.summary?.added || 0) + (plan?.summary?.updated || 0) > 0;
  assert.deepEqual(noWorkSourceBundles(bundles, hasWork).map((bundle) => bundle.key),
    ["dealer"], "the writing cashflow file and the CAS are not sources");
});

test("a legacy broker account without the flag shows no dealer row", async () => {
  await seed([
    { id: "legacy", label: "Motilal holdings", category: "demat", subtype: "equity",
      number: "", holder: "MINENDER BHALLA",
      meta: meta({ identity_source: "motilal", holdings_source: "motilal",
        broker_source: "motilal", cost_source: "Motilal holdings report",
        cost_file: "motilal.pdf", cost_as_of: "2026-11-25" }) },
    { id: "older", label: "Old broker account", category: "demat", subtype: "equity",
      number: "", holder: "MINENDER BHALLA",
      meta: meta({ holdings_source: "motilal", broker_source: "motilal",
        cost_source: "Motilal holdings report", cost_file: "motilal.pdf",
        cost_as_of: "2026-11-25" }) },
    { id: "statement", label: "Demat from a CAS", category: "demat", subtype: "equity",
      number: "IN99990001344321", holder: "BABITA BHALLA",
      meta: meta({ identity_source: "cas", holdings_source: "cas",
        cost_source: "Motilal report", cost_file: "motilal.pdf",
        cost_as_of: "2026-11-25" }) },
  ], {
    legacy: [bond(BOND, 10, { cost_paise: 90000 })],
    older: [bond(BOND, 10, { cost_paise: 90000 })],
    statement: [bond(BOND, 10, { cost_paise: 90000 })],
  });
  assert.equal(brokerCreatedAccount((await listAccounts())
    .find((account) => account.id === "legacy")), true);
  assert.deepEqual(await costSources("legacy"), [], "the broker's own rows");
  assert.deepEqual(await costSources("older"), [], "a legacy broker-only holding");
  assert.equal((await costSources("statement")).length, 1,
    "a depositary statement can receive a dealer file");
});

test("an ambiguous account hides the row and keeps every costed holding", async () => {
  await seed([
    { id: "ambiguous", label: "Demat with no source identity", category: "demat",
      subtype: "equity", number: "", holder: "MINENDER BHALLA",
      meta: meta({ cost_source: "Motilal report", cost_file: "motilal.pdf",
        cost_as_of: "2026-11-25", broker_source: "motilal" }) },
  ], { ambiguous: [bond(BOND, 10, { cost_paise: 90000 })] });
  const before = await listHoldings("ambiguous");
  assert.deepEqual(await costSources("ambiguous"), [], "no locked row is invented");
  assert.deepEqual(await listHoldings("ambiguous"), before,
    "the cost stays on the holding");
});

test("the apply's quiet-source step records a no-change dealer beside a writing file", async () => {
  const depositary = { id: "deposit", label: "ICICI demat", holder: "BABITA BHALLA",
    category: "demat", subtype: "equity",
    meta: meta({ identity_source: "cas", holdings_source: "cas" }) };
  const dealer = { key: "dealer", family: "motilal", targetId: "deposit",
    holder: "MINENDER BHALLA", base: { name: "motilal.pdf" },
    asOf: "2026-11-25", accountKey: "9999002",
    rows: [{ isin: BOND, cost_paise: 90000 }],
    plan: { summary: { added: 0, updated: 0 } } };
  const cashflow = { key: "cash", family: "digifinn", targetId: "deposit",
    plan: { summary: { added: 2, updated: 0 } } };
  const entries = await quietSourceEntries({
    bundles: [dealer, cashflow],
    hasWork: planHasWork,
    accounts: [depositary],
    existingOf: async () => [],
    labelOf: () => "Motilal Oswal Portfolio Holding Summary",
  });
  assert.equal(entries.length, 1, "the writing cashflow file is not a source");
  assert.equal(entries[0].targetId, "deposit");
  assert.deepEqual(entries[0].entry.isins, [BOND]);

  await seed([depositary], { deposit: [bond(BOND, 10, { cost_paise: 90000 })] });
  await recordCostSource(entries[0].targetId, entries[0].entry);
  const [source] = await costSources("deposit");
  assert.equal(source.origin, "import", "the quiet dealer file is now movable");
});

test("the quiet-source step skips a legacy broker account without the flag", async () => {
  const entries = await quietSourceEntries({
    bundles: [{ key: "dealer", family: "motilal", targetId: "legacy",
      holder: "MINENDER BHALLA", base: { name: "motilal.pdf" },
      asOf: "2026-11-25", rows: [{ isin: BOND, cost_paise: 90000 }],
      plan: { summary: { added: 0 } } }],
    hasWork: planHasWork,
    accounts: [{ id: "legacy", category: "demat", subtype: "equity",
      holder: "MINENDER BHALLA",
      meta: meta({ identity_source: "motilal", holdings_source: "motilal" }) }],
    existingOf: async () => [],
    labelOf: () => "Motilal report",
  });
  assert.deepEqual(entries, [], "the broker's own rows gain no dealer source");
  assert.equal(sourceRecordableAccount({ meta: meta({ identity_source: "motilal",
    holdings_source: "motilal" }) }), false);
  assert.equal(sourceRecordableAccount({ meta: meta({ identity_source: "cas",
    holdings_source: "cas" }) }), true);
});

test("the dealer files card lists the spliced source and wires its move", () => {
  const ui = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  assert.match(ui, /kind: "dealer"/, "the card has a spliced-source row");
  assert.match(ui, /bpCostMoveDealer/, "the row can move");
  assert.match(ui, /recordCostSource\(/, "imports record the source");
  assert.match(ui, /BACKFILL_REFUSAL/, "a backfilled row says why it cannot move");
  assert.match(ui, /Priced:/, "a backfilled row lists what it priced");
  assert.match(ui, /bpImportRecordNoChangeSources/,
    "a no-change re-import records its source before the queue stops");
  assert.match(ui, /quietSourceEntries/, "the record is per bundle, not only all-noop");
  assert.match(ui, /recordOnly/, "a lone dealer file is ready as a record-only plan");
});

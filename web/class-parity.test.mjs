// The store and the page must give a holding row one class. The store answers
// with the class_* totals; the page answers with holdingClass(). These seeds
// cover every shape a report, an older version or a hand edit can leave on a
// row, and every container that changes the answer.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { makeStore, useDemoStore, listAccounts } from "./db.js";
import { holdingClass, holdingValue } from "./assets.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const VALUE = 100000;
const AS_OF = "2026-11-20";

const DEMAT = { id: "demat", label: "Broker demat", category: "demat",
  subtype: "equity", number: "IN99990000000001" };
// A folio number is not a BO ID, so this demat is a fund folio.
const DEMAT_NUMBER = { ...DEMAT, number: "99990000001" };
const FOLIO = { id: "folio", label: "Fund folio", category: "demat",
  subtype: "mutual fund", number: "99990000001" };
const FOLIO_BO = { ...FOLIO, number: "IN99990000000002" };
const PORTFOLIO = { id: "portfolio", label: "Bond portfolio", category: "bonds",
  subtype: "bond" };
const BANK = { id: "bank", label: "Bank", category: "bank", subtype: "savings" };

const row = (category, label, security_id = "") => ({
  category, label, security_id, quantity: 1, cost_paise: VALUE, value_paise: VALUE,
});

async function seed(account, rows) {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount(account);
  store.replaceHoldings(account.id, rows, AS_OF);
  await useDemoStore(store);
  return store;
}

function classSums(holdings, account) {
  const sums = { bond: 0, equity: 0, mf: 0 };
  for (const holding of holdings) {
    sums[holdingClass(holding, account)] += holdingValue(holding);
  }
  return sums;
}

const CASES = [
  // The stored category, spelled the way older rows spell it.
  { name: "a bond", account: DEMAT, row: row("bond", "7.15% IRFC 15 May 2031"),
    want: "bond" },
  { name: "a capitalised bond", account: DEMAT, row: row("BOND", "IRFC"),
    want: "bond" },
  { name: "a padded bond", account: DEMAT, row: row(" bond ", "IRFC"),
    want: "bond" },
  { name: "a share", account: DEMAT, row: row("equity", "Reliance Industries"),
    want: "equity" },
  { name: "an unknown category", account: DEMAT, row: row("mystery", "Something"),
    want: "equity" },
  { name: "a legacy savings category on a row",
    account: DEMAT, row: row("savings", "Something"), want: "equity" },
  { name: "a blank category and blank name", account: DEMAT, row: row("", ""),
    want: "equity" },

  // The fund spellings. The page trims, lowercases and reads the ISIN.
  { name: "a fund by category", account: DEMAT, row: row("mf", "HDFC Liquid Fund"),
    want: "mf" },
  { name: "a capitalised fund category",
    account: DEMAT, row: row("MF", "HDFC Liquid Fund"), want: "mf" },
  { name: "a padded fund category",
    account: DEMAT, row: row(" Mutual Fund ", "Axis Bluechip"), want: "mf" },
  { name: "an older mutualfund spelling",
    account: DEMAT, row: row("mutualfund", "Axis Bluechip"), want: "mf" },
  { name: "a fund by INF ISIN",
    account: DEMAT, row: row("equity", "Axis Bluechip", "INF999900010"), want: "mf" },

  // The name decides ETF before the category or the ISIN.
  { name: "an ETF named NIFTYBEES",
    account: DEMAT, row: row("mf", "NIFTYBEES", "INF999900011"), want: "equity" },
  { name: "an ETF named CPSEETF",
    account: DEMAT, row: row("mf", "CPSEETF", "INF999900012"), want: "equity" },
  { name: "an ETF with the spelled-out exchange name",
    account: DEMAT, row: row("mf", "EXCHANGE  TRADED  FUND"), want: "equity" },
  { name: "an ETF with the hyphen-E series suffix",
    account: DEMAT, row: row("mf", "SOMETHING-E"), want: "equity" },
  { name: "an ETF with the space-E series suffix",
    account: DEMAT, row: row("mf", "SOMETHING E"), want: "equity" },
  { name: "an ETF with the BeES name and a space-E suffix",
    account: DEMAT, row: row("mf", "GOLDBEES E"), want: "equity" },
  { name: "a fund of funds", account: DEMAT,
    row: row("mf", "Motilal Oswal Nasdaq 100 ETF Fund of Fund"), want: "mf" },
  { name: "a name that contains ETF inside a word",
    account: DEMAT, row: row("mf", "NETFLIX INC", "INF999900013"), want: "mf" },
  { name: "a name that contains FOF inside a word",
    account: DEMAT, row: row("mf", "FOFLIX ETF"), want: "equity" },

  // A fund folio holds funds. A BO ID makes the same row a demat.
  { name: "a share row in a fund folio",
    account: FOLIO, row: row("equity", "Reliance Industries", "INE999900020"),
    want: "mf" },
  { name: "an ETF row in a fund folio",
    account: FOLIO, row: row("mf", "NIFTYBEES", "INF999900021"), want: "mf" },
  { name: "a bond row in a fund folio", account: FOLIO,
    row: row("bond", "7.15% IRFC 15 May 2031"), want: "bond" },
  { name: "an ETF row in a folio that carries a BO ID",
    account: FOLIO_BO, row: row("mf", "NIFTYBEES", "INF999900022"), want: "equity" },
  { name: "a fund row in a bond portfolio",
    account: PORTFOLIO, row: row("mf", "HDFC Liquid Fund"), want: "mf" },
  { name: "a share row in a bank account",
    account: BANK, row: row("equity", "Reliance Industries"), want: "equity" },

  // The subtype alone, with no telltale row, still makes a folio.
  { name: "a share row in an mf-subtype folio",
    account: { ...FOLIO, subtype: "mf" }, row: row("equity", "Reliance Industries"),
    want: "mf" },
  { name: "a share row in an account whose only fund marker is its type",
    account: { id: "legacy", label: "Legacy fund account", category: "demat",
      type: "mutual fund", number: "99990000002" },
    row: row("equity", "Reliance Industries"), want: "mf" },
  { name: "a share row in a demat with an unknown subtype",
    account: { ...DEMAT, subtype: "mezzanine" },
    row: row("equity", "Reliance Industries"), want: "equity" },
  { name: "a fund row in a demat with an unknown subtype",
    account: { ...DEMAT, subtype: "mezzanine" },
    row: row("mf", "HDFC Liquid Fund"), want: "mf" },
];

test("the store's class total for one row is the class the page reads", async () => {
  const broken = [];
  for (const kase of CASES) {
    const store = await seed(kase.account, [kase.row]);
    const [account] = await listAccounts();
    const got = { bond: account.class_bond_value, equity: account.class_equity_value,
      mf: account.class_mf_value };
    const want = { bond: 0, equity: 0, mf: 0 };
    want[kase.want] = VALUE;
    if (got.bond !== want.bond || got.equity !== want.equity || got.mf !== want.mf) {
      broken.push(`${kase.name}: store ${JSON.stringify(got)} page ${kase.want}`);
    }
    assert.equal(store.listHoldings(kase.account.id).length, 1, kase.name);
  }
  assert.deepEqual(broken, [], `${broken.length} rows read differently by the two sides`);
});

test("a mixed seed adds up to the page's classes and to the account total", async () => {
  const account = DEMAT_NUMBER;
  const rows = [
    row("bond", "7.15% IRFC 15 May 2031"),
    row("equity", "Reliance Industries"),
    row("mf", "HDFC Liquid Fund"),
    row(" Mutual Fund ", "Axis Bluechip"),
    row("mf", "NIFTYBEES", "INF999900030"),
    row("mf", "NETFLIX INC", "INF999900031"),
    row("equity", "GOLDBEES E"),
    row("mystery", "Something"),
  ];
  const store = await seed(account, rows);
  const [stored] = await listAccounts();
  const holdings = store.listHoldings(account.id);
  const want = classSums(holdings, stored);
  assert.deepEqual({ bond: stored.class_bond_value, equity: stored.class_equity_value,
    mf: stored.class_mf_value }, want);
  assert.equal(stored.class_bond_value + stored.class_equity_value
    + stored.class_mf_value, stored.holdings_live_value,
  "the three classes are the whole account");
});

test("a change to what makes a folio reclassifies the rows it holds", async () => {
  const store = await seed(DEMAT_NUMBER, [row("equity", "Reliance Industries")]);
  let [account] = await listAccounts();
  assert.equal(account.class_equity_value, VALUE, "a demat holds the share as equity");

  store.updateAccount(DEMAT_NUMBER.id, { subtype: "mutual fund" });
  [account] = await listAccounts();
  assert.equal(account.class_equity_value, 0, "the folio no longer holds equity");
  assert.equal(account.class_mf_value, VALUE, "the share row is a fund in a folio");

  // A BO ID makes the same account a demat again, and the row follows.
  store.updateAccount(DEMAT_NUMBER.id, { number: "IN99990000000003" });
  [account] = await listAccounts();
  assert.equal(account.class_mf_value, 0, "a depository account is not a folio");
  assert.equal(account.class_equity_value, VALUE, "the share row is equity again");
});

test("editing a row's name or category reclassifies it", async () => {
  const store = await seed(DEMAT_NUMBER, [row("mf", "Axis Bluechip Fund")]);
  const [first] = store.listHoldings(DEMAT_NUMBER.id);
  store.upsertHolding(DEMAT_NUMBER.id, { id: first.id, label: "NIFTYBEES" });
  let [account] = await listAccounts();
  assert.equal(account.class_mf_value, 0, "the renamed row is no longer a fund");
  assert.equal(account.class_equity_value, VALUE, "an ETF name makes it equity");

  store.upsertHolding(DEMAT_NUMBER.id, { id: first.id, label: "Axis Bluechip Fund",
    category: " equity " });
  [account] = await listAccounts();
  assert.equal(account.class_equity_value, VALUE, "the category alone keeps it equity");
  store.upsertHolding(DEMAT_NUMBER.id, { id: first.id, category: "mutual fund" });
  [account] = await listAccounts();
  assert.equal(account.class_mf_value, VALUE, "a fund category returns it to funds");

  // A hand-entered row takes the same path on insert.
  const second = store.upsertHolding(DEMAT_NUMBER.id,
    { label: "NIFTYBEES", category: "mf", value_paise: VALUE });
  assert.ok(second);
  [account] = await listAccounts();
  assert.equal(account.class_equity_value, VALUE, "the new ETF row is equity");
});

test("a stored class that is missing is refilled by the versioned migration", async () => {
  const store = await seed(FOLIO, [
    row("equity", "Reliance Industries", "INE999900040"),
    row("bond", "7.15% IRFC 15 May 2031"),
  ]);
  const bytes = store.exportBytes();
  // A database written before the class column existed: version 3, no value.
  const raw = new SQL.Database(new Uint8Array(bytes));
  raw.run("UPDATE holding SET asset_class=NULL");
  raw.run("PRAGMA user_version = 3");
  const reopened = makeStore(SQL, null);
  await reopened.open(raw.export());
  await useDemoStore(reopened);
  const [account] = await listAccounts();
  assert.equal(account.class_mf_value, VALUE, "the folio's share row is a fund");
  assert.equal(account.class_bond_value, VALUE, "the bond row stays a bond");
  assert.equal(account.class_equity_value, 0);
  const rows = reopened.listHoldings(FOLIO.id);
  assert.deepEqual(rows.map((r) => r.category).sort(), ["bond", "equity"],
    "the rows were not rewritten");
});

test("a database without the class column gains it and is backfilled", async () => {
  const OLD_HOLDING = `CREATE TABLE holding(
    id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id TEXT NOT NULL,
    security_id TEXT, label TEXT, issuer TEXT, category TEXT, rating TEXT,
    frequency TEXT, yield_bps INTEGER, payout_paise INTEGER, quantity REAL,
    cost_paise INTEGER, value_paise INTEGER, face_paise INTEGER,
    purchase_date TEXT, interest_date TEXT, source_row INTEGER, as_of TEXT,
    value_source TEXT, redemption_dates TEXT, returned_at TEXT,
    returned_record_date TEXT, returned_source TEXT, disposed_at TEXT,
    disposed_quantity REAL, disposed_type TEXT, disposed_source TEXT,
    disposed_reason TEXT, disposed_cost_paise INTEGER, txn_key TEXT UNIQUE)`;
  const old = new SQL.Database();
  old.run(OLD_HOLDING);
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT,"
    + " number TEXT, holder TEXT, city TEXT, type TEXT)");
  old.run("INSERT INTO account VALUES('d1','Demat','','','','','demat')");
  old.run("INSERT INTO holding(asset_id,security_id,label,category,quantity,"
    + "cost_paise,value_paise) VALUES"
    + "('d1','INE999900050','7.15% IRFC 15 May 2031','bond',1,100000,100000),"
    + "('d1','INF999900051','HDFC Liquid Fund','mf',1,100000,100000)");
  const store = makeStore(SQL, null);
  await store.open(old.export());
  await useDemoStore(store);
  const [account] = await listAccounts();
  assert.deepEqual({ bond: account.class_bond_value, equity: account.class_equity_value,
    mf: account.class_mf_value }, { bond: VALUE, equity: 0, mf: VALUE });
});

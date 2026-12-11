import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { makeStore, showDeleteAll, verifySealedDb } from "./db.js";
import * as dbModule from "./db.js";
import { sealBytes } from "./dbatrest.js";
import { applyCasEvents, casApplyRows, casEventKey } from "./cas-apply.js";
import { mergeRowsFromPlan, planMerge } from "./import-flow.js";
import * as importFlowModule from "./import-flow.js";
import { bondHoldingPatch } from "./bond-holding.js";
import { adoptionReset } from "./holdings.js";
import { bondAnalytics, bondMaturity } from "./bonds.js";
import { summaryNotice, SUMMARY_REASON } from "./excluded.js";
import { costSourcesKey } from "./cost-sources.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");

const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const rows = [
  { date: "2024-04-02", amount: 149525, balance: 12149525, description: "SALARY CR" },
  { date: "2024-04-03", amount: -120000, balance: 12029525, description: "UPI MERCHANT" },
  { date: "2024-04-04", amount: -50000, balance: 11979525, description: "ATM" },
];

// One date inversion (04-04 printed after 04-05) inside an otherwise
// chronological file. The running balance still follows the printed order.
const inverted = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
  { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
  { date: "2024-04-05", amount: 5000, balance: 1085000, description: "C", source_row: 4 },
  { date: "2024-04-04", amount: -1000, balance: 1084000, description: "D", source_row: 5 },
  { date: "2024-04-06", amount: -2000, balance: 1082000, description: "E", source_row: 6 },
  { date: "2024-04-07", amount: 3000, balance: 1085000, description: "F", source_row: 7 },
];

// A held account with one balance break, one undated row and one inversion.
// Re-check must derive all three from these rows alone, without an import.
const reviewRows = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
  { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B", source_row: 3 },
  { date: "", amount: -1000, balance: 1078000, description: "C", source_row: 4 },
  { date: "2024-04-05", amount: 5000, balance: 1083000, description: "D", source_row: 5 },
  { date: "2024-04-04", amount: -2000, balance: 1081000, description: "E", source_row: 6 },
  { date: "2024-04-06", amount: 1000, balance: 1082000, description: "F", source_row: 7 },
];

test("a sealed database verifies only with its own passphrase", async () => {
  const plain = new Uint8Array(64);
  plain.set(new TextEncoder().encode("SQLite format 3\u0000"), 0);
  const sealed = await sealBytes(plain, "correct horse battery");
  const opened = await verifySealedDb(sealed, "correct horse battery");
  assert.equal(opened.length, plain.length);
  await assert.rejects(
    () => verifySealedDb(sealed, "wrong passphrase"),
    /wrong passphrase|modified/
  );
  await assert.rejects(
    () => verifySealedDb(new Uint8Array([1, 2, 3]), "x"),
    /not a sealed/
  );
});

test("a fresh import inserts every row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("hdfc-dad", rows);
  assert.equal(res.inserted, 3);
  assert.equal(res.duplicates, 0);
  assert.equal(store.summary().facts, 3);
});

test("re-importing the same rows inserts nothing", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc-dad", rows);
  const again = store.importRows("hdfc-dad", rows);
  assert.equal(again.inserted, 0);
  assert.equal(again.duplicates, 3);
  assert.equal(store.summary().facts, 3);
  assert.equal(store.summary().runs, 2);
});

test("a broken balance becomes one issue, not two", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const broken = [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B" },
    { date: "2024-04-04", amount: -10000, balance: 1069000, description: "C" },
  ];
  const res = store.importRows("icici-dad", broken);
  assert.equal(res.breaks, 1);
  assert.equal(store.summary().issues, 1);
});

test("persistence receives the database bytes", async () => {
  let saved = null;
  const store = makeStore(SQL, async (bytes) => { saved = bytes; });
  await store.open();
  store.importRows("sbi-dad", rows);
  await store.save();
  assert.ok(saved && saved.byteLength > 1000);
});

test("a manual account exists before any statement, and is listed", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "hdfc-dad-1234", label: "HDFC Bank", bank: "HDFC Bank",
    number: "99990234567890", holder: "dad", city: "New Delhi", type: "savings" });
  const rows = store.query("SELECT id, bank, number, type FROM account");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].number, "99990234567890");
  assert.equal(store.summary().facts, 0);
});

test("adding the same account twice updates it, it does not duplicate", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const a = { id: "hdfc-dad-1234", label: "HDFC Bank", bank: "HDFC Bank",
    number: "99990234567890", holder: "dad", city: "New Delhi", type: "savings" };
  store.createAccount(a);
  store.createAccount({ ...a, city: "Gurugram" });
  const rows = store.query("SELECT city FROM account");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].city, "Gurugram");
});

test("clearing removes manually added accounts too", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "cash", bank: "Cash", type: "cash" });
  assert.equal(store.summary().accounts, 1);
  store.raw().run("DELETE FROM fact; DELETE FROM import_run; DELETE FROM issue; DELETE FROM account;");
  assert.equal(store.summary().accounts, 0);
});

test("an older database gains the asset columns on open", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT, number TEXT,"
    + " holder TEXT, city TEXT, type TEXT)");
  old.run("INSERT INTO account(id,label,type) VALUES('hdfc','HDFC','savings')");
  old.run("INSERT INTO account(id,label,type) VALUES('zerodha','Zerodha','demat')");
  const bytes = old.export();
  const store = makeStore(SQL, null);
  await store.open(bytes);
  const rows = store.query("SELECT id, category, subtype FROM account ORDER BY id");
  assert.equal(rows[0].category, "bank");
  assert.equal(rows[0].subtype, "savings");
  assert.equal(rows[1].category, "demat");
  assert.deepEqual(store.query("SELECT value_paise FROM account").map((r) => r.value_paise),
    [null, null]);
  assert.ok(store.query("PRAGMA user_version")[0].user_version > 0,
    "the database records the schema version it was migrated to");
});

test("a versioned migration runs once, not on every open", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT, number TEXT,"
    + " holder TEXT, city TEXT, type TEXT, meta TEXT)");
  old.run("INSERT INTO account(id,label,type,meta) VALUES('hdfc','HDFC','savings',?)",
    [JSON.stringify({ demat: "9990001" })]);
  const first = makeStore(SQL, null);
  await first.open(old.export());
  const version = first.query("PRAGMA user_version")[0].user_version;
  const migrated = JSON.parse(first.query("SELECT meta FROM account")[0].meta);
  assert.equal(migrated.demat, undefined, "the old identity key moved out of meta.demat");
  assert.equal(migrated.ucid, "9990001");
  // Put the old key back. A second open that re-ran the backfill would move it
  // again; the version marker must leave it alone.
  first.raw().run("UPDATE account SET meta=? WHERE id='hdfc'",
    [JSON.stringify({ demat: "9990001" })]);
  const second = makeStore(SQL, null);
  await second.open(first.exportBytes());
  const kept = JSON.parse(second.query("SELECT meta FROM account")[0].meta);
  assert.equal(kept.demat, "9990001", "the once-only backfill did not run again");
  assert.equal(second.query("PRAGMA user_version")[0].user_version, version);
});

test("a summary row is hidden on open, absent from every total, and Undo restores it", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.createAccount({ id: "bank", label: "Bank", category: "bank", type: "savings" });
  first.importRows("bank", [
    { date: "2026-01-01", amount: 100000, balance: 1100000, description: "SALARY CR" },
    { date: "2026-01-02", amount: -20000, balance: 1080000, description: "UPI MERCHANT" },
  ]);
  first.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
    + " narration,source_row,chain_seq) VALUES('bank','2027-01-01',1080000,1090000,'',9,9)");
  first.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
    + " narration,source_row,chain_seq) VALUES('bank','2027-01-02',1100000,1200000,'',10,10)");
  // A second account proves a narrated future row is kept. It is the newest
  // narrated row in its own account, so the bad rows above are still after
  // their account's newest row.
  first.createAccount({ id: "other", label: "Other", category: "bank", type: "savings" });
  first.importRows("other", [
    { date: "2026-02-01", amount: 100000, balance: 1100000, description: "OPENING" },
  ]);
  first.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
    + " narration,source_row,chain_seq) VALUES('other','2027-01-03',1100000,2100000,'A REAL CR',11,11)");
  first.raw().run("PRAGMA user_version = 2");

  const store = makeStore(SQL, null);
  await store.open(first.exportBytes());
  const hidden = store.excludedFacts(SUMMARY_REASON);
  assert.equal(hidden.length, 2, "the two summary rows are hidden");
  assert.equal(summaryNotice(hidden.length),
    "2 rows that look like statement summaries were hidden. They broke the balance chain.");
  assert.equal(store.summary().facts, 4, "the totals count the live rows only");
  assert.equal(store.searchFacts({}).totals.n, 4, "the ledger lists the live rows only");
  assert.equal(store.searchFacts({ from: "2027-01-01", to: "2027-01-31" }).totals.n, 1,
    "the Day view shows only the narrated future row");
  assert.equal(store.searchFacts({ includeExcluded: true }).totals.n, 6,
    "the hidden rows are still available to the hidden view");
  assert.equal(store.balanceBreaks("bank").length, 0,
    "the hidden rows no longer break the reconcile chain");
  assert.equal(store.listIssues().length, 0, "their balance issues are gone");
  assert.equal(store.appAudit().accounts.find((a) => a.account_id === "bank").n, 2,
    "the audit counts live rows");
  const validation = store.validation().accounts.find((a) => a.account_id === "bank");
  assert.equal(validation.delta, 0,
    "the opening and closing balances both ignore the hidden row");
  assert.equal(store.monthFlow("2027-01-01").n, 1,
    "cash flow ignores the hidden rows and keeps the narrated one");

  assert.equal(store.includeFacts(hidden.map((row) => row.id)), 2);
  assert.equal(store.excludedFacts().length, 0, "Undo unmarks every hidden row");
  assert.equal(store.summary().facts, 6);
  assert.equal(store.searchFacts({}).totals.n, 6);
  assert.ok(store.balanceBreaks("bank").length > 0,
    "Undo brings the balance break back with the row");
  const reopened = makeStore(SQL, null);
  await reopened.open(store.exportBytes());
  assert.equal(reopened.excludedFacts().length, 0,
    "a row the owner put back is not hidden again on the next open");
});

test("a summary row far above every printed balance is hidden on open", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.createAccount({ id: "bank", label: "Bank", category: "bank", type: "savings" });
  first.importRows("bank", [
    { date: "2026-01-01", amount: 100000, balance: 1100000, description: "SALARY CR" },
    { date: "2026-01-02", amount: -20000, balance: 1080000, description: "UPI MERCHANT" },
  ]);
  first.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
    + ` narration,source_row,chain_seq) VALUES('bank','2027-11-16',${10 ** 9},30000000,'',9,9)`);
  first.raw().run("PRAGMA user_version = 2");

  const store = makeStore(SQL, null);
  await store.open(first.exportBytes());
  const hidden = store.excludedFacts(SUMMARY_REASON);
  assert.equal(hidden.length, 1, "the huge amount is a summary signal");
  assert.equal(summaryNotice(1),
    "1 row that looks like a statement summary was hidden. It broke the balance chain.");
  assert.equal(store.summary().facts, 2, "the hidden row is out of the totals");
  assert.equal(store.searchFacts({}).totals.n, 2);
});

test("an older database gains the import receipt columns on open", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT, number TEXT,"
    + " holder TEXT, city TEXT, type TEXT)");
  old.run("CREATE TABLE import_run(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT,"
    + " file TEXT, started_at TEXT, rows_read INTEGER, rows_kept INTEGER)");
  old.run("INSERT INTO import_run(account_id,file,started_at,rows_read,rows_kept)"
    + " VALUES('hdfc','hdfc','2026-01-01T00:00:00.000Z',3,3)");
  const store = makeStore(SQL, null);
  await store.open(old.export());
  const columns = store.query("PRAGMA table_info(import_run)").map((r) => r.name);
  assert.ok(columns.includes("batch"));
  assert.ok(columns.includes("receipt"));
  const res = store.importRows("hdfc", rows, {
    batch: "2026-11-01T06:46:00.000Z",
    receipt: { sheet: 4, read: 3, parsed: 3, rejected: 0, noDate: 0,
      debit: 1, credit: 2, first: "2024-04-02", last: "2024-04-04" },
  });
  assert.ok(res.runId);
  assert.equal(store.latestReceipt().rows[0].sheet, 4);
});

// The holding table before terms had columns: the probe below builds exactly
// this shape, migrates it, and compares the numbers the old row produced.
const OLD_HOLDING_SCHEMA = "CREATE TABLE holding("
  + "id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id TEXT NOT NULL,"
  + " security_id TEXT, label TEXT, issuer TEXT, category TEXT, rating TEXT,"
  + " frequency TEXT, yield_bps INTEGER, payout_paise INTEGER, quantity REAL,"
  + " cost_paise INTEGER, value_paise INTEGER, face_paise INTEGER,"
  + " purchase_date TEXT, interest_date TEXT, source_row INTEGER, as_of TEXT,"
  + " value_source TEXT, redemption_dates TEXT, returned_at TEXT,"
  + " returned_record_date TEXT, returned_source TEXT, disposed_at TEXT,"
  + " disposed_quantity REAL, disposed_type TEXT, disposed_source TEXT,"
  + " disposed_reason TEXT, disposed_cost_paise INTEGER, txn_key TEXT UNIQUE)";

test("an older database gains the bond term columns and lands on the same numbers", async () => {
  const old = new SQL.Database();
  old.run(OLD_HOLDING_SCHEMA);
  old.run("INSERT INTO holding(asset_id,security_id,label,issuer,category,quantity,"
    + "cost_paise,value_paise,face_paise,purchase_date,frequency,value_source,as_of)"
    + " VALUES('bonds','INE000000124','TESTD-11.90%-3-12-26-PVT','TEST DASHED ISSUER',"
    + "'bond',2,20000000,21000000,500000,'2024-06-06','Monthly','CAS','2026-10-31')");
  const plain = {
    label: "TESTD-11.90%-3-12-26-PVT", category: "bond", quantity: 2,
    cost_paise: 20000000, value_paise: 21000000, face_paise: 500000,
    purchase_date: "2024-06-06", frequency: "Monthly",
  };
  const before = bondAnalytics(plain);
  const store = makeStore(SQL, null);
  await store.open(old.export());

  const columns = store.query("PRAGMA table_info(holding)").map((r) => r.name);
  for (const name of ["coupon_pct", "coupon_source", "coupon_as_of",
    "maturity", "maturity_source", "maturity_as_of", "face_source", "face_as_of"]) {
    assert.ok(columns.includes(name), name);
  }
  const rows = store.listHoldings("bonds");
  assert.equal(rows.length, 1, "the old row is kept");
  const kept = rows[0];
  assert.equal(kept.label, plain.label);
  assert.equal(kept.quantity, 2);
  assert.equal(kept.cost_paise, 20000000);
  assert.equal(kept.value_paise, 21000000);
  assert.equal(kept.face_paise, 500000, "the stored face is untouched");
  assert.equal(kept.coupon_pct, null);
  assert.equal(kept.maturity, null);

  const after = bondAnalytics(kept);
  for (const key of ["couponPct", "maturity", "couponIncome", "lifetimeTotal",
    "lifetimeGain", "ytm", "capitalGain"]) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.equal(after.couponSource, "label", "the old row still reads its name");
  assert.equal(after.maturityGuessed, true);

  // The columns are writable in place, with provenance.
  store.upsertHolding("bonds", { ...kept, coupon_pct: 9.5, coupon_source: "SMEST",
    coupon_as_of: "2026-11-16", maturity: "2029-10-07", maturity_source: "SMEST",
    maturity_as_of: "2026-11-16" });
  const stored = store.listHoldings("bonds")[0];
  assert.equal(stored.coupon_pct, 9.5);
  assert.equal(stored.coupon_source, "SMEST");
  assert.equal(stored.maturity, "2029-10-07");
  assert.equal(stored.maturity_source, "SMEST");
  assert.deepEqual(bondMaturity(stored),
    { maturity: "2029-10-07", source: "SMEST", guessed: false });
  const terms = bondAnalytics(stored);
  assert.equal(terms.couponPct, 9.5);
  assert.equal(terms.couponSource, "SMEST");
  assert.equal(terms.couponGuessed, false);
  assert.equal(terms.maturityGuessed, false);
});

test("a report write keeps the terms and their provenance", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.replaceHoldings("bonds", [{
    security_id: "INE000000124", label: "9.50% TESTD 07 Oct 2029", category: "bond",
    quantity: 2, cost_paise: 20000000, face_paise: 1000000,
    coupon_pct: 9.5, coupon_source: "Motilal Oswal holdings report",
    coupon_as_of: "2026-11-05", maturity: "2029-10-07",
    maturity_source: "Motilal Oswal holdings report", maturity_as_of: "2026-11-05",
    face_source: "Motilal Oswal holdings report", face_as_of: "2026-11-05",
  }], "2026-11-05");
  const row = store.listHoldings("bonds")[0];
  assert.equal(row.coupon_pct, 9.5);
  assert.equal(row.coupon_source, "Motilal Oswal holdings report");
  assert.equal(row.coupon_as_of, "2026-11-05");
  assert.equal(row.maturity, "2029-10-07");
  assert.equal(row.maturity_source, "Motilal Oswal holdings report");
  assert.equal(row.face_source, "Motilal Oswal holdings report");
  assert.equal(bondAnalytics(row).couponSource, "Motilal Oswal holdings report");

  // A later snapshot that does not carry the terms must not erase them.
  store.replaceHoldings("bonds", [{
    security_id: "INE000000124", label: "TESTD", category: "bond",
    quantity: 3, cost_paise: 30000000,
  }], "2026-11-16");
  const kept = store.listHoldings("bonds")[0];
  assert.equal(kept.quantity, 3, "the new snapshot is written");
  assert.equal(kept.coupon_pct, 9.5);
  assert.equal(kept.coupon_source, "Motilal Oswal holdings report");
  assert.equal(kept.coupon_as_of, "2026-11-05");
  assert.equal(kept.maturity, "2029-10-07");
  assert.equal(kept.maturity_source, "Motilal Oswal holdings report");
  assert.equal(kept.face_paise, 1000000);
  assert.equal(kept.face_source, "Motilal Oswal holdings report");
});

test("an asset can carry a category, a manual value and notes", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "gold-locker", label: "Locker gold", category: "gold",
    subtype: "physical", bank: "SBI", holder: "mom", city: "Jaipur",
    value_paise: 48000000, value_date: "2026-03-31", notes: "22k, two chains" });
  const row = store.query("SELECT category, subtype, value_paise, value_date, notes"
    + " FROM account")[0];
  assert.equal(row.category, "gold");
  assert.equal(row.value_paise, 48000000);
  assert.equal(row.notes, "22k, two chains");
});

test("deleting an asset removes its facts, issues and lockers, not other assets", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", rows);
  store.importRows("icici", rows);
  store.createAccount({ id: "bob", label: "BOB", category: "bank", type: "savings" });
  store.saveLocker({ account_id: "hdfc", number: "L-1", contents: "Gold" });
  store.saveLocker({ account_id: "icici", number: "L-2", contents: "Papers" });
  store.setSetting("pan.salt", "abc");
  assert.equal(store.summary().facts, 6);
  store.deleteAccount("hdfc");
  assert.equal(store.summary().facts, 3);
  assert.equal(store.summary().accounts, 2);
  assert.equal(store.query("SELECT id FROM account ORDER BY id")[0].id, "bob");
  assert.equal(store.listLockers("hdfc").length, 0, "the deleted account's locker goes with it");
  assert.equal(store.listLockers("icici").length, 1, "another account's locker stays");
  assert.equal(store.getSetting("pan.salt"), "abc", "a global setting is not an account row");
});

test("deleting an asset clears its own cost sources and acceptances", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bank", label: "Bank", category: "bank", type: "savings" });
  store.createAccount({ id: "demat", label: "Demat", category: "demat", type: "equity" });
  store.setSetting(costSourcesKey("bank"), JSON.stringify([{ source: "report" }]));
  store.setSetting(costSourcesKey("demat"), JSON.stringify([{ source: "cas" }]));
  store.setSetting("bp.recon.accepted.bank", JSON.stringify({ ISIN: { asOf: "2026-01-01" } }));
  store.setSetting("bp.recon.accepted.demat", JSON.stringify({ OTHER: { asOf: "2026-01-01" } }));
  store.deleteAccount("bank");
  assert.equal(store.getSetting(costSourcesKey("bank")), null);
  assert.equal(store.getSetting("bp.recon.accepted.bank"), null);
  assert.ok(store.getSetting(costSourcesKey("demat")),
    "another account keeps its cost sources");
  assert.ok(store.getSetting("bp.recon.accepted.demat"),
    "another account keeps its acceptances");
});

test("clearing every row removes lockers and saved settings", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", rows);
  store.createAccount({ id: "bob", label: "BOB", category: "bank", type: "savings" });
  store.saveLocker({ account_id: "bob", number: "L-1", contents: "Gold" });
  store.setSetting("pan.salt", "abc");
  store.setSetting("credentials.v1", "ciphertext");
  store.clearAll();
  assert.equal(store.summary().accounts, 0);
  assert.equal(store.summary().facts, 0);
  assert.equal(store.query("SELECT COUNT(*) AS n FROM locker")[0].n, 0);
  assert.equal(store.query("SELECT COUNT(*) AS n FROM setting")[0].n, 0);
});

test("the clear and re-import dialogs name the lockers, settings and vault they clear", () => {
  const source = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const clear = source.slice(source.indexOf('if (!confirm("Clear the current database?'),
    source.indexOf("const store = await bpStoreModule();", source.indexOf(
      'if (!confirm("Clear the current database?')));
  assert.match(clear, /locker/i);
  assert.match(clear, /setting/i);
  assert.match(clear, /vault/i);
  const reimport = source.slice(source.indexOf("This clears every account"),
    source.indexOf("</div>", source.indexOf("This clears every account")));
  assert.match(reimport, /locker/i);
  assert.match(reimport, /vault/i);
  assert.doesNotMatch(reimport, /vault are kept/,
    "the dialog cannot keep a vault the clear writer deletes");
});

test("Home shows the hidden-row notice and offers Undo", () => {
  const source = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const home = source.slice(source.indexOf("async function renderRealHome"),
    source.indexOf("async function renderGaps"));
  assert.match(home, /summaryHiddenCard\(hiddenSummary\)/,
    "the notice is painted on Home");
  assert.match(home, /SUMMARY_NOTICE_KEY/,
    "dismissing the notice is remembered");
  assert.match(source, /window\.bpSummaryUndo = async/,
    "the notice can undo the hidden rows");
  assert.match(source, /ignored: renderIgnored/,
    "the hidden rows have their own view");
});

test("both delete dialogs and the receipts name lockers and the vault", () => {
  const source = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const single = source.slice(source.indexOf("window.bpAssetDelete = async"),
    source.indexOf("// The automatic Drive copy"));
  assert.match(single, /locker/i, "the single delete names lockers");
  assert.match(single, /bank-login vault/i, "the single delete names the vault");
  assert.match(single, /vault was kept/i, "the single receipt says the vault stayed");
  const bulk = source.slice(source.indexOf("function bulkReceiptHtml"),
    source.indexOf("window.bpAssetBulkReceiptDismiss"));
  assert.match(bulk, /locker/i, "the bulk receipt names lockers");
  assert.match(bulk, /bank-login vault/i, "the bulk receipt names the vault");
});

test("financial fields survive a round trip", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "fd-1", label: "SBI FD", category: "fd", subtype: "fd",
    principal_paise: 10000000, rate_bps: 725, start_date: "2024-01-01",
    maturity_date: "2027-01-01", interest_paid_paise: 0,
    meta: { compounding: "quarterly" } });
  const row = store.query("SELECT principal_paise, rate_bps, start_date, maturity_date,"
    + " meta FROM account")[0];
  assert.equal(row.principal_paise, 10000000);
  assert.equal(row.rate_bps, 725);
  assert.equal(row.start_date, "2024-01-01");
  assert.equal(JSON.parse(row.meta).compounding, "quarterly");
});

test("month flow counts credits and debits separately", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", rows);
  const flow = store.monthFlow("2024-04-01");
  assert.equal(flow.inn, 149525);
  assert.equal(flow.out, 170000);
  assert.equal(flow.n, 3);
});

test("a transaction can be corrected in place", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("a", [{ date: "2026-01-01", amount: 100, balance: 1000, description: "X" }]);
  const id = store.query("SELECT id FROM fact")[0].id;
  assert.equal(store.updateFact(id, { amount_paise: 200, balance_paise: 1200, narration: "Y" }), true);
  const row = store.query("SELECT amount_paise a, balance_paise b, narration n FROM fact")[0];
  assert.equal(row.a, 200);
  assert.equal(row.b, 1200);
  assert.equal(row.n, "Y");
  assert.equal(store.updateFact(id, { nope: 1 }), false);
});

test("a re-import corrects a changed running balance instead of duplicating", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const first = store.importRows("scb", [{ date: "2026-08-14", amount: -283384,
    balance: 31000018, description: "IN3OT260731000BK NOSTROACCOUNT|STANDARD CHARTER" }]);
  assert.equal(first.inserted, 1);
  const again = store.importRows("scb", [{ date: "2026-08-14", amount: -283384,
    balance: 8296611, description: "IN3OT260731000BK NOSTROACCOUNT|STANDARD CHARTER" }]);
  assert.equal(again.inserted, 0);
  assert.equal(again.corrected, 1);
  const rows = store.query("SELECT balance_paise AS b FROM fact");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].b, 8296611);
});

test("monthly flows group every month, newest first", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", rows);
  store.importRows("hdfc", [
    { date: "2024-05-01", amount: -25000, balance: 11954525, description: "RENT" },
    { date: "", amount: 500, balance: 11955025, description: "NO DATE" },
  ]);
  const months = store.monthlyFlows();
  assert.equal(months.length, 2);
  assert.equal(months[0].month, "2024-05");
  assert.equal(months[0].inn, 0);
  assert.equal(months[0].out, 25000);
  assert.equal(months[0].n, 1);
  assert.equal(months[1].month, "2024-04");
  assert.equal(months[1].inn, 149525);
  assert.equal(months[1].out, 170000);
  assert.equal(store.monthlyFlows(1).length, 1);
});

test("a setting round-trips through the store", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.setSetting("credentials.v1", "ciphertext");
  assert.equal(store.getSetting("credentials.v1"), "ciphertext");
  assert.equal(store.getSetting("missing"), null);
});

test("manual holdings survive a report sync", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds1", label: "Bonds", category: "bonds" });
  const id = store.upsertHolding("bonds1", { label: "10.00% TEST 31 DEC 2030",
    security_id: "INE000000001", quantity: 1, cost_paise: 100000,
    purchase_date: "2024-01-01", rating: "AA", frequency: "Annual" });
  assert.ok(id);
  let rows = store.listHoldings("bonds1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "manual");
  assert.equal(rows[0].rating, "AA");

  store.upsertHolding("bonds1", { id, label: "10.50% TEST 31 DEC 2030",
    security_id: "INE000000001", quantity: 2, cost_paise: 200000 });
  rows = store.listHoldings("bonds1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, 2);
  assert.match(rows[0].label, /10\.50%/);

  const kept = store.replaceHoldings("bonds1", [
    { security_id: "INE000000002", label: "9.00% OTHER 31 DEC 2028",
      quantity: 1, cost_paise: 500000 }], "2026-10-27");
  assert.equal(kept.manualKept, 1);
  assert.equal(kept.manualSuperseded, 0);
  rows = store.listHoldings("bonds1");
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.security_id === "INE000000001").source, "manual");
  assert.equal(rows.find((r) => r.security_id === "INE000000002").source, "report");

  const replaced = store.replaceHoldings("bonds1", [
    { security_id: "INE000000001", label: "10.00% TEST 31 DEC 2030",
      quantity: 1, cost_paise: 100000,
      supersedes_id: rows.find((r) => r.security_id === "INE000000001"
        && r.source === "manual")?.id }], "2026-10-28");
  assert.equal(replaced.manualSuperseded, 1);
  assert.equal(replaced.manualKept, 0);
  rows = store.listHoldings("bonds1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "manual");
  assert.equal(store.deleteHolding(rows[0].id), true);
  assert.equal(store.listHoldings("bonds1").length, 0);
});

test("a replaced manual lot keeps its manual source", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-manual", label: "Bonds", category: "bonds" });
  store.upsertHolding("bonds-manual", { security_id: "INE000000001",
    label: "10.00% TEST 31 DEC 2030", quantity: 100, cost_paise: 100000,
    purchase_date: "2024-01-01" });
  const [manual] = store.listHoldings("bonds-manual");
  assert.equal(manual.source, "manual");
  store.replaceHoldings("bonds-manual", [
    { ...manual, quantity: 60, cost_paise: 60000 },
    { security_id: "INE000000001", label: "10.00% TEST 31 DEC 2030",
      category: "bond", quantity: 0, cost_paise: 0, value_paise: 0,
      disposed_at: "2026-08-12", disposed_quantity: 40, disposed_type: "sale",
      disposed_source: "CAS", disposed_reason: "SALE", disposed_cost_paise: 40000 },
  ], "2026-08-31");
  const rows = store.listHoldings("bonds-manual");
  const live = rows.find((row) => !row.disposed_at);
  assert.equal(live.quantity, 60);
  assert.equal(live.source, "manual");
  assert.equal(rows.filter((row) => row.disposed_at).length, 1);
});

test("a broker plan updates a hand-entered lot only when the ask is accepted", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-file", label: "Bonds", category: "bonds" });
  store.upsertHolding("bonds-file", { security_id: "INE000000001",
    label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01",
    as_of: "2026-01-01" });
  const [manual] = store.listHoldings("bonds-file");
  assert.equal(manual.source, "manual");
  const plan = planMerge({
    incoming: { kind: "motilal", label: "Motilal", asOf: "2026-11-12",
      categories: ["bond"],
      rows: [{ isin: "INE000000001", label: "9.00% TEST BOND 31 Dec 2026",
        category: "bond", quantity: 10, valuePaise: 1200000, costPaise: 200000,
        purchaseDate: "2024-06-06" }] },
    existing: { identity: { source: "", asOf: "" }, snapshot: { source: "", asOf: "" },
      flow: { source: "", asOf: "" }, cost: { source: "", asOf: "", manual: false },
      manualAsOf: "", holdings: [manual] },
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const source = { family: "motilal", label: "Motilal", asOf: "2026-11-12" };
  store.replaceHoldings("bonds-file",
    mergeRowsFromPlan([manual], plan, source, false), "2026-11-12");
  let rows = store.listHoldings("bonds-file");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, 8);
  assert.equal(rows[0].cost_paise, 150000);
  assert.equal(rows[0].source, "manual");
  assert.equal(rows[0].adopted_at, "");

  const accepted = mergeRowsFromPlan(rows, plan, source, true);
  const replaced = store.replaceHoldings("bonds-file", accepted, "2026-11-12");
  assert.equal(replaced.manualSuperseded, 1);
  rows = store.listHoldings("bonds-file");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, 10);
  assert.equal(rows[0].cost_paise, 200000);
  assert.equal(rows[0].value_paise, 1200000);
  assert.equal(rows[0].source, "manual");
  assert.equal(rows[0].adopted_at, "2026-11-12");
});

test("replaceHoldings refuses an unmarked report row over a hand-entered holding", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "guard-file", label: "Bonds", category: "bonds" });
  store.upsertHolding("guard-file", { security_id: "INE000000001",
    label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01" });
  const [manual] = store.listHoldings("guard-file");
  assert.equal(manual.source, "manual");
  assert.throws(() => store.replaceHoldings("guard-file", [
    { security_id: "INE000000001", label: "9.00% TEST BOND 31 Dec 2026",
      category: "bond", quantity: 10, cost_paise: 200000, value_paise: 1200000 },
  ], "2026-11-12", { caller: "holdings file test" }),
  /INE000000001[\s\S]*holdings file test/);
  const rows = store.listHoldings("guard-file");
  assert.equal(rows.length, 1, "nothing was deleted or inserted");
  assert.equal(rows[0].quantity, 8);
  assert.equal(rows[0].source, "manual");
});

test("a supersede by row id writes the file facts and keeps the manual source", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "guard-supersede", label: "Bonds", category: "bonds" });
  store.upsertHolding("guard-supersede", { security_id: "INE000000001",
    label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01" });
  const [manual] = store.listHoldings("guard-supersede");
  store.replaceHoldings("guard-supersede", [{
    security_id: "INE000000001", label: "9.00% TEST BOND 31 Dec 2026",
    category: "bond", quantity: 10, cost_paise: 200000, value_paise: 1200000,
    source: "manual", adopted_at: "2026-11-12", supersedes_id: manual.id,
  }], "2026-11-12", { caller: "test supersede" });
  const rows = store.listHoldings("guard-supersede");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, 10);
  assert.equal(rows[0].cost_paise, 200000);
  assert.equal(rows[0].value_paise, 1200000);
  assert.equal(rows[0].source, "manual");
  assert.equal(rows[0].adopted_at, "2026-11-12");
});

test("the same transaction key continues a hand-entered row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "guard-key", label: "Bonds", category: "bonds" });
  store.upsertHolding("guard-key", { security_id: "INE000000001",
    label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01" });
  const [manual] = store.listHoldings("guard-key");
  store.replaceHoldings("guard-key", [{
    security_id: manual.security_id, label: manual.label, category: manual.category,
    quantity: manual.quantity, cost_paise: manual.cost_paise,
    value_paise: 800000, txn_key: manual.txn_key,
  }], "2026-11-12", { caller: "test continuation" });
  const rows = store.listHoldings("guard-key");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value_paise, 800000);
  assert.equal(rows[0].source, "manual");
});

test("a hand edit clears adoption so the next newer file asks again", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "adopt-edit", label: "Bonds", category: "bonds" });
  store.upsertHolding("adopt-edit", { security_id: "INE000000001",
    label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01",
    as_of: "2026-01-01" });
  const [manual] = store.listHoldings("adopt-edit");
  const source = { family: "motilal", label: "Motilal", asOf: "2026-11-12" };
  const existing = () => ({
    identity: { source: "", asOf: "" },
    snapshot: { source: "motilal", asOf: "2026-11-12" },
    flow: { source: "", asOf: "" },
    cost: { source: "", asOf: "", manual: false },
    manualAsOf: "", holdings: store.listHoldings("adopt-edit"),
  });
  const first = planMerge({
    incoming: { kind: "motilal", label: "Motilal", asOf: "2026-11-12",
      categories: ["bond"],
      rows: [{ isin: "INE000000001", label: "9.00% TEST BOND 31 Dec 2026",
        category: "bond", quantity: 10, valuePaise: 1200000, costPaise: 200000,
        purchaseDate: "2024-06-06" }] },
    existing: existing(), today: "2026-11-14",
  });
  assert.equal(first.summary.ask, 1);
  store.replaceHoldings("adopt-edit",
    mergeRowsFromPlan([manual], first, source, true), source.asOf);
  let [adopted] = store.listHoldings("adopt-edit");
  assert.equal(adopted.adopted_at, "2026-11-12");

  store.upsertHolding("adopt-edit", {
    id: adopted.id,
    ...bondHoldingPatch({ label: "9.00% TEST BOND 31 Dec 2026",
      isin: "INE000000001", units: 10, cost: 200000, value: 1300000,
      asOf: "2026-11-15", purchaseDate: "2024-06-06" }),
    ...adoptionReset(adopted),
  });
  [adopted] = store.listHoldings("adopt-edit");
  assert.equal(adopted.adopted_at, "");
  assert.equal(adopted.source, "manual");
  assert.equal(adopted.value_paise, 1300000);

  const second = planMerge({
    incoming: { kind: "motilal", label: "Motilal", asOf: "2026-11-20",
      categories: ["bond"],
      rows: [{ isin: "INE000000001", label: "9.00% TEST BOND 31 Dec 2026",
        category: "bond", quantity: 12, valuePaise: 1400000, costPaise: null,
        purchaseDate: "2024-06-06" }] },
    existing: existing(), today: "2026-11-21",
  });
  assert.equal(second.summary.ask, 1);
  const decision = second.decisions.find((item) => item.action === "ask");
  assert.ok(decision.changes.some((change) => change.field === "quantity"
    && change.requiresConfirm));
});

test("a CAS plan carries a manual holding's source through replaceHoldings", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "cas-manual", label: "Demat", category: "demat" });
  store.upsertHolding("cas-manual", { security_id: "INE000000001",
    label: "10.00% MANUAL 31 DEC 2030", quantity: 100, cost_paise: 100000 });
  const before = store.listHoldings("cas-manual");
  assert.equal(before[0].source, "manual");
  const plan = casApplyRows({ existing: before, asOf: "2026-08-31",
    holdings: [{ isin: "INE000000001", label: "MANUAL BOND", kind: "bond",
      quantity: 100, valuePaise: 1000000, couponPct: 10, maturity: "2030-12-31" }] });
  store.replaceHoldings("cas-manual", plan.rows, "2026-08-31");
  assert.equal(store.listHoldings("cas-manual")[0].source, "manual");
});

test("a CAS merges a hand-entered and a report row only when both are the same lot", async () => {
  const isin = "INE000000001";
  for (const reverse of [false, true]) {
    const store = makeStore(SQL, null);
    await store.open();
    store.createAccount({ id: "cas-dup", label: "Demat", category: "demat" });
    // A report row and the same lot entered by hand. Same purchase date and
    // cost are the proof that these two records are one lot, not two.
    store.replaceHoldings("cas-dup", [{
      security_id: isin, label: "10.00% TEST BOND 31 DEC 2030", category: "bond",
      quantity: 100, cost_paise: 200000, value_paise: 1000000,
      purchase_date: "2024-06-06", source: "report", rating: "A",
      frequency: "Monthly Payout", as_of: "2026-11-05",
    }], "2026-11-05");
    store.upsertHolding("cas-dup", {
      security_id: isin, label: "10.00% MANUAL 31 DEC 2030", category: "bond",
      quantity: 100, cost_paise: 200000, purchase_date: "2024-06-06",
      rating: "AA", frequency: "Annual",
    });
    const existing = store.listHoldings("cas-dup");
    assert.equal(existing.length, 2);
    const plan = casApplyRows({
      existing: reverse ? existing.slice().reverse() : existing,
      holdings: [{ isin, label: "TEST BOND", kind: "bond", quantity: 40,
        valuePaise: 400000, couponPct: 9, maturity: "2030-12-31" }],
      asOf: "2026-08-31",
    });
    assert.equal(plan.warnings.length, 0);
    store.replaceHoldings("cas-dup", plan.rows, "2026-08-31",
      { caller: "cas duplicate test" });
    const rows = store.listHoldings("cas-dup");
    assert.equal(rows.length, 1, "one lot resolves to one live position");
    const row = rows[0];
    assert.equal(row.source, "manual", "the row stays the person's");
    assert.equal(row.adopted_at, "2026-08-31", "the statement is its authority");
    assert.equal(row.quantity, 40, "the file's quantity");
    assert.equal(row.value_paise, 400000, "the file's value");
    assert.equal(row.purchase_date, "2024-06-06", "the lot's purchase date survives");
    assert.equal(row.frequency, "Monthly Payout", "the report row's facts carry");
    assert.equal(row.rating, "A", "the report row's rating carries");
    assert.equal(row.cost_paise, 200000, "the report row's cost carries");
  }
});

test("a CAS keeps two different lots and names both purchase dates", async () => {
  const isin = "INE000000001";
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "cas-lots", label: "Demat", category: "demat" });
  store.replaceHoldings("cas-lots", [{
    security_id: isin, label: "10.00% TEST BOND 31 DEC 2030", category: "bond",
    quantity: 100, cost_paise: 200000, value_paise: 1000000,
    purchase_date: "2024-06-06", source: "report", rating: "A",
    frequency: "Monthly Payout", as_of: "2026-11-05",
  }], "2026-11-05");
  store.upsertHolding("cas-lots", {
    security_id: isin, label: "10.00% MANUAL 31 DEC 2030", category: "bond",
    quantity: 100, cost_paise: 100000, purchase_date: "2024-01-01",
    rating: "AA", frequency: "Annual",
  });
  const existing = store.listHoldings("cas-lots");
  const plan = casApplyRows({
    existing,
    holdings: [{ isin, label: "TEST BOND", kind: "bond", quantity: 40,
      valuePaise: 400000, couponPct: 9, maturity: "2030-12-31" }],
    asOf: "2026-08-31",
  });
  assert.equal(plan.keptLots, 1, "the report lot is kept");
  assert.equal(plan.manualKept, 1, "the hand-entered lot is kept");
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /INE000000001/);
  assert.match(plan.warnings[0], /2 live lots/);
  assert.match(plan.warnings[0], /row was not applied/);
  store.replaceHoldings("cas-lots", plan.rows, "2026-08-31",
    { caller: "cas lot test" });
  const rows = store.listHoldings("cas-lots");
  assert.equal(rows.length, 2, "both lots survive the write");
  const manual = rows.find((row) => row.source === "manual");
  const report = rows.find((row) => row.source === "report");
  assert.equal(manual.purchase_date, "2024-01-01");
  assert.equal(report.purchase_date, "2024-06-06");
  assert.equal(manual.cost_paise, 100000);
  assert.equal(report.cost_paise, 200000);
  assert.equal(rows.some((row) => row.quantity === 40), false,
    "the statement's total is not put on one lot");
});

test("holdings replace as a snapshot, not append", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "zerodha", label: "Zerodha", category: "demat" });
  const lots = [
    { security_id: "INE999900264", label: "Test Energy", quantity: 10,
      cost_paise: 12500000, value_paise: 15000000, source_row: 2 },
    { security_id: "INE000000022", label: "TEST DEBT", quantity: 5,
      cost_paise: 5000000, value_paise: 5250000, source_row: 3 },
  ];
  store.replaceHoldings("zerodha", lots, "2026-03-31");
  assert.equal(store.listHoldings("zerodha").length, 2);
  store.replaceHoldings("zerodha", lots.slice(0, 1), "2026-04-30");
  assert.equal(store.listHoldings("zerodha").length, 1);
});

test("holdings keep rating, frequency and purchase yield", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds", label: "Bonds", category: "bonds" });
  store.replaceHoldings("bonds", [{
    security_id: "INE000000001", label: "10.00% TEST 01 JAN 2030", category: "bond",
    rating: "AA", frequency: "Monthly Payout", yield_bps: 1100, payout_paise: 87055,
    quantity: 1, cost_paise: 100000, value_paise: null, purchase_date: "2025-01-01",
    interest_date: "2026-11-01",
  }], "2026-10-26");
  const row = store.listHoldings("bonds")[0];
  assert.equal(row.rating, "AA");
  assert.equal(row.frequency, "Monthly Payout");
  assert.equal(row.yield_bps, 1100);
  assert.equal(row.payout_paise, 87055);
  assert.equal(row.purchase_date, "2025-01-01");
});

test("a disposal record keeps its event key and stays out of cost totals", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "sold-demat", label: "Demat", category: "demat" });
  store.replaceHoldings("sold-demat", [{
    security_id: "INE000000031", label: "9.00% TEST BOND 31 Dec 2028", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0,
    disposed_at: "2026-08-12", disposed_quantity: 40, disposed_type: "sale",
    disposed_source: "CAS", disposed_reason: "SALE", disposed_cost_paise: 80000,
    txn_key: "INE000000031|2026-08-12|sale|40|a1b2c3d4",
    as_of: "2026-08-12",
  }, {
    security_id: "INE000000032", label: "8.00% OTHER BOND", category: "bond",
    quantity: 5, cost_paise: 50000, value_paise: 52000,
  }], "2026-08-31");
  const rows = store.listHoldings("sold-demat");
  const sold = rows.find((row) => row.security_id === "INE000000031");
  assert.equal(sold.quantity, 0);
  assert.equal(sold.disposed_at, "2026-08-12");
  assert.equal(sold.disposed_quantity, 40);
  assert.equal(sold.disposed_type, "sale");
  assert.equal(sold.disposed_source, "CAS");
  assert.equal(sold.disposed_cost_paise, 80000);
  assert.equal(sold.txn_key, "INE000000031|2026-08-12|sale|40|a1b2c3d4");
  const totals = store.query("SELECT SUM(cost_paise) AS cost, SUM(value_paise) AS value"
    + " FROM holding WHERE asset_id='sold-demat'")[0];
  assert.equal(totals.cost, 50000);
  assert.equal(totals.value, 52000);
  const liveCount = store.query("SELECT COUNT(*) AS n FROM holding"
    + " WHERE asset_id='sold-demat' AND (disposed_at IS NULL OR disposed_at='')")[0].n;
  assert.equal(liveCount, 1);
});

test("the same sale leaves a sold row in each account that holds it", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "acct-a", label: "Demat A", category: "demat" });
  store.createAccount({ id: "acct-b", label: "Demat B", category: "demat" });
  const event = { isin: "INE000000041", date: "2026-08-12", type: "SALE",
    description: "SALE", quantity: 100, openingPaise: 10000, creditPaise: 0,
    debitPaise: 10000, closingPaise: 0 };
  const lot = () => ({ security_id: "INE000000041", label: "TEST BOND",
    category: "bond", quantity: 100, cost_paise: 100000, value_paise: 100000,
    as_of: "2026-07-31" });
  const a = applyCasEvents([lot()], [event], { assetId: "acct-a" });
  const b = applyCasEvents([lot()], [event], { assetId: "acct-b" });
  store.replaceHoldings("acct-a", a.rows, "2026-08-31");
  store.replaceHoldings("acct-b", b.rows, "2026-08-31");
  const aRows = store.listHoldings("acct-a");
  const bRows = store.listHoldings("acct-b");
  assert.equal(aRows.length, 1);
  assert.equal(bRows.length, 1);
  assert.equal(aRows[0].disposed_at, "2026-08-12");
  assert.equal(bRows[0].disposed_at, "2026-08-12");
  assert.equal(aRows[0].txn_key, casEventKey(event, "acct-a"));
  assert.equal(bRows[0].txn_key, casEventKey(event, "acct-b"));
  assert.notEqual(aRows[0].txn_key, bRows[0].txn_key);
});

test("holdings totals appear on the asset row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "zerodha", label: "Zerodha", category: "demat" });
  store.replaceHoldings("zerodha", [
    { security_id: "A", label: "A", quantity: 1, cost_paise: 100, value_paise: 125 },
    { security_id: "B", label: "B", quantity: 1, cost_paise: 200, value_paise: 175 },
  ], "2026-03-31");
  const row = store.query("SELECT"
    + " (SELECT SUM(cost_paise) FROM holding WHERE asset_id='zerodha') AS holdings_cost,"
    + " (SELECT SUM(value_paise) FROM holding WHERE asset_id='zerodha') AS holdings_value,"
    + " (SELECT COUNT(*) FROM holding WHERE asset_id='zerodha') AS holdings_count")[0];
  assert.equal(row.holdings_cost, 300);
  assert.equal(row.holdings_value, 300);
  assert.equal(row.holdings_count, 2);
});

test("a balance break can be listed and resolved", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B" },
  ]);
  const open = store.listIssues();
  assert.equal(open.length, 1);
  assert.equal(open[0].account, "hdfc");
  store.resolveIssue(open[0].id, "accepted");
  assert.equal(store.listIssues().length, 0);
});

test("re-importing held rows does not add review items", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const broken = [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B" },
  ];
  store.importRows("hdfc", broken);
  const first = store.summary().issues;
  store.importRows("hdfc", broken);
  assert.equal(store.summary().issues, first);
});

test("searchFacts filters by description, date, amount and account", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "hdfc-dad", label: "HDFC savings", bank: "HDFC" });
  store.createAccount({ id: "icici-dad", label: "ICICI savings", bank: "ICICI" });
  store.importRows("hdfc-dad", [
    { date: "2024-04-02", amount: 149525, balance: 12149525, description: "SALARY CR" },
    { date: "2024-04-03", amount: -120000, balance: 12029525, description: "UPI MERCHANT" },
  ]);
  store.importRows("icici-dad", [
    { date: "2024-05-01", amount: -50000, balance: 500000, description: "ATM" },
  ]);
  const salary = store.searchFacts({ q: "salary" });
  assert.equal(salary.totals.n, 1);
  assert.equal(salary.rows[0].description, "SALARY CR");
  assert.equal(salary.rows[0].account_label, "HDFC savings");
  const april = store.searchFacts({ from: "2024-04-01", to: "2024-04-30" });
  assert.equal(april.totals.n, 2);
  const debits = store.searchFacts({ min: -200000, max: -10000 });
  assert.equal(debits.totals.n, 2);
  const onlyIcici = store.searchFacts({ account: "icici-dad" });
  assert.equal(onlyIcici.totals.n, 1);
  const page = store.searchFacts({ limit: 1, offset: 1 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.totals.n, 3);
});

test("an IFSC and branch can be added to an existing asset", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "sbi-dad", label: "SBI", bank: "SBI" });
  assert.equal(store.updateAccount("sbi-dad", { ifsc: "SBIN0001234", branch: "Pitampura" }), true);
  const row = store.query("SELECT ifsc, branch FROM account WHERE id='sbi-dad'")[0];
  assert.equal(row.ifsc, "SBIN0001234");
  assert.equal(row.branch, "Pitampura");
});

test("validation and the gap filter find a blank date and a blank balance", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "hdfc-dad", label: "HDFC savings", bank: "HDFC" });
  store.importRows("hdfc-dad", [
    { date: "", amount: 100000, balance: null, description: "NO DATE OR BALANCE" },
    { date: "2024-04-02", amount: -50000, balance: 50000, description: "NORMAL" },
  ]);
  const noDate = store.searchFacts({ gap: "date" });
  assert.equal(noDate.totals.n, 1);
  const noBalance = store.searchFacts({ gap: "balance" });
  assert.equal(noBalance.totals.n, 1);
  const v = store.validation();
  assert.equal(v.accounts.length, 1);
  assert.equal(v.accounts[0].missing_date, 1);
  assert.equal(v.accounts[0].missing_balance, 1);
  assert.equal(v.duplicates, 0);
  assert.equal(v.totals.facts, 2);
  assert.equal(v.totals.accounts, 1);
});

test("a holding current value can be updated without changing its cost", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-a", label: "Bonds", category: "bonds" });
  store.replaceHoldings("bonds-a", [
    { security_id: "INE000000001", label: "A bond", quantity: 1,
      cost_paise: 100000, value_paise: 100000, source_row: 2 },
  ], "2024-04-01");
  const before = store.listHoldings("bonds-a")[0];
  assert.ok(before.id);
  store.updateHoldingValue(before.id, 105000);
  const after = store.listHoldings("bonds-a")[0];
  assert.equal(after.cost_paise, 100000);
  assert.equal(after.value_paise, 105000);
});

test("a holding keeps the issuer name from the lookup", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-is", label: "Bonds", category: "bonds" });
  const issuer = "Test Capital Advisors Private Limited";
  store.upsertHolding("bonds-is", { label: "11.9% TESTD", security_id: "INE000000023",
    issuer, redemption_dates: "2026-06-03,2026-12-03", value_source: "CAS",
    face_paise: 1000000, quantity: 2, cost_paise: 19527582 });
  let row = store.listHoldings("bonds-is")[0];
  assert.equal(row.issuer, issuer);
  assert.equal(row.redemption_dates, "2026-06-03,2026-12-03");
  assert.equal(row.value_source, "CAS");
  assert.equal(row.face_paise, 1000000);
  // A report replace carries it too. Naming the stored row is the consent
  // the store now requires before it replaces a hand-entered row.
  store.replaceHoldings("bonds-is", [{ label: "11.9% TESTD 03 Dec 2026",
    security_id: "INE000000023", issuer, redemption_dates: "2026-06-03,2026-12-03",
    quantity: 2, cost_paise: 19527582, supersedes_id: row.id }], "2026-09-30");
  row = store.listHoldings("bonds-is")[0];
  assert.equal(row.issuer, issuer);
  assert.equal(row.redemption_dates, "2026-06-03,2026-12-03");
  assert.equal(row.as_of, "2026-09-30");
});

test("a mark keeps its date until a new value is entered", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-vd", label: "Bonds", category: "bonds" });
  store.replaceHoldings("bonds-vd", [
    { security_id: "INE000000001", label: "A bond", quantity: 1,
      cost_paise: 100000, value_paise: 100000, source_row: 1 },
  ], "2026-10-26");
  const row = store.listHoldings("bonds-vd")[0];
  assert.equal(row.as_of, "2026-10-26");

  // Editing the label must not reset the day the value was marked.
  store.upsertHolding("bonds-vd", { ...row, label: "10.00% A 31 DEC 2030" });
  assert.equal(store.listHoldings("bonds-vd")[0].as_of, "2026-10-26");

  // A newly entered value carries the date it was entered for.
  store.updateHoldingValue(row.id, 101000, "2026-11-11");
  const later = store.listHoldings("bonds-vd")[0];
  assert.equal(later.value_paise, 101000);
  assert.equal(later.as_of, "2026-11-11");

  // A report row that carries its own newer date keeps it; the argument is
  // only the fallback for rows that do not.
  store.replaceHoldings("bonds-vd", [
    { security_id: "INE000000001", label: "A bond", quantity: 1,
      cost_paise: 100000, value_paise: 102000, as_of: "2026-11-09", source_row: 1 },
  ], "2026-10-26");
  assert.equal(store.listHoldings("bonds-vd")[0].as_of, "2026-11-09");
});

test("editing a bond keeps the principal already returned and its schedule", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bonds-edit", label: "Bonds", category: "bonds" });
  const id = store.upsertHolding("bonds-edit", {
    security_id: "INE000000001", label: "10.00% TEST 31 DEC 2030",
    category: "bond", issuer: "Test Issuer", rating: "AA", frequency: "Quarterly",
    quantity: 10, cost_paise: 1000000, face_paise: 100000,
    purchase_date: "2024-01-01", interest_date: "2026-12-31", payout_paise: 25000,
    yield_bps: 1050, value_paise: 1020000, value_source: "BSE",
    as_of: "2026-11-01", future_interest_paise: 75000,
    future_principal_paise: 500000, principal_dates: "2027-06-30,2027-12-31",
    returned_paise: 400000, returned_at: "2026-04-10",
    returned_record_date: "2026-04-12", returned_source: "bank",
  });

  // The payload bpBondHoldingSave writes when the coupon changed and the market
  // value was left alone: every control the form has is present, the untouched
  // mark is not. A field with no control is absent on purpose.
  store.upsertHolding("bonds-edit", {
    id,
    ...bondHoldingPatch({
      label: "10.50% TEST 31 DEC 2030",
      isin: "INE000000001",
      issuer: "Test Issuer",
      redemptions: "2027-06-30,2027-12-31",
      units: 10, cost: 1000000, face: 100000,
      value: 1020000, valueTouched: false, asOf: "2026-11-01",
      purchaseDate: "2024-01-01",
      rating: "AA", frequency: "Quarterly", payout: 25000,
      interestDate: "2026-12-31",
    }),
  });

  const row = store.listHoldings("bonds-edit")[0];
  assert.match(row.label, /10\.50%/);
  assert.equal(row.returned_paise, 400000, "principal already returned survives");
  assert.equal(row.returned_at, "2026-04-10");
  assert.equal(row.returned_record_date, "2026-04-12");
  assert.equal(row.returned_source, "bank");
  assert.equal(row.future_principal_paise, 500000, "the schedule survives");
  assert.equal(row.principal_dates, "2027-06-30,2027-12-31");
  assert.equal(row.future_interest_paise, 75000);
  assert.equal(row.category, "bond");
  assert.equal(row.yield_bps, 1050);
  assert.equal(row.value_paise, 1020000, "an untouched mark keeps its number");
  assert.equal(row.value_source, "BSE", "and its source");
  assert.equal(row.as_of, "2026-11-01", "and its date");

  // A mark the person does change is written as manual, with the new date.
  store.upsertHolding("bonds-edit", {
    id, ...bondHoldingPatch({ label: "10.50% TEST 31 DEC 2030",
      value: 1030000, valueTouched: true, asOf: "2026-11-05" }),
  });
  const remarked = store.listHoldings("bonds-edit")[0];
  assert.equal(remarked.value_paise, 1030000);
  assert.equal(remarked.value_source, "Manual");
  assert.equal(remarked.as_of, "2026-11-05");
  assert.equal(remarked.returned_paise, 400000);

  // A field the caller does name with null is cleared on purpose; the ones it
  // still does not name stay.
  store.upsertHolding("bonds-edit", { id, payout_paise: null, interest_date: "" });
  const cleared = store.listHoldings("bonds-edit")[0];
  assert.equal(cleared.payout_paise, null);
  assert.equal(cleared.interest_date, "");
  assert.equal(cleared.returned_paise, 400000);
  assert.equal(cleared.future_principal_paise, 500000);
});

test("searchFacts can sort by amount ascending and descending", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "sort-a", label: "Sort", bank: "S" });
  store.importRows("sort-a", [
    { date: "2024-04-01", amount: 300, balance: 300, description: "C" },
    { date: "2024-04-02", amount: -100, balance: 200, description: "A" },
    { date: "2024-04-03", amount: 200, balance: 400, description: "B" },
  ]);
  const asc = store.searchFacts({ sort: "amount", dir: 1 });
  assert.deepEqual(asc.rows.map((r) => r.amount), [-100, 200, 300]);
  const desc = store.searchFacts({ sort: "amount", dir: -1 });
  assert.deepEqual(desc.rows.map((r) => r.amount), [300, 200, -100]);
});

test("factIds lists every match, not just the rendered page", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bulk-a", label: "Bulk", bank: "B" });
  const many = Array.from({ length: 450 }, (_, i) => ({
    date: `2024-05-${String((i % 28) + 1).padStart(2, "0")}`,
    amount: i + 1, balance: i + 1,
    description: `ROW ${i + 1} ${i % 2 ? "SHOP" : "SALARY"}`,
  }));
  store.importRows("bulk-a", many);
  const ids = store.factIds({ account: "bulk-a" });
  assert.equal(ids.length, 450);
  assert.equal(new Set(ids).size, 450, "no duplicate ids");
  const firstPage = store.searchFacts({ account: "bulk-a" });
  assert.equal(firstPage.rows.length, 200, "the ledger itself still pages");
  assert.ok(ids.length > firstPage.rows.length, "the selection is not the page");

  const salary = store.factIds({ account: "bulk-a", q: "SALARY" });
  assert.equal(salary.length, 225);
  assert.ok(salary.every((id) => ids.includes(id)), "filtered ids stay in the account");
  const ranged = store.factIds({ account: "bulk-a", from: "2024-05-01", to: "2024-05-05" });
  assert.ok(ranged.length > 0 && ranged.length < ids.length);
  assert.deepEqual(store.factIds({ account: "bulk-a", q: "NO SUCH ROW" }), []);
});

test("Delete all is offered only for a whole-account selection", () => {
  assert.equal(showDeleteAll(0, 0), false, "an empty ledger has nothing to delete");
  assert.equal(showDeleteAll(0, 1046), false, "nothing selected");
  assert.equal(showDeleteAll(200, 1046), false, "one page is not the account");
  assert.equal(showDeleteAll(1046, 1046), true, "the whole account is selected");
  assert.equal(showDeleteAll(1047, 1046), false, "more than the account is not safe");
  assert.equal(showDeleteAll("1046", "1046"), true, "data attributes arrive as strings");
});

test("locker records stay with their account", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bob-dad", label: "BOB", bank: "Bank of Baroda",
    category: "bank", type: "savings" });
  const id = store.saveLocker({ account_id: "bob-dad", number: "402",
    branch: "Pitampura", size: "Medium", contents: "Gold jewellery, Property papers" });
  const list = store.listLockers("bob-dad");
  assert.equal(list.length, 1);
  assert.equal(list[0].number, "402");
  assert.match(list[0].contents, /Gold/);
  store.deleteLocker(id);
  assert.equal(store.listLockers("bob-dad").length, 0);
});

test("locker rent payments are found from the account's narrations", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bob-dad", label: "BOB", bank: "Bank of Baroda",
    category: "bank", type: "savings" });
  store.importRows("bob-dad", [
    { date: "2024-08-01", amount: -295000, balance: 1000000, description: "LOCKER RENT 402" },
    { date: "2024-09-01", amount: -50000, balance: 950000, description: "UPI" },
  ]);
  const rows = store.lockerPayments("bob-dad");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount_paise, -295000);
});

test("a date inversion is one review item, not a balance break", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("pnb", inverted);
  assert.equal(res.inserted, 6);
  assert.equal(res.breaks, 0);
  const issues = store.listIssues();
  assert.equal(issues.filter((i) => i.kind === "balance_break").length, 0);
  const odd = issues.filter((i) => i.kind === "out_of_order");
  assert.equal(odd.length, 1);
  assert.equal(odd[0].detail, "1 row (row 5) prints a date earlier than the row above;"
    + " balances chain, so the order is trusted");
  assert.equal(odd[0].account_id, "pnb");
});

test("a chained block with several date inversions is one item", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
    { date: "2024-04-05", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
    { date: "2024-04-04", amount: 5000, balance: 1085000, description: "C", source_row: 4 },
    { date: "2024-04-03", amount: -1000, balance: 1084000, description: "D", source_row: 5 },
    { date: "2024-04-06", amount: -2000, balance: 1082000, description: "E", source_row: 6 },
  ]);
  assert.equal(res.breaks, 0);
  const odd = store.listIssues().filter((i) => i.kind === "out_of_order");
  assert.equal(odd.length, 1);
  assert.equal(odd[0].detail, "2 rows (rows 4-5) print dates earlier than the row above;"
    + " balances chain, so the order is trusted");
});

test("a broken chain keeps one item per date inversion", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
    { date: "2024-04-05", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
    { date: "2024-04-04", amount: 5000, balance: 1084000, description: "C", source_row: 4 },
    { date: "2024-04-03", amount: -1000, balance: 1084000, description: "D", source_row: 5 },
    { date: "2024-04-06", amount: -2000, balance: 1082000, description: "E", source_row: 6 },
  ]);
  const odd = store.listIssues().filter((i) => i.kind === "out_of_order");
  assert.equal(odd.length, 2);
  assert.deepEqual(odd.map((i) => i.detail).sort(), [
    "printed after 2024-04-04 but dated 2024-04-03, row 5",
    "printed after 2024-04-05 but dated 2024-04-04, row 4",
  ]);
});

test("a blank date stays in printed order and is flagged, not dropped", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 150 },
    { date: "", amount: -20000, balance: 1080000, description: "NO DATE", source_row: 153 },
    { date: "2024-04-03", amount: -1000, balance: 1079000, description: "B", source_row: 154 },
  ]);
  assert.equal(res.inserted, 3);
  assert.equal(res.breaks, 0);
  assert.equal(store.summary().facts, 3);
  const issues = store.listIssues();
  assert.equal(issues.filter((i) => i.kind === "balance_break").length, 0);
  const undated = issues.filter((i) => i.kind === "no_date");
  assert.equal(undated.length, 1);
  assert.equal(undated[0].detail,
    "row 153 has no date; amount and balance imported as printed");
});

test("a back-dated second import joins in run-block order", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const first = [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B" },
  ];
  // The March file arrives second but belongs before April. Ordering by date
  // would still work here; ordering by import run would invent a break.
  const second = [
    { date: "2024-03-01", amount: 400000, balance: 400000, description: "C" },
    { date: "2024-03-02", amount: 600000, balance: 1000000, description: "D" },
  ];
  store.importRows("pnb", first);
  const res = store.importRows("pnb", second);
  assert.equal(res.inserted, 2);
  assert.equal(res.breaks, 0);
  assert.equal(store.balanceBreaks("pnb").length, 0);
});

test("re-check leaves an accepted balance break accepted", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B" },
  ]);
  const [open] = store.listIssues();
  assert.equal(open.kind, "balance_break");
  assert.equal(open.detail, "balance 10,790.00 expected 10,800.00, row 3");
  store.resolveIssue(open.id, "accepted");
  store.raw().run("INSERT INTO issue(fact_id,account_id,kind,detail) VALUES(?,?,?,?)",
    [null, "pnb", "no_date", "row 9 has no date; amount and balance imported as printed"]);

  const res = store.recheckAccount("pnb");
  assert.equal(res.cleared, 1, "the stale open item is cleared");
  assert.equal(res.added, 0, "the same break is already accepted");
  const states = store.query("SELECT kind, state, COUNT(*) AS n FROM issue"
    + " GROUP BY kind, state ORDER BY kind, state");
  assert.deepEqual(Object.fromEntries(states.map((r) => [`${r.kind}:${r.state}`, r.n])), {
    "balance_break:accepted": 1,
  });
});

test("a balance break names its source row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000,
      description: "A", source_row: 2 },
    { date: "2024-04-03", amount: -20000, balance: 1079000,
      description: "B", source_row: 2290 },
  ]);
  const open = store.listIssues().find((i) => i.kind === "balance_break");
  assert.equal(open.detail, "balance 10,790.00 expected 10,800.00, row 2290");
});

test("an older balance break without a row is left as stored", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.raw().run("INSERT INTO issue(fact_id,account_id,kind,detail) VALUES(?,?,?,?)",
    [null, "pnb", "balance_break", "balance 1,000.00 expected 1,100.00"]);
  const [open] = store.listIssues();
  assert.equal(open.detail, "balance 1,000.00 expected 1,100.00");
});

test("re-check derives all three review kinds from rows already held", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  // These rows were imported before Re-check learned the two oddity kinds.
  store.raw().run("DELETE FROM issue");

  const res = store.recheckAccount("pnb");
  assert.deepEqual(res, { cleared: 0, added: 3 });
  const open = store.listIssues();
  assert.equal(open.length, 3);
  assert.deepEqual(open.map((i) => i.kind).sort(),
    ["balance_break", "no_date", "out_of_order"]);
  const undated = open.find((i) => i.kind === "no_date");
  assert.equal(undated.detail,
    "row 4 has no date; amount and balance imported as printed");
  const odd = open.find((i) => i.kind === "out_of_order");
  assert.equal(odd.detail, "printed after 2024-04-05 but dated 2024-04-04, row 6");
});

test("a second re-check replaces the same items without duplicating them", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  const first = store.recheckAccount("pnb");
  assert.equal(first.added, 3);
  const before = store.listIssues().length;

  const second = store.recheckAccount("pnb");
  assert.equal(second.cleared, first.added);
  assert.equal(second.added, first.added);
  assert.equal(store.listIssues().length, before);
  const duplicates = store.query("SELECT fact_id, kind, COUNT(*) AS n FROM issue"
    + " WHERE state='open' GROUP BY fact_id, kind HAVING n > 1");
  assert.deepEqual(duplicates, []);
});

test("an accepted no-date item survives Re-check and is not reopened", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  const fact = store.query("SELECT id FROM fact WHERE txn_date IS NULL OR txn_date=''")[0];
  store.raw().run("DELETE FROM issue");
  store.raw().run("INSERT INTO issue(fact_id,account_id,kind,detail,state) VALUES(?,?,?,?,?)",
    [fact.id, "pnb", "no_date",
     "row 4 has no date; amount and balance imported as printed", "accepted"]);

  const res = store.recheckAccount("pnb");
  assert.equal(res.cleared, 0);
  assert.equal(res.added, 2, "the break and the inversion, not the accepted item");
  const accepted = store.query("SELECT COUNT(*) AS n FROM issue"
    + " WHERE kind='no_date' AND state='accepted'")[0].n;
  assert.equal(accepted, 1);
  const openNoDate = store.query("SELECT COUNT(*) AS n FROM issue"
    + " WHERE kind='no_date' AND state='open'")[0].n;
  assert.equal(openNoDate, 0);
});

test("a clean account has nothing to re-check", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc", rows);
  assert.deepEqual(store.recheckAccount("hdfc"), { cleared: 0, added: 0 });
  assert.deepEqual(store.listIssues(), []);
});

test("re-importing a file with an inversion adds no rows or items", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const first = store.importRows("pnb", inverted);
  assert.equal(first.inserted, 6);
  const again = store.importRows("pnb", inverted);
  assert.equal(again.inserted, 0);
  assert.equal(again.duplicates, 6);
  assert.equal(store.summary().facts, 6);
  assert.equal(store.summary().issues, 1);
});

test("a bulk re-check derives every open item from held rows in one pass", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  store.importRows("hdfc", rows);
  // The break was derived before the importer learned the two oddity kinds.
  store.raw().run("DELETE FROM issue WHERE kind<>'balance_break'");

  const res = store.recheckAll();
  assert.deepEqual(res, { accounts: 2, cleared: 1, added: 3 });
  const open = store.listIssues();
  assert.deepEqual(open.map((i) => `${i.account_id}:${i.kind}`).sort(),
    ["pnb:balance_break", "pnb:no_date", "pnb:out_of_order"]);
  assert.deepEqual(store.listIssues().filter((i) => i.account_id === "hdfc"), []);
});

test("a second bulk re-check replaces the same items and duplicates nothing", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  store.importRows("hdfc", rows);
  const first = store.recheckAll();
  const before = store.query("SELECT COUNT(*) AS n FROM issue")[0].n;

  const second = store.recheckAll();
  assert.equal(second.accounts, 2);
  assert.equal(second.cleared, first.added);
  assert.equal(second.added, first.added);
  assert.equal(store.query("SELECT COUNT(*) AS n FROM issue")[0].n, before);
  assert.deepEqual(store.query("SELECT fact_id, kind, COUNT(*) AS n FROM issue"
    + " GROUP BY fact_id, kind HAVING n > 1"), []);
});

test("an account without facts is neither re-checked nor counted", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  store.createAccount({ id: "empty-asset", label: "Empty asset" });
  const res = store.recheckAll();
  assert.deepEqual(res, { accounts: 1, cleared: 3, added: 3 });
  assert.equal(store.query("SELECT COUNT(*) AS n FROM issue"
    + " WHERE account_id='empty-asset'")[0].n, 0);
});

test("a bulk re-check on an empty store returns zeros", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  assert.deepEqual(store.recheckAll(), { accounts: 0, cleared: 0, added: 0 });
});

test("a bulk re-check keeps accepted and ignored decisions", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", reviewRows);
  const open = store.listIssues();
  const noDate = open.find((i) => i.kind === "no_date");
  const odd = open.find((i) => i.kind === "out_of_order");
  store.resolveIssue(noDate.id, "accepted");
  store.resolveIssue(odd.id, "ignored");

  const res = store.recheckAll();
  assert.equal(res.accounts, 1);
  assert.equal(res.cleared, 1, "only the open balance break is cleared");
  assert.equal(res.added, 1, "the accepted and ignored items are not reopened");
  const counts = store.query("SELECT kind, state, COUNT(*) AS n FROM issue"
    + " GROUP BY kind, state ORDER BY kind, state");
  assert.deepEqual(Object.fromEntries(counts.map((r) => [`${r.kind}:${r.state}`, r.n])), {
    "balance_break:open": 1,
    "no_date:accepted": 1,
    "out_of_order:ignored": 1,
  });
});

// ---------------------------------------------------------------------------
// Chain order: the printed direction is stored per row, not inferred from
// the physical line. source_row stays the line for review messages.
// ---------------------------------------------------------------------------

// A newest-first export after chronological(): oldest row first, with
// source_row still the physical line (line 2 is the newest row).
const descChrono = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 5 },
  { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B", source_row: 4 },
  { date: "2024-04-04", amount: 5000, balance: 1085000, description: "C", source_row: 3 },
  { date: "2024-04-05", amount: -1000, balance: 1084000, description: "D", source_row: 2 },
];

// The same statement printed oldest-first.
const ascChrono = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
  { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
  { date: "2024-04-04", amount: 5000, balance: 1085000, description: "C", source_row: 4 },
  { date: "2024-04-05", amount: -1000, balance: 1084000, description: "D", source_row: 5 },
];

// Seed a stored run without going through importRows, the way an older build
// left it behind. `seqs` overrides chain_seq; otherwise it follows source_row.
function seedRun(store, account, printed, seqs = null) {
  store.raw().run("INSERT INTO import_run(account_id,file,started_at,rows_read,rows_kept)"
    + " VALUES(?,?,?,?,?)", [account, "export.csv", "2026-01-01T00:00:00Z",
    printed.length, printed.length]);
  const runId = store.raw().exec("SELECT last_insert_rowid() AS id")[0].values[0][0];
  printed.forEach((r, i) => {
    store.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
      + "narration,source_row,chain_seq,txn_key,run_id) VALUES(?,?,?,?,?,?,?,?,?)",
      [account, r.date, r.amount, r.balance, r.description || "X", r.source_row,
       seqs ? seqs[i] : r.source_row, `${account}-${i}`, runId]);
  });
  return runId;
}

test("a newest-first file stores its chain oldest-first", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("scb", descChrono);
  assert.equal(res.inserted, 4);
  assert.equal(res.breaks, 0);
  assert.equal(store.balanceBreaks("scb").length, 0);
  assert.deepEqual(store.listIssues(), []);
  const kept = store.query("SELECT source_row, chain_seq, txn_date FROM fact"
    + " ORDER BY chain_seq");
  assert.deepEqual(kept.map((r) => r.chain_seq), [1, 2, 3, 4]);
  assert.deepEqual(kept.map((r) => r.source_row), [5, 4, 3, 2],
    "source_row still points at the physical line");
  assert.deepEqual(kept.map((r) => r.txn_date),
    ["2024-04-02", "2024-04-03", "2024-04-04", "2024-04-05"]);
});

test("re-importing a newest-first file inserts nothing and reports every row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("scb", descChrono);
  const again = store.importRows("scb", descChrono);
  assert.equal(again.inserted, 0);
  assert.equal(again.duplicates, 4);
  assert.equal(store.summary().facts, 4);
  assert.equal(store.balanceBreaks("scb").length, 0);
  assert.deepEqual(store.listIssues(), []);
});

test("an oldest-first file reconciles with chain_seq following source_row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("icici", ascChrono);
  assert.equal(res.inserted, 4);
  assert.equal(res.breaks, 0);
  assert.equal(store.balanceBreaks("icici").length, 0);
  const kept = store.query("SELECT source_row, chain_seq FROM fact ORDER BY chain_seq");
  assert.deepEqual(kept.map((r) => r.chain_seq), [1, 2, 3, 4]);
  assert.deepEqual(kept.map((r) => r.source_row), [2, 3, 4, 5]);
});

test("a back-dated newest-first import joins without a break", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const march = [
    { date: "2024-03-01", amount: 400000, balance: 400000, description: "C", source_row: 3 },
    { date: "2024-03-02", amount: 600000, balance: 1000000, description: "D", source_row: 2 },
  ];
  const first = store.importRows("pnb", descChrono);
  assert.equal(first.breaks, 0);
  const second = store.importRows("pnb", march);
  assert.equal(second.inserted, 2);
  assert.equal(second.breaks, 0);
  assert.equal(store.balanceBreaks("pnb").length, 0);
  assert.deepEqual(store.listIssues(), []);
});

test("an older database gains chain_seq seeded from source_row", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE fact(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,"
    + " txn_date TEXT, amount_paise INTEGER, balance_paise INTEGER, narration TEXT, ref TEXT,"
    + " source_row INTEGER, txn_key TEXT UNIQUE, run_id INTEGER)");
  old.run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,narration,"
    + "source_row,txn_key,run_id) VALUES('legacy','2024-04-02',100000,1100000,'A',7,'k1',1)");
  old.run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,narration,"
    + "source_row,txn_key,run_id) VALUES('legacy','2024-04-03',-20000,1080000,'B',0,'k2',1)");
  const store = makeStore(SQL, null);
  await store.open(old.export());
  const kept = store.query("SELECT id, source_row, chain_seq FROM fact ORDER BY id");
  assert.equal(kept[0].chain_seq, 7, "a printed line keeps its current order");
  assert.equal(kept[1].chain_seq, kept[1].id, "a row with no line falls back to its id");
});

test("re-check reverses a run stored newest-first, once", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const printed = descChrono.slice().reverse();
  seedRun(store, "legacy", printed);
  assert.ok(store.balanceBreaks("legacy").length > 0, "the stored order breaks");

  const res = store.recheckAccount("legacy");
  assert.deepEqual(res, { cleared: 0, added: 0 });
  assert.equal(store.balanceBreaks("legacy").length, 0);
  const kept = store.query("SELECT chain_seq, txn_date FROM fact WHERE account_id='legacy'"
    + " ORDER BY chain_seq");
  assert.deepEqual(kept.map((r) => r.txn_date),
    ["2024-04-02", "2024-04-03", "2024-04-04", "2024-04-05"]);

  const before = store.query("SELECT id, chain_seq FROM fact ORDER BY id");
  assert.deepEqual(store.recheckAccount("legacy"), { cleared: 0, added: 0 });
  assert.deepEqual(store.query("SELECT id, chain_seq FROM fact ORDER BY id"), before,
    "a second re-check is a no-op");
});

test("re-check leaves a run that already reconciles alone", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const printed = descChrono.slice().reverse();
  seedRun(store, "good", printed, [4, 3, 2, 1]);
  const before = store.query("SELECT id, chain_seq FROM fact ORDER BY id");
  assert.equal(store.balanceBreaks("good").length, 0);

  assert.deepEqual(store.recheckAccount("good"), { cleared: 0, added: 0 });
  assert.deepEqual(store.query("SELECT id, chain_seq FROM fact ORDER BY id"), before,
    "a reconciling run keeps its chain");
});

test("reordering a day flips the chain slots it occupies", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("pnb", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
    { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
    { date: "2024-04-04", amount: -2000, balance: 1077000, description: "D", source_row: 4 },
    { date: "2024-04-04", amount: -1000, balance: 1079000, description: "C", source_row: 5 },
    { date: "2024-04-05", amount: 5000, balance: 1082000, description: "E", source_row: 6 },
  ]);
  assert.equal(store.reorderDay("pnb", "2024-04-04").fixed, true);
  const day = store.query("SELECT narration FROM fact WHERE txn_date='2024-04-04'"
    + " ORDER BY chain_seq");
  assert.deepEqual(day.map((r) => r.narration), ["C", "D"]);
  assert.equal(store.balanceBreaks("pnb").length, 0);
});

// ---------------------------------------------------------------------------
// The preview runs the same merged check the import runs. Each test compares
// the two in one store: preview first, then the write.
// ---------------------------------------------------------------------------

const agreed = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
  { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B", source_row: 3 },
  { date: "2024-04-04", amount: 5000, balance: 1085000, description: "C", source_row: 4 },
];

function checkAgreement(store, account, incoming, opts = {}) {
  const before = store.summary();
  const preview = store.previewImport(account, incoming, opts);
  assert.deepEqual(store.summary(), before, "the preview writes nothing");
  const result = store.importRows(account, incoming, opts);
  assert.equal(preview.inserted, result.inserted, "the preview's inserts match");
  assert.equal(preview.duplicates, result.duplicates, "the preview's duplicates match");
  assert.equal(preview.corrected, result.corrected, "the preview's corrections match");
  assert.equal(preview.breaks, result.breaks, "the preview's breaks match");
  return { preview, result };
}

test("a clean file previews and imports the same counts", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-clean", label: "Clean", category: "bank" });
  const { preview } = checkAgreement(store, "agree-clean", agreed);
  assert.deepEqual({ inserted: preview.inserted, duplicates: preview.duplicates,
    corrected: preview.corrected, breaks: preview.breaks },
  { inserted: 3, duplicates: 0, corrected: 0, breaks: 0 });
  assert.equal(store.summary().facts, 3);
});

test("an overlapping re-import previews the rows it will skip", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-overlap", label: "Overlap", category: "bank" });
  store.importRows("agree-overlap", agreed);
  const second = [
    agreed[1],
    agreed[2],
    { date: "2024-04-05", amount: -25000, balance: 1060000, description: "D", source_row: 2 },
  ];
  const { preview } = checkAgreement(store, "agree-overlap", second);
  assert.deepEqual({ inserted: preview.inserted, duplicates: preview.duplicates,
    corrected: preview.corrected, breaks: preview.breaks },
  { inserted: 1, duplicates: 2, corrected: 0, breaks: 0 });
  assert.equal(store.summary().facts, 4);
});

test("a newest-first file previews and imports the same chain", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-desc", label: "Newest first", category: "bank" });
  const { preview, result } = checkAgreement(store, "agree-desc", descChrono);
  assert.equal(preview.inserted, 4);
  assert.equal(preview.breaks, 0);
  assert.equal(result.breaks, 0);
  assert.equal(store.balanceBreaks("agree-desc").length, 0);
});

test("one genuine break previews as one and imports as one", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-break", label: "Broken", category: "bank" });
  const broken = [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1079000, description: "B" },
    { date: "2024-04-04", amount: -10000, balance: 1069000, description: "C" },
  ];
  const { preview } = checkAgreement(store, "agree-break", broken);
  assert.equal(preview.breaks, 1);
  assert.equal(store.balanceBreaks("agree-break").length, 1);
  assert.equal(store.listIssues().filter((i) => i.kind === "balance_break").length, 1);
});

test("the preview finds a break that only appears after the merge", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-merge", label: "Merged", category: "bank" });
  store.importRows("agree-merge", [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A" },
    { date: "2024-04-03", amount: -20000, balance: 1080000, description: "B" },
  ]);
  // On its own the file chains from its first row. Placed after the held
  // ledger, its first balance is 10,000 short, so the merged day breaks.
  const incoming = [
    { date: "2024-04-04", amount: -10000, balance: 1060000, description: "C" },
    { date: "2024-04-05", amount: 5000, balance: 1065000, description: "D" },
  ];
  const { preview } = checkAgreement(store, "agree-merge", incoming);
  assert.equal(preview.breaks, 1);
  assert.equal(store.balanceBreaks("agree-merge").length, 1);
});

test("a duplicate and a correction are both reported and both applied", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-correct", label: "Correct", category: "bank" });
  const held = { date: "2026-08-14", amount: -283384, balance: 8296611,
    description: "IN3OT NOSTRO" };
  store.importRows("agree-correct", [held]);
  const incoming = [{ ...held }, { ...held, balance: 31000018 }];
  const { preview } = checkAgreement(store, "agree-correct", incoming);
  assert.deepEqual({ inserted: preview.inserted, duplicates: preview.duplicates,
    corrected: preview.corrected, breaks: preview.breaks },
  { inserted: 0, duplicates: 1, corrected: 1, breaks: 0 });
  const kept = store.heldRows("agree-correct");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].balance, 31000018);
});

test("an undated row previews noDate and imports one no_date issue", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-nodate", label: "No date", category: "bank" });
  const incoming = [
    { date: "2024-04-02", amount: 100000, balance: 1100000, description: "A", source_row: 2 },
    { date: "", amount: -20000, balance: 1080000, description: "NO DATE", source_row: 3 },
    { date: "2024-04-03", amount: -1000, balance: 1079000, description: "B", source_row: 4 },
  ];
  const { preview } = checkAgreement(store, "agree-nodate", incoming);
  assert.equal(preview.noDate, 1);
  assert.equal(preview.outOfOrder, 0);
  assert.equal(preview.inserted, 3);
  const open = store.listIssues().filter((i) => i.kind === "no_date");
  assert.equal(open.length, 1);
  assert.equal(open[0].detail, "row 3 has no date; amount and balance imported as printed");
});

test("the preview returns the file's closing balance match without writing", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "agree-closing", label: "Closing", category: "bank" });
  const before = store.summary();
  const preview = store.previewImport("agree-closing", agreed,
    { closing: agreed[agreed.length - 1].balance });
  assert.deepEqual(store.summary(), before);
  assert.deepEqual(preview.closing, { printed: 1085000, actual: 1085000, matches: true });
});

test("a PDF-derived row set previews and imports with the same count", async () => {
  const { pdfToStatement } = await import("./pdf-statement.js");
  const item = (str, x, y, width = str.length * 5) => ({ str, x, y, width });
  const right = (str, edge, y) => item(str, edge - str.length * 5, y, str.length * 5);
  const items = [
    item("Branch Details", 40, 430, 70),
    item("Customer Name: ALICE", 40, 415, 120),
    item("Statement of Account:1234567890 For Period: 01-04-2024 to 30-04-2024", 40, 400, 400),
    item("Date", 40, 370, 20),
    item("Instrument ID", 110, 370, 65),
    item("Amount(INR)", 180, 370, 55),
    item("Type", 240, 370, 20),
    item("Balance", 280, 370, 35),
    item("Remarks", 370, 370, 35),
  ];
  const rows = [
    { date: "04/04/2024", amount: "50.00", type: "DR", balance: "3,700.00", remark: "ATM" },
    { date: "03/04/2024", amount: "250.00", type: "DR", balance: "3,750.00", remark: "UPI" },
    { date: "02/04/2024", amount: "1,000.00", type: "CR", balance: "4,000.00", remark: "SALARY" },
  ];
  rows.forEach((row, i) => {
    const y = 340 - i * 20;
    items.push(item(row.date, 40, y, 45));
    items.push(right(row.amount, 235, y));
    items.push(item(row.type, 240, y, 14));
    items.push(right(row.balance, 315, y));
    items.push(item(row.remark, 370, y, row.remark.length * 5));
  });

  const statement = pdfToStatement([{ items }]);
  const pdfRows = statement.accounts[0].rows;
  assert.equal(pdfRows.length, 3);

  const store = makeStore(SQL, null);
  await store.open();
  const preview = store.previewImport("pnb-pdf", pdfRows);
  const imported = store.importRows("pnb-pdf", pdfRows);
  assert.equal(preview.inserted, imported.inserted);
  assert.equal(imported.inserted, pdfRows.length);
  assert.equal(imported.duplicates, 0);
  assert.equal(store.summary().facts, pdfRows.length);
});

test("an import receipt is stored with its batch", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const receipt = { sheet: 4, read: 4, parsed: 3, rejected: 1, noDate: 0,
    debit: 120000, credit: 149525, first: "2024-04-02", last: "2024-04-04" };
  const res = store.importRows("hdfc-dad", rows,
    { batch: "2026-11-01T06:46:00.000Z", receipt });
  const run = store.query("SELECT batch, receipt FROM import_run WHERE id=?", [res.runId])[0];
  assert.equal(run.batch, "2026-11-01T06:46:00.000Z");
  assert.deepEqual(JSON.parse(run.receipt), receipt);
});

test("an import without a receipt leaves batch and receipt null", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const res = store.importRows("hdfc-dad", rows);
  const run = store.query("SELECT batch, receipt FROM import_run WHERE id=?", [res.runId])[0];
  assert.equal(run.batch, null);
  assert.equal(run.receipt, null);
});

test("latestReceipt returns only the newest batch, parsed and in sheet order", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const older = "2026-11-01T06:46:00.000Z";
  const newer = "2026-11-02T07:15:00.000Z";
  store.importRows("hdfc-dad", rows, { batch: older,
    receipt: { sheet: 5, read: 10, parsed: 9, rejected: 1, noDate: 2,
      debit: 1, credit: 2, first: "2024-04-01", last: "2024-04-30" } });
  // Sheet 5 lands before sheet 3 in the same action on purpose.
  store.importRows("hdfc-dad", rows, { batch: newer,
    receipt: { sheet: 5, read: 8, parsed: 7, rejected: 1, noDate: 0,
      debit: 3, credit: 4, first: "2024-06-01", last: "2024-06-30" } });
  store.importRows("hdfc-dad", rows, { batch: newer,
    receipt: { sheet: 3, read: 4, parsed: 4, rejected: 0, noDate: 1,
      debit: 5, credit: 6, first: "2024-06-02", last: "2024-07-01" } });
  store.raw().run("UPDATE import_run SET started_at=? WHERE batch=?",
    ["2026-11-01T06:46:01.000Z", older]);
  store.raw().run("UPDATE import_run SET started_at=? WHERE batch=?",
    ["2026-11-02T07:15:01.000Z", newer]);

  const latest = store.latestReceipt();
  assert.equal(latest.batch, newer);
  assert.deepEqual(latest.rows.map((r) => r.sheet), [3, 5]);
  assert.deepEqual(latest.totals, {
    read: 12, parsed: 11, rejected: 1, noDate: 1,
    reasons: { total: 0, blank: 0, stray: 0, orphan: 0 },
    head: { match: 0, mismatch: 0, unknown: 2 },
  });
});

test("latestReceipt fills an older receipt with its account identity", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "icici-demat", label: "ICICI demat account",
    category: "bank", type: "savings", number: "1200000012345678" });
  const batch = "2026-11-02T09:00:00.000Z";
  store.importRows("icici-demat", rows, { batch,
    receipt: { sheet: 5, read: 3, parsed: 3, rejected: 0, noDate: 0 } });
  const latest = store.latestReceipt();
  assert.deepEqual(latest.rows[0].accounts, ["ICICI demat account …5678"]);
});

test("latestReceipt marks a receipt with no account row", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  const batch = "2026-11-02T09:05:00.000Z";
  store.importRows("gone-account", rows, { batch,
    receipt: { sheet: 6, read: 3167, parsed: 3167, rejected: 0, noDate: 0 } });
  store.raw().run("DELETE FROM account WHERE id=?", ["gone-account"]);
  const latest = store.latestReceipt();
  assert.deepEqual(latest.rows[0].accounts, []);
});

test("a re-import with no new rows still stores its source receipt", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("hdfc-dad", rows);
  const again = store.importRows("hdfc-dad", rows,
    { batch: "2026-11-01T06:46:00.000Z",
      receipt: { sheet: 4, read: 3, parsed: 3, rejected: 0, noDate: 0,
        debit: 170000, credit: 149525, first: "2024-04-02", last: "2024-04-04" } });
  assert.equal(again.inserted, 0);
  const run = store.query("SELECT receipt FROM import_run WHERE id=?", [again.runId])[0];
  assert.equal(JSON.parse(run.receipt).read, 3);
  assert.equal(store.latestReceipt().batch, "2026-11-01T06:46:00.000Z");
});

test("erasing the browser deletes the database file, not only its rows", () => {
  const source = readFileSync(new URL("./db.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export async function eraseDb"),
    source.indexOf("export async function clearAll"));
  assert.match(body, /idbDelete\(DB_KEY\)/, "the blob is deleted");
  assert.match(body, /lockDb\(\)/, "the in-memory connection is dropped");
  assert.match(body, /noteData\(false\)/, "the has-data flag is cleared");
});

test("the old bank planner and the test-only trade planner are gone", async () => {
  assert.equal("planImport" in dbModule, false,
    "db.js no longer exports a second bank planner");
  assert.equal("applyBrokerStatement" in importFlowModule, false,
    "import-flow.js no longer exports the trade planner only tests called");
  const store = makeStore(SQL, null);
  await store.open();
  assert.equal("planImport" in store, false,
    "the store plans an import through previewImport and importRows only");
});

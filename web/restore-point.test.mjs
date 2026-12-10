import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { makeStore } from "./db.js";
import { RestorePointError, isRestorePointError, restorePointMessage,
  deleteAccountSafely, deleteHoldingSafely, deleteTransactionSafely,
  deleteTransactionsSafely, deleteAccountTransactionsSafely, deleteLockerSafely,
  clearDatabaseSafely, replaceHoldingsSafely, mergeDuplicateFactsSafely,
  sealedImportNotice, importSavedMessage } from "./restore-point.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

async function seeded() {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "demat-1", label: "Demat", category: "demat",
    subtype: "equity", number: "IN99990001344321" });
  for (const [label, cost] of [["A", 1000], ["B", 2000], ["C", 3000]]) {
    store.upsertHolding("demat-1", { label, category: "bond", quantity: 1,
      cost_paise: cost, purchase_date: "2024-01-01" });
  }
  store.createAccount({ id: "bank-1", label: "Bank", category: "bank",
    subtype: "savings", number: "999900000001" });
  for (const [date, amount, balance, narration] of [
    ["2024-04-02", 100000, 1100000, "SALARY CR"],
    ["2024-04-03", -20000, 1080000, "UPI MERCHANT"],
  ]) {
    store.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
      + " narration) VALUES(?,?,?,?,?)", ["bank-1", date, amount, balance, narration]);
  }
  return store;
}

function failSnapshot(store, reason = "QuotaExceededError") {
  store.snapshotDb = async () => { throw new Error(reason); };
  return store;
}

function recordSnapshot(store) {
  const calls = [];
  store.snapshotDb = async (label) => {
    calls.push(`snapshot ${label}`);
    return { key: "snap-1", label };
  };
  return calls;
}

function recordMethod(store, method, calls) {
  const real = store[method].bind(store);
  store[method] = (...args) => {
    calls.push(args.length ? `${method} ${args[0]}` : method);
    return real(...args);
  };
}

function accountIds(store) {
  const result = store.raw().exec("SELECT id FROM account ORDER BY id");
  return (result[0]?.values || []).map((row) => row[0]);
}

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

test("an asset delete is refused without a restore point and saves one before the row", async () => {
  const blocked = failSnapshot(await seeded());
  const error = await refusal(
    deleteAccountSafely(blocked, "demat-1", "Before deleting the demat"));
  assert.ok(error instanceof RestorePointError, "the delete throws a restore-point error");
  assert.ok(isRestorePointError(error));
  assert.equal(error.reason, "QuotaExceededError");
  assert.equal(restorePointMessage(error, "deleted"),
    "Nothing was deleted. The restore point could not be saved: QuotaExceededError. "
    + "The data on this device is unchanged. Free up space in this browser or allow "
    + "storage for this site, then try again.");
  assert.ok(accountIds(blocked).includes("demat-1"),
    "the account is still here");
  assert.equal(blocked.listHoldings("demat-1").length, 3, "its holdings are still here");

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteAccount", calls);
  await deleteAccountSafely(store, "demat-1", "Before deleting the demat");
  assert.deepEqual(calls, ["snapshot Before deleting the demat", "deleteAccount demat-1"],
    "the snapshot is written before the account goes");
  assert.equal(accountIds(store).includes("demat-1"), false);
  assert.equal(store.listHoldings("demat-1").length, 0);
});

test("a holding delete is refused without a restore point and saves one before the row", async () => {
  const blocked = failSnapshot(await seeded());
  const holdingId = blocked.listHoldings("demat-1")[0].id;
  const error = await refusal(
    deleteHoldingSafely(blocked, holdingId, "Before deleting a holding"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.listHoldings("demat-1").length, 3, "no row was removed");

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteHolding", calls);
  const id = store.listHoldings("demat-1")[0].id;
  await deleteHoldingSafely(store, id, "Before deleting a holding");
  assert.deepEqual(calls, [`snapshot Before deleting a holding`, `deleteHolding ${id}`],
    "the snapshot is written before the row goes");
  assert.equal(store.listHoldings("demat-1").length, 2);
});

test("a transaction delete is refused without a restore point and saves one before the row", async () => {
  const blocked = failSnapshot(await seeded());
  const factId = blocked.raw().exec("SELECT id FROM fact ORDER BY id")[0].values[0][0];
  const error = await refusal(
    deleteTransactionSafely(blocked, factId, "Before deleting a transaction"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.raw().exec("SELECT COUNT(*) FROM fact")[0].values[0][0], 2,
    "no transaction was removed");

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteFact", calls);
  const id = store.raw().exec("SELECT id FROM fact ORDER BY id")[0].values[0][0];
  await deleteTransactionSafely(store, id, "Before deleting a transaction");
  assert.deepEqual(calls, [`snapshot Before deleting a transaction`, `deleteFact ${id}`],
    "the snapshot is written before the row goes");
  assert.equal(store.raw().exec("SELECT COUNT(*) FROM fact")[0].values[0][0], 1);
});

test("a selected-transactions delete is refused without a restore point", async () => {
  const blocked = failSnapshot(await seeded());
  const ids = blocked.raw().exec("SELECT id FROM fact ORDER BY id")[0].values.map((r) => r[0]);
  const error = await refusal(
    deleteTransactionsSafely(blocked, ids, "Before deleting transactions"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.raw().exec("SELECT COUNT(*) FROM fact")[0].values[0][0], 2);

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteFacts", calls);
  const picked = store.raw().exec("SELECT id FROM fact ORDER BY id")[0].values.map((r) => r[0]);
  await deleteTransactionsSafely(store, picked, "Before deleting transactions");
  assert.deepEqual(calls, ["snapshot Before deleting transactions",
    `deleteFacts ${picked.join(",")}`]);
  assert.equal(store.raw().exec("SELECT COUNT(*) FROM fact")[0].values[0][0], 0);
});

test("an account's transactions are kept when the restore point fails", async () => {
  const blocked = failSnapshot(await seeded());
  const error = await refusal(deleteAccountTransactionsSafely(blocked, "bank-1",
    "Before deleting all transactions"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.raw().exec(
    "SELECT COUNT(*) FROM fact WHERE account_id='bank-1'")[0].values[0][0], 2);
  assert.ok(accountIds(blocked).includes("bank-1"), "the account stays");

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteAllFacts", calls);
  await deleteAccountTransactionsSafely(store, "bank-1", "Before deleting all transactions");
  assert.deepEqual(calls, ["snapshot Before deleting all transactions", "deleteAllFacts bank-1"]);
  assert.equal(store.raw().exec(
    "SELECT COUNT(*) FROM fact WHERE account_id='bank-1'")[0].values[0][0], 0);
  assert.ok(accountIds(store).includes("bank-1"), "the account stays");
});

test("a locker delete is refused without a restore point", async () => {
  const blocked = failSnapshot(await seeded());
  const lockerId = blocked.saveLocker({ account_id: "bank-1", number: "L-1" });
  const error = await refusal(
    deleteLockerSafely(blocked, lockerId, "Before deleting a locker record"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.listLockers("bank-1").length, 1, "the record is still here");

  const store = await seeded();
  const id = store.saveLocker({ account_id: "bank-1", number: "L-1" });
  const calls = recordSnapshot(store);
  recordMethod(store, "deleteLocker", calls);
  await deleteLockerSafely(store, id, "Before deleting a locker record");
  assert.deepEqual(calls, [`snapshot Before deleting a locker record`, `deleteLocker ${id}`]);
  assert.equal(store.listLockers("bank-1").length, 0);
});

// The clear writer calls the same statement db.js clearAll runs. That export
// reads the browser store, so the test supplies the statement.
function withClear(store) {
  store.clearAll = async () => {
    store.raw().run("DELETE FROM fact; DELETE FROM import_run; DELETE FROM issue;"
      + " DELETE FROM holding; DELETE FROM account;");
  };
  return store;
}

test("clearing the database is refused without a restore point", async () => {
  const blocked = failSnapshot(withClear(await seeded()));
  const error = await refusal(
    clearDatabaseSafely(blocked, "Before clearing the database"));
  assert.ok(isRestorePointError(error));
  assert.equal(blocked.listHoldings("demat-1").length, 3);

  const store = withClear(await seeded());
  const calls = recordSnapshot(store);
  recordMethod(store, "clearAll", calls);
  await clearDatabaseSafely(store, "Before clearing the database");
  assert.deepEqual(calls, ["snapshot Before clearing the database", "clearAll"]);
  assert.equal(accountIds(store).length, 0);
  assert.equal(store.listHoldings("demat-1").length, 0);
});

test("the duplicates merge is refused without a restore point and saves one before the rows", async () => {
  async function withDuplicate() {
    const store = await seeded();
    store.raw().run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
      + " narration) VALUES(?,?,?,?,?)", ["bank-1", "2024-04-02", 100000, 1100000,
      "SALARY CR"]);
    return store;
  }
  const count = (store) => store.raw().exec(
    "SELECT COUNT(*) FROM fact WHERE account_id='bank-1'")[0].values[0][0];

  const blocked = failSnapshot(await withDuplicate());
  const error = await refusal(
    mergeDuplicateFactsSafely(blocked, "bank-1", "Before removing duplicates"));
  assert.ok(isRestorePointError(error));
  assert.equal(count(blocked), 3, "no duplicate row was removed");

  const store = await withDuplicate();
  const calls = recordSnapshot(store);
  recordMethod(store, "mergeDuplicateFacts", calls);
  await mergeDuplicateFactsSafely(store, "bank-1", "Before removing duplicates");
  assert.deepEqual(calls, ["snapshot Before removing duplicates",
    "mergeDuplicateFacts bank-1"]);
  assert.equal(count(store), 2, "the extra copy was removed");
});

test("a holdings replace is refused without a restore point", async () => {
  const blocked = failSnapshot(await seeded());
  const error = await refusal(replaceHoldingsSafely(blocked, { assetId: "demat-1",
    rows: [{ label: "Z", category: "bond", quantity: 2, cost_paise: 500 }],
    label: "Before a holdings report" }));
  assert.ok(isRestorePointError(error));
  assert.deepEqual(blocked.listHoldings("demat-1").map((r) => r.label), ["A", "B", "C"],
    "the old rows are untouched");

  const store = await seeded();
  const calls = recordSnapshot(store);
  recordMethod(store, "replaceHoldings", calls);
  await replaceHoldingsSafely(store, { assetId: "demat-1",
    rows: [{ label: "Z", category: "bond", quantity: 2, cost_paise: 500 }],
    label: "Before a holdings report" });
  assert.deepEqual(calls, ["snapshot Before a holdings report", "replaceHoldings demat-1"]);
  assert.ok(store.listHoldings("demat-1").some((r) => r.label === "Z"),
    "the report row landed");
});

// The page's handlers are not importable on their own, so these checks read the
// wiring: a handler that drops the guard fails here even though its module
// writer still passes.
const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");

function handler(name) {
  const start = html.indexOf(`window.${name} =`);
  assert.ok(start >= 0, `${name} is in index.html`);
  const end = html.indexOf("\n};", start);
  assert.ok(end > start, `${name} has an end`);
  return html.slice(start, end);
}

function fn(startMarker) {
  const start = html.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} is in index.html`);
  const ends = [html.indexOf("\nasync function ", start + startMarker.length),
    html.indexOf("\nwindow.", start + startMarker.length)].filter((at) => at > start);
  return html.slice(start, Math.min(...ends));
}

test("no page handler hides a snapshot failure and writes anyway", () => {
  assert.doesNotMatch(html,
    /store\.snapshotDb\([^)]*\)\s*;\s*\}\s*catch\s*\([^)]*\)\s*\{\s*\}/,
    "a failed snapshot must not be swallowed");
});

test("every page delete goes through a guarded writer and says why it stopped", () => {
  const pairs = [
    ["bpAssetDelete", "deleteAccountSafely"],
    ["bpBondHoldingDelete", "deleteHoldingSafely"],
    ["bpManualHoldingDelete", "deleteHoldingSafely"],
    ["bpFactDelete", "deleteTransactionSafely"],
    ["bpFactDeleteSelected", "deleteTransactionsSafely"],
    ["bpFactDeleteAll", "deleteAccountTransactionsSafely"],
    ["bpLockerDelete", "deleteLockerSafely"],
    ["bpClear", "clearDatabaseSafely"],
    ["bpDuplicatesRemove", "mergeDuplicateFactsSafely"],
  ];
  for (const [name, writer] of pairs) {
    const body = handler(name);
    assert.match(body, new RegExp(`${writer}\\(`), `${name} uses ${writer}`);
    assert.match(body, /restorePointMessage\(e, "/,
      `${name} tells the owner why nothing changed`);
  }
});

test("the import replace paths take the restore point before the first write", () => {
  const broker = fn("async function bpImportApplyBroker(");
  const brokerGuard = broker.indexOf('requireSnapshot(store, "Before broker import"');
  assert.ok(brokerGuard >= 0, "the broker import takes a restore point");
  assert.ok(brokerGuard < broker.indexOf("store.replaceHoldings("),
    "the broker restore point comes before the replace");
  assert.ok(brokerGuard < broker.indexOf("bpImportCreateBrokerAccount("),
    "the broker restore point comes before the account it creates");

  const identity = fn("async function bpImportApplyCas(");
  const identityGuard = identity.indexOf('requireSnapshot(store, "Before CAS import"');
  const identityWrite = identity.indexOf("store.updateAccount(");
  assert.ok(identityGuard >= 0, "the inbox CAS import takes a restore point");
  assert.ok(identityGuard < identityWrite,
    "the inbox restore point comes before its first account patch");

  const cas = fn("window.bpCasImport = async");
  const casGuard = cas.indexOf('requireSnapshot(store, "Before CAS import"');
  assert.ok(casGuard >= 0, "the CAS replace takes a restore point");
  assert.ok(casGuard < cas.indexOf("store.replaceHoldings("),
    "the CAS restore point comes before the replace");

  const holdings = fn("window.bpHoldingsApply = async");
  assert.equal((holdings.match(/requireSnapshot\(/g) || []).length, 2,
    "both holdings-file paths take a restore point");
  const bondCsv = fn("window.bpBondCsvApply = async");
  assert.match(bondCsv, /requireSnapshot\(store, "Before bond CSV import"/);
});

test("the dead duplicate handler is gone and the live one is guarded", () => {
  assert.equal(html.includes("bpAccountDedupe"), false,
    "the unreferenced handler is deleted");
  assert.doesNotMatch(html, /store\.mergeDuplicateFacts\(/,
    "the merge is only reachable through the guarded writer");
  const dup = handler("bpDuplicatesRemove");
  assert.match(dup, /bpGuardSample\("Removing duplicates"\)/);
  assert.match(dup, /mergeDuplicateFactsSafely\(/);
});

test("the encrypted import snapshots the database it replaces before the overwrite", () => {
  const db = readFileSync(new URL("./db.js", import.meta.url), "utf8");
  const fnStart = db.indexOf("export async function importSealedDb");
  const replace = db.indexOf("await idbPut(DB_KEY, b.buffer)", fnStart);
  const snapshot = db.indexOf('snapshotStoredDb("Before importing an encrypted database")',
    fnStart);
  assert.ok(snapshot >= 0, "the import takes a snapshot of the replaced database");
  assert.ok(snapshot < replace, "the snapshot comes before the blob is overwritten");

  const confirm = handler("bpConfirmImportDb");
  assert.match(confirm, /isRestorePointError\(e\)/);
  assert.match(confirm, /restorePointMessage\(e, "replaced"\)/);
  const file = handler("bpImportSealedDb");
  assert.match(file, /sealedDbInfo\(\)/,
    "the dialog reads which database would be replaced");
});

test("the encrypted import names the real database hidden behind the sample", () => {
  assert.equal(sealedImportNotice({ demo: true, present: true, bytes: 2048 }),
    "The sample portfolio is only a view. This file replaces the real database "
    + "stored in this browser (2 KB). A snapshot of it is saved first, so you can "
    + "restore it from Settings.");
  assert.equal(sealedImportNotice({ demo: true, present: false }),
    "The sample portfolio is only a view. There is no real database on this device "
    + "yet, so this file becomes it.");
  assert.equal(sealedImportNotice({ present: true, bytes: 4096 }),
    "This replaces the database in this browser (4 KB). A snapshot of it is saved "
    + "first, so you can restore it from Settings.");
  assert.equal(sealedImportNotice({ demo: false, present: false }),
    "There is no database on this device yet. This file becomes it.");
});

test("the snapshot promise in Settings is the one the code keeps", () => {
  const from = html.indexOf("A daily snapshot is saved on");
  const settings = html.slice(from, html.indexOf("</p>", from));
  assert.match(settings, /when there is room/);
  assert.match(settings, /that\s+action stops and says so/);
  assert.doesNotMatch(settings, /plus one before imports, restores and deletes/);
});

test("a blocked consolidation after an import says the import is saved", () => {
  const consolidate = fn("window.bpConsolidate = async");
  assert.match(consolidate, /restorePointError: e\.reason/);
  assert.match(consolidate, /if \(ask \|\| sourceId\) alert/,
    "only a person-initiated run claims nothing changed");
  const cas = fn("window.bpCasImport = async");
  assert.match(cas, /auto\?\.restorePointError/);
  assert.match(cas, /importSavedMessage\(auto\.restorePointError\)/);
  assert.match(cas, /auto\?\.attached/);
  assert.equal(importSavedMessage("QuotaExceededError"),
    "The import is saved. The cost records were not consolidated: the restore "
    + "point could not be saved: QuotaExceededError. Free up space in this browser "
    + "or allow storage for this site, then choose Consolidate across demats again.");
});

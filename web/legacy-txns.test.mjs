// The old browser copy is the last survivor of a failed write. It may be
// removed only when a real store holds every row, and a partial copy is offered
// to its owner as a file. These tests drive the page's real post-open check, the
// real post-open gate, and the real clear action. Synthetic rows only.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { makeStore } from "./db.js";
import { LEGACY_KEY, checkLegacy, legacyCsv, recoveryHtml, uniqueLegacyRows }
  from "./legacy-txns.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

const oldRows = [
  { account: "test-bank", date: "2024-04-02", description: "SALARY CR",
    amount: 100000, balance: 1100000, n: 1 },
  { account: "test-bank", date: "2024-04-02", description: "COFFEE",
    amount: -25000, balance: 1075000, n: 1 },
];

function storageWith(rows) {
  const map = new Map();
  if (rows !== undefined) map.set(LEGACY_KEY, JSON.stringify(rows));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    has: (key) => map.has(key),
  };
}

async function storeWith(rows) {
  const store = makeStore(SQL, null);
  await store.open();
  if (rows.length) store.importRows("test-bank", rows);
  return store;
}

// The page's own post-open check. The store is real; only the prompt and the
// dismiss action are captured.
function loadCheck(storage, shown = () => {}, dismissed = () => {}) {
  return new Function("window", "localStorage", "checkLegacy",
    "bpShowLegacyRecovery", "bpDismissLegacyRecovery",
    `${between("async function bpCheckLegacyTransactions",
      "function bpShowLegacyRecovery")}
     return bpCheckLegacyTransactions;`)(
    { bp: { demo: false } }, storage, checkLegacy, shown, dismissed);
}

test("an empty store keeps the old copy and asks its owner", async () => {
  const storage = storageWith(oldRows);
  const shown = [];
  await loadCheck(storage, (plan) => shown.push(plan))(await storeWith([]));

  assert.equal(shown.length, 1, "the owner is asked before anything is removed");
  assert.deepEqual(shown[0],
    { action: "prompt", old: 2, stored: 0, missing: 2 });
  assert.ok(storage.has(LEGACY_KEY), "the only copy is still there");
});

test("a failed open never reaches the copy check", async () => {
  const storage = storageWith(oldRows);
  let checks = 0;
  const open = new Function("bpCheckLegacyTransactions",
    `${between("async function bpOpenRealStore", "async function bpCheckLegacyTransactions")}
     return bpOpenRealStore;`)(() => {
    checks += 1;
    storage.removeItem(LEGACY_KEY);
  });
  const store = {
    openDb: async () => {
      const locked = new Error("database is locked");
      locked.code = "locked";
      throw locked;
    },
  };

  await assert.rejects(() => open(store), /database is locked/);
  assert.equal(checks, 0, "the check runs only after a real open");
  assert.ok(storage.has(LEGACY_KEY), "the failed write keeps its last copy");
});

test("a store holding fewer rows keeps the old copy and asks", async () => {
  const storage = storageWith(oldRows);
  const shown = [];
  await loadCheck(storage, (plan) => shown.push(plan))(
    await storeWith([{ date: "2024-04-02", amount: 100000, balance: 1100000,
      description: "SALARY CR" }]));

  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0],
    { action: "prompt", old: 2, stored: 1, missing: 1 });
  assert.ok(storage.has(LEGACY_KEY), "the missing row keeps the copy");
});

test("a store holding every old row removes the copy", async () => {
  const storage = storageWith(oldRows);
  const shown = [];
  await loadCheck(storage, (plan) => shown.push(plan))(
    await storeWith(oldRows.map((row) => ({ date: row.date, amount: row.amount,
      balance: row.balance, description: row.description }))));

  assert.equal(shown.length, 0, "nothing is shown when the ledger has the rows");
  assert.equal(storage.has(LEGACY_KEY), false, "the redundant copy is gone");
});

test("clear all removes the old copy", async () => {
  const storage = storageWith(oldRows);
  const clear = new Function(
    "window", "bpGuardSample", "confirm", "bpStoreModule", "localStorage", "go",
    "LEGACY_KEY", "bpDismissLegacyRecovery",
    `${between("window.bpClear = async () => {", "window.bpHideBanner")}
     return window.bpClear;`,
  )({}, () => false, () => true,
    async () => ({ snapshotDb: async () => {}, clearAll: async () => {} }),
    storage, () => {}, LEGACY_KEY, () => {});

  await clear();
  assert.equal(storage.has(LEGACY_KEY), false, "clearing data clears its old copy");
});

test("the recovery prompt names the old rows and offers the file", () => {
  const text = recoveryHtml(27, 12, 15).replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ").trim();
  assert.equal(text, "Older transactions found. This browser still holds 27 "
    + "transactions from an older copy. The database holds 12. 15 of the old rows "
    + "are not in the database. Nothing has been imported. Download old "
    + "transactions Dismiss");
  assert.match(recoveryHtml(1, 0, 1), /1 transaction from an older copy/);
  assert.match(recoveryHtml(1, 0, 1), /None of the old rows are in the database/);
});

test("the old copy is deduped and exported with its real fields", () => {
  const rows = uniqueLegacyRows([...oldRows, { ...oldRows[1] }]);
  assert.equal(rows.length, 2, "the repeated fact is counted once");
  const csv = legacyCsv(oldRows);
  assert.match(csv, /^account,date,amount,balance,narration,ref,source_row\n/);
  assert.match(csv, /test-bank,2024-04-02,100000,1100000,SALARY CR,,1/);
  assert.match(csv, /test-bank,2024-04-02,-25000,1075000,COFFEE,,1/);
});

test("the page has no loader-time removal of the old copy", () => {
  assert.doesNotMatch(html,
    /try \{ localStorage\.removeItem\("bankpipe\.txns\.v1"\) \} catch/);
  assert.match(html, /await bpOpenRealStore\(store/);
});

// An account edit must patch the row the form opened, not rebuild it. These
// tests lift the page's own bpAssetSave out of index.html and run it against a
// real store, the same way the app does. Synthetic rows only.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import * as db from "./db.js";
import { makeStore } from "./db.js";
import { seedDemoDb } from "./demo-store.js";
import { parseMoney } from "./parse.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
function between(start, end) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
}

const metaOfSource = between("function metaOf(a) {", "function positionCard(");
const slugSource = between("function slug(s) {",
  "// sheet_to_json starts at the used range");
const autoNameSource = between("function autoAccountName(",
  "// Which identity rows a category actually has");
const saveSource = between("window.bpAssetSave =", "window.bpFdLink =")
  .replace('const store = await import("./db.js");', "const store = bpStoreModule;");
assert.match(saveSource, /const store = bpStoreModule;/,
  "the handler no longer loads db.js by URL, so this harness must be updated");
const inr = new Function(
  `${between("const inr = (p) => {", "const compact =")}; return inr;`)();

// The page's own save handler, with the store injected in place of the dynamic
// import. Every helper comes from index.html, not a copy.
function accountEditor(fields, assets = []) {
  const err = { textContent: "" };
  const document = {
    getElementById: (key) => key === "aerr" ? err
      : { value: fields[key] ?? "", dataset: {} },
  };
  const window = { bpAssetsForFocus: assets, bpState: {} };
  const page = new Function("window", "document", "parseMoney", "go", "bpStoreModule",
    `${metaOfSource}\n${slugSource}\n${autoNameSource}\n${saveSource}\n`
    + "return { save: window.bpAssetSave, err: document.getElementById('aerr') };");
  return page(window, document, parseMoney, () => {}, db);
}

async function routedStore() {
  const store = makeStore(SQL, null);
  await store.open();
  await db.useDemoStore(store);
  return store;
}

// What assetForm() renders for an existing demat, so a save with one changed
// field is a real round trip through the page's inputs.
const dematForm = (account, over = {}) => {
  let meta = {};
  try { meta = JSON.parse(account.meta || "{}"); } catch (e) { meta = {}; }
  return {
    "s-cat": account.category || "demat",
    "s-kind": account.subtype || account.type || "equity",
    "s-name": account.label || "",
    "s-number": account.number || "",
    "s-owner": account.holder || "",
    "s-inst": account.bank || "",
    "s-branch": account.branch || "",
    "s-city": account.city || "",
    "s-state": account.state || "",
    "s-address": account.address || "",
    "s-ifsc": account.ifsc || "",
    "s-notes": account.notes || "",
    "d-invested": meta.buy_value_paise == null ? "" : inr(meta.buy_value_paise),
    "d-current-value": meta.current_value_paise == null ? ""
      : inr(meta.current_value_paise),
    "d-equity-date": meta.as_of || "",
    "s-source": meta.source || "manual",
    ...over,
  };
};

function unchangedExcept(before, after, edited) {
  for (const key of Object.keys(before)) {
    if (edited.includes(key)) continue;
    assert.deepEqual(after[key], before[key], `${key} must survive the edit`);
  }
}

test("a name edit keeps currency, the depository identity and every other column",
  async () => {
    const store = await routedStore();
    store.createAccount({
      id: "demat-test", label: "Old name", bank: "Sample Securities",
      number: "CLIENT500", holder: "TEST HOLDER", city: "Bengaluru",
      type: "equity", category: "demat", subtype: "equity", notes: "keep me",
      meta: JSON.stringify({ source: "import", as_of: "2026-10-31",
        buy_value_paise: 100000, current_value_paise: 120000 }),
    });
    // A demat adapter may write the depository parts from a report even when
    // the typed number is only the broker's client code (docs/PRODUCT.md).
    store.updateAccount("demat-test", { currency: "USD",
      bo_id: "IN30047612345678", dp_id: "IN300476", client_id: "12345678" });
    store.raw().run("ALTER TABLE account ADD COLUMN future_flag TEXT");
    store.raw().run("UPDATE account SET future_flag='keep' WHERE id='demat-test'");
    const before = store.query("SELECT * FROM account WHERE id='demat-test'")[0];

    const { save, err } = accountEditor(
      dematForm(before, { "s-name": "New name" }), await db.listAccounts());
    await save("demat-test");
    assert.equal(err.textContent, "");

    const after = store.query("SELECT * FROM account WHERE id='demat-test'")[0];
    assert.equal(after.label, "New name");
    unchangedExcept(before, after, ["label"]);
  });

test("a demo account edit keeps what the sample row already stored", async () => {
  const data = JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"));
  const transactions = JSON.parse(readFileSync(
    new URL("./demo-transactions.json", import.meta.url), "utf8"));
  const store = makeStore(SQL, null);
  await store.open();
  seedDemoDb(store, data, transactions);
  await db.useDemoStore(store);
  const demo = (await db.listAccounts()).find((a) => a.category === "demat");
  assert.ok(demo, "the sample portfolio has a demat account");
  store.updateAccount(demo.id, { currency: "USD", bo_id: "IN30047612345678",
    dp_id: "IN300476", client_id: "12345678" });
  const before = store.query("SELECT * FROM account WHERE id=?", [demo.id])[0];

  const { save } = accountEditor(
    dematForm(before, { "s-name": "Edited demo" }), await db.listAccounts());
  await save(demo.id);

  const after = store.query("SELECT * FROM account WHERE id=?", [demo.id])[0];
  assert.equal(after.label, "Edited demo");
  assert.equal(after.currency, "USD");
  assert.equal(after.bo_id, "IN30047612345678");
  assert.equal(after.dp_id, "IN300476");
  assert.equal(after.client_id, "12345678");
  assert.equal(after.holder, before.holder);
  assert.equal(after.bank, before.bank);
});

test("a create still writes every column the form gives it", async () => {
  const store = await routedStore();
  const fields = {
    "s-cat": "bank", "s-kind": "savings", "s-name": "HDFC savings",
    "s-inst": "HDFC Bank", "s-number": "99990071842", "s-owner": "TEST HOLDER",
    "s-city": "Pune", "s-state": "Maharashtra", "s-branch": "Pune",
    "s-address": "1 Test Road", "s-ifsc": "hdfc0001234",
    "s-value": "5,000.00", "s-date": "2026-04-01", "s-notes": "opened today",
  };
  const { save, err } = accountEditor(fields);
  await save(undefined);
  assert.equal(err.textContent, "", "the form reports no error");

  const rows = store.query("SELECT * FROM account");
  assert.equal(rows.length, 1, "one account is created");
  const row = rows[0];
  assert.equal(row.id, "hdfc-savings-1842");
  assert.equal(row.label, "HDFC savings");
  assert.equal(row.bank, "HDFC Bank");
  assert.equal(row.number, "99990071842");
  assert.equal(row.holder, "TEST HOLDER");
  assert.equal(row.city, "Pune");
  assert.equal(row.state, "Maharashtra");
  assert.equal(row.branch, "Pune");
  assert.equal(row.address, "1 Test Road");
  assert.equal(row.ifsc, "HDFC0001234");
  assert.equal(row.category, "bank");
  assert.equal(row.type, "savings");
  assert.equal(row.subtype, "savings");
  assert.equal(row.value_paise, 500000);
  assert.equal(row.value_date, "2026-04-01");
  assert.equal(row.notes, "opened today");
  assert.equal(row.currency, "INR");
  assert.equal(row.bo_id, null, "a create with no depository number leaves it unset");
});

test("updateAccount leaves the columns it is not given alone", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "acct-1", label: "Old", bank: "Bank",
    number: "CLIENT500", category: "demat", type: "equity" });
  store.updateAccount("acct-1", { currency: "USD", bo_id: "IN30047612345678",
    dp_id: "IN300476", client_id: "12345678" });
  store.raw().run("ALTER TABLE account ADD COLUMN future_flag TEXT");
  store.raw().run("UPDATE account SET future_flag='keep' WHERE id='acct-1'");
  const before = store.query("SELECT * FROM account WHERE id='acct-1'")[0];

  assert.equal(store.updateAccount("acct-1", { label: "New" }), true);

  const after = store.query("SELECT * FROM account WHERE id='acct-1'")[0];
  assert.equal(after.label, "New");
  unchangedExcept(before, after, ["label"]);
});

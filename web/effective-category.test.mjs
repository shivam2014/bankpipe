// One category rule for stored rows. The app classifies an account through
// categoryOf(), which lowercases, trims and maps legacy types. These tests hold
// the import list, the CAS gate, home matching, the reconcile card and the audit
// to that rule, and prove a padded row keeps its class and total. Synthetic rows
// only.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { categoryOf, isDepositoryAccount, isImportAccount, isFundAccount,
  assetValue, groupAssets, totalAssets, assetSections } from "./assets.js";
import { casMovementAccountBos, casPreviewAccounts } from "./cas-apply.js";
import { casRoute } from "./cas.js";
import { reconEligible } from "./recon-card.js";
import { makeStore, reconFor, useDemoStore } from "./db.js";
import { manualSnapshot, manualFor } from "./ssot.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const BO = "IN30047612345678";
const paddedDemat = (over = {}) => ({
  id: "pad-demat", label: "Padded demat", category: " demat ", type: "equity",
  subtype: "equity", number: BO, ...over,
});

// Rows here are written raw, the way an older build left them. Marking the
// bytes as version 0 runs the ordered migration on the reopen under test.
function legacyBytes(store) {
  store.raw().run("PRAGMA user_version = 0");
  return store.exportBytes();
}

test("a padded FD keeps its class and term value through the normalisation",
  async () => {
    const first = makeStore(SQL, null);
    await first.open();
    // Raw SQL, not createAccount: this is the row an older build left in the
    // database, before write normalisation existed.
    first.raw().run("INSERT INTO account(id,label,category,type,subtype,"
      + "principal_paise,rate_bps,start_date,maturity_date)"
      + " VALUES('pad-fd','Padded FD',' fd ',' fd ','fd',1000000,700,"
      + "'2025-01-01','2028-01-01')");
    const before = first.query("SELECT * FROM account WHERE id='pad-fd'")[0];
    assert.equal(before.category, " fd ", "the store starts padded");
    const beforeSection = assetSections([before]).find((s) => s.id === "fd");
    assert.ok(beforeSection, "a padded FD is already in the FD class");
    const beforeValue = assetValue(before).paise;

    const store = makeStore(SQL, null);
    await store.open(legacyBytes(first));
    const after = store.query("SELECT * FROM account WHERE id='pad-fd'")[0];
    assert.equal(after.category, "fd", "the category is trimmed on open");
    assert.equal(after.type, "fd", "the type is trimmed on open");
    assert.equal(categoryOf(after), "fd");

    const afterSection = assetSections([after]).find((s) => s.id === "fd");
    assert.ok(afterSection, "the normalised FD stays in the FD class");
    assert.equal(afterSection.total, beforeSection.total,
      "the FD class total is unchanged");
    assert.equal(assetValue(after).paise, beforeValue,
      "the term value is unchanged");
  });

test("a padded demat derives its ids on reopen", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.createAccount({ id: "pad-demat-ids", label: "Padded demat",
    category: " Demat ", type: "equity", subtype: "equity", number: BO });
  assert.equal(first.query("SELECT bo_id FROM account WHERE id='pad-demat-ids'")[0]
    .bo_id, null, "the row starts without ids");

  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));
  const row = store.query("SELECT * FROM account WHERE id='pad-demat-ids'")[0];
  assert.equal(row.category, "demat", "the category is trimmed and lowercased");
  assert.equal(row.bo_id, BO, "a padded demat derives its BO ID");
  assert.equal(row.dp_id, "IN300476");
  assert.equal(row.client_id, "12345678");
});

test("a padded demat is offered for import and accepted by the CAS gate", () => {
  const account = paddedDemat();
  assert.equal(isDepositoryAccount(account), true,
    "the import account list offers a padded demat");
  assert.equal(isImportAccount(account), true);

  const bos = casMovementAccountBos({ accounts: [account],
    movements: [{ account: BO }] });
  assert.deepEqual(bos.get("pad-demat"), [BO],
    "the movement gate accepts a padded demat");

  const route = casRoute({ accounts: [{ boId: BO, dpName: "", holdings: [] }] },
    [account]);
  assert.equal(route.accounts[0].assetId, "pad-demat",
    "CAS home matching finds a padded demat");

  const preview = casPreviewAccounts({ accounts: [account],
    movements: [{ account: BO }] });
  assert.ok(preview.some((item) => item.assetId === "pad-demat"),
    "the CAS preview includes a demat named only by a movement");
});

test("a padded row's Assets total matches its class total", () => {
  const row = { id: "pad-total", label: "Padded FD", category: " fd ",
    type: " fd ", subtype: "fd", principal_paise: 1000000, rate_bps: 700,
    start_date: "2025-01-01", maturity_date: "2028-01-01" };
  const groups = groupAssets([row]);
  const fd = groups.find((group) => group.id === "fd");
  assert.ok(fd, "the padded row lands in the FD class");
  assert.equal(fd.total, assetValue(row).paise);
  assert.equal(totalAssets([row]), fd.total,
    "the Assets total matches the class total");
  assert.equal(assetSections([row]).find((section) => section.id === "fd").total,
    fd.total);
});

test("the category fill reads type without case", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT,"
    + " number TEXT, holder TEXT, city TEXT, type TEXT)");
  old.run("INSERT INTO account(id,label,type) VALUES('upper-fd','Upper FD','FD')");
  old.run("INSERT INTO account(id,label,type)"
    + " VALUES('mixed-bank','Mixed bank','Savings')");

  const store = makeStore(SQL, null);
  await store.open(old.export());
  const byId = Object.fromEntries(store.query("SELECT id, category FROM account")
    .map((row) => [row.id, row.category]));
  assert.equal(byId["upper-fd"], "fd", "a type of FD is a fixed deposit");
  assert.equal(byId["mixed-bank"], "bank", "a type of Savings is a bank account");
});

test("a written category is normalised in the same session", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "register-fd-upper", label: "Upper FD",
    category: "FD", type: "FD", subtype: "fd", value_paise: 500000 });
  store.createAccount({ id: "typed-fd", label: "Typed FD", type: "FD",
    value_paise: 100000 });

  const row = store.query("SELECT * FROM account WHERE id='register-fd-upper'")[0];
  assert.equal(row.category, "fd", "a category of FD is stored as fd");
  assert.equal(row.type, "fd", "a type of FD is stored as fd");
  assert.equal(categoryOf(row), "fd");

  const typed = store.query("SELECT * FROM account WHERE id='typed-fd'")[0];
  assert.equal(typed.type, "fd", "a written type is lowercased");
  assert.equal(typed.category, "fd",
    "a type of FD fills its category in the same session");

  store.importRows("register-fd-upper",
    [{ date: "2026-01-01", amount: 1000, balance: 1000, description: "X" }]);
  const audit = store.appAudit();
  const group = audit.accounts.find((a) => a.account_id === "register-fd-upper");
  assert.equal(group.category, "fd", "the app audit uses the normalised category");
  const report = store.validation();
  assert.ok(report.register.some((r) => r.category === "fd"),
    "the register report groups by the normalised category");
  assert.equal(report.register_required.no_principal, 1,
    "the register report counts an FD as needing a principal");
});

test("a type-only insurance row lands in insurance", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "typed-insurance", label: "Policy",
    type: "insurance", value_paise: 100000 });
  store.createAccount({ id: "typed-policy", label: "Policy",
    type: "policy", value_paise: 100000 });

  for (const id of ["typed-insurance", "typed-policy"]) {
    const row = store.query("SELECT * FROM account WHERE id=?", [id])[0];
    assert.equal(row.category, "insurance", `${id} lands in insurance`);
    assert.equal(categoryOf(row), "insurance");
  }
});

test("a padded mutual fund subtype is a fund", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "padded-fund", label: "Fund", category: "demat",
    type: "mutual fund", subtype: " Mutual Fund ", number: "123456" });
  const written = store.query("SELECT * FROM account WHERE id='padded-fund'")[0];
  assert.equal(written.subtype, "mutual fund", "the write trims and lowercases");
  assert.equal(isFundAccount(written), true);

  const old = makeStore(SQL, null);
  await old.open();
  old.raw().run("INSERT INTO account(id,label,category,type,subtype,number)"
    + " VALUES('padded-fund-old','Fund','demat','mutual fund',"
    + "' Mutual Fund ','123456')");
  const reopened = makeStore(SQL, null);
  await reopened.open(legacyBytes(old));
  const row = reopened.query("SELECT * FROM account WHERE id='padded-fund-old'")[0];
  assert.equal(row.subtype, "mutual fund", "the open trims and lowercases");
  assert.equal(isFundAccount(row), true);
});

test("a stored category alias is mapped for the raw report SQL", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.raw().run("INSERT INTO account(id,label,category,type,subtype,value_paise)"
    + " VALUES('register-bond-alias','Bond','bond','bond','bond',100000)");
  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));

  const row = store.query("SELECT * FROM account WHERE id='register-bond-alias'")[0];
  assert.equal(row.category, "bonds", "the alias is stored as its class");
  assert.equal(categoryOf(row), "bonds");
  const report = store.validation();
  assert.ok(report.register.some((r) => r.category === "bonds"),
    "the register report groups the alias by its class");
  assert.equal(report.register_required.no_principal, 1,
    "the register required check counts the alias as a bond");
});

test("an insurance row the old fill left in other reopens as insurance",
  async () => {
    const first = makeStore(SQL, null);
    await first.open();
    // The old fill wrote "other" for an insurance type. These rows already ran
    // it, so the category is set and the empty-category fill will not touch it.
    const meta = "{\"premium_paise\":250000,\"sum_assured_paise\":5000000}";
    first.raw().run("INSERT INTO account(id,label,category,type,subtype,"
      + "value_paise,meta) VALUES('old-insurance','Policy','other','insurance',"
      + `'insurance',100000,'${meta}')`);
    first.raw().run("INSERT INTO account(id,label,category,type,subtype)"
      + " VALUES('old-policy','Policy','other','policy','policy')");
    const before = first.query("SELECT * FROM account WHERE id='old-insurance'")[0];
    assert.equal(assetValue(before).paise, 100000, "Other reads the manual value");

    const store = makeStore(SQL, null);
    await store.open(legacyBytes(first));
    for (const id of ["old-insurance", "old-policy"]) {
      const row = store.query("SELECT * FROM account WHERE id=?", [id])[0];
      assert.equal(row.category, "insurance", `${id} reopens as insurance`);
      assert.equal(categoryOf(row), "insurance");
    }
    const row = store.query("SELECT * FROM account WHERE id='old-insurance'")[0];
    const section = assetSections([row]).find((item) => item.id === "insurance");
    assert.ok(section, "the repaired row is in the insurance class");
    assert.equal(assetValue(row).paise, 250000, "insurance reads the premium");
    assert.equal(section.total, 250000, "the insurance class total is the premium");
  });

test("an unknown category folds to its type's class", async () => {
  const types = [["savings", "bank"], ["fd", "fd"], ["demat", "demat"],
    ["gold", "gold"], ["bond", "bonds"], ["insurance", "insurance"],
    ["ppf", "other"]];
  const first = makeStore(SQL, null);
  await first.open();
  for (const [type] of types) {
    first.raw().run("INSERT INTO account(id,label,category,type,subtype)"
      + " VALUES(?,?, 'ppf', ?, ?)", [`unknown-${type}`, type, type, type]);
  }

  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));
  for (const [type, expected] of types) {
    const row = store.query("SELECT * FROM account WHERE id=?", [`unknown-${type}`])[0];
    assert.equal(row.category, expected, `${type} folds to ${expected}`);
    assert.equal(categoryOf(row), expected);
  }
});

test("a folded FD keeps its value", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.raw().run("INSERT INTO account(id,label,category,type,subtype,"
    + "principal_paise,rate_bps,start_date,maturity_date)"
    + " VALUES('unknown-fd-value','FD','ppf','fd','fd',1000000,700,"
    + "'2025-01-01','2028-01-01')");

  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));
  const row = store.query("SELECT * FROM account WHERE id='unknown-fd-value'")[0];
  assert.equal(row.category, "fd");
  const section = assetSections([row]).find((item) => item.id === "fd");
  assert.ok(section, "the folded row is in the FD class");
  assert.ok(section.total > 0, "the FD keeps its term value");
  assert.equal(totalAssets([row]), section.total);
});

test("a folded row's manual snapshot is taken under the new key", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.raw().run("INSERT INTO account(id,label,holder,category,type,subtype,number)"
    + " VALUES('ppf-manual','PPF','OWNER','ppf','fd','fd','99990071842')");

  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));
  const row = store.query("SELECT * FROM account WHERE id='ppf-manual'")[0];
  assert.equal(row.category, "fd");
  const snapshot = manualSnapshot([row]);
  assert.equal(snapshot[0].key, "fd:n:99990071842");
  assert.deepEqual(manualFor(row, snapshot).fields,
    { label: "PPF", holder: "OWNER" },
    "the recomputed snapshot matches the folded row");
});

test("an unknown category becomes other and stays through an edit", async () => {
  const first = makeStore(SQL, null);
  await first.open();
  first.raw().run("INSERT INTO account(id,label,category,type,subtype,value_paise)"
    + " VALUES('ppf-old','PPF','ppf','ppf','ppf',500000)");

  const store = makeStore(SQL, null);
  await store.open(legacyBytes(first));
  const row = store.query("SELECT * FROM account WHERE id='ppf-old'")[0];
  assert.equal(row.category, "other", "the open maps ppf to other");

  store.updateAccount("ppf-old", { label: "PPF renamed" });
  const after = store.query("SELECT * FROM account WHERE id='ppf-old'")[0];
  assert.equal(after.category, "other", "an edit leaves the mapped category");
  assert.equal(after.label, "PPF renamed");

  store.createAccount({ id: "ppf-written", label: "PPF", category: "ppf",
    type: "ppf", value_paise: 500000 });
  const written = store.query("SELECT * FROM account WHERE id='ppf-written'")[0];
  assert.equal(written.category, "other", "the write maps ppf to other");
  assert.equal(categoryOf(written), "other");
});

test("the reconcile card and the audit use the effective category", async () => {
  assert.equal(reconEligible({ category: " bonds " }, []), true,
    "a padded bond portfolio gets a reconcile card");
  assert.equal(reconEligible(paddedDemat(), [{ category: "bond" }]), true,
    "a padded demat with bond rows gets a reconcile card");

  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "pad-bonds", label: "Padded bonds",
    category: " bonds ", type: "bond", subtype: "bond" });
  store.createAccount({ id: "pad-audit-demat", label: "Padded demat",
    category: " Demat ", type: "equity", subtype: "equity", number: BO });
  await useDemoStore(store);

  const bonds = await reconFor("pad-bonds");
  assert.notEqual(bonds.reason, "not-applicable",
    "the audit treats a padded bond portfolio as a bond portfolio");
  const demat = await reconFor("pad-audit-demat");
  assert.notEqual(demat.reason, "not-applicable",
    "the audit treats a padded demat as a demat");
});

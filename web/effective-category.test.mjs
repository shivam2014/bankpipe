// One category rule for stored rows. The app classifies an account through
// categoryOf(), which lowercases, trims and maps legacy types. These tests hold
// the import list, the CAS gate, home matching, the reconcile card and the audit
// to that rule, and prove a padded row keeps its class and total. Synthetic rows
// only.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { categoryOf, isDepositoryAccount, isImportAccount, assetValue,
  groupAssets, totalAssets, assetSections } from "./assets.js";
import { casMovementAccountBos, casPreviewAccounts } from "./cas-apply.js";
import { casRoute } from "./cas.js";
import { reconEligible } from "./recon-card.js";
import { makeStore, reconFor, useDemoStore } from "./db.js";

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

test("a padded FD keeps its class and term value through the normalisation",
  async () => {
    const first = makeStore(SQL, null);
    await first.open();
    first.createAccount({ id: "pad-fd", label: "Padded FD", category: " fd ",
      type: " fd ", subtype: "fd", principal_paise: 1000000, rate_bps: 700,
      start_date: "2025-01-01", maturity_date: "2028-01-01" });
    const before = first.query("SELECT * FROM account WHERE id='pad-fd'")[0];
    assert.equal(before.category, " fd ", "the store starts padded");
    const beforeSection = assetSections([before]).find((s) => s.id === "fd");
    assert.ok(beforeSection, "a padded FD is already in the FD class");
    const beforeValue = assetValue(before).paise;

    const store = makeStore(SQL, null);
    await store.open(first.exportBytes());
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
  await store.open(first.exportBytes());
  const row = store.query("SELECT * FROM account WHERE id='pad-demat-ids'")[0];
  assert.equal(row.category, "Demat", "the category is trimmed but keeps its case");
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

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
import { typesFor } from "./assets.js";
import { boId } from "./bo-id.js";
import { accountMatches } from "./import-flow.js";
import { costIdentity } from "./recon.js";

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
// import. Every helper comes from index.html, not a copy. The optional datasets
// map lets a test mark a select as changed, as an onchange handler would.
function accountEditor(fields, assets = [], datasets = {}) {
  const err = { textContent: "" };
  const document = {
    getElementById: (key) => key === "aerr" ? err
      : { value: fields[key] ?? "", dataset: datasets[key] || {} },
  };
  const window = { bpAssetsForFocus: assets, bpState: {} };
  const page = new Function("window", "document", "parseMoney", "typesFor",
    "INSURANCE_FREQUENCIES", "go", "bpStoreModule",
    `${metaOfSource}\n${slugSource}\n${autoNameSource}\n${saveSource}\n`
    + "return { save: window.bpAssetSave, err: document.getElementById('aerr') };");
  return page(window, document, parseMoney, typesFor, INSURANCE_FREQUENCIES,
    () => {}, db);
}

async function routedStore() {
  const store = makeStore(SQL, null);
  await store.open();
  await db.useDemoStore(store);
  return store;
}

// A database the old on-open backfill already damaged: a bank and a demat,
// both holding the ids it derived from their own numbers.
// Rows the old backfill may have touched. Every row but the bank is a
// depository account under the app's effective-category rule.
const REPAIR_ROWS = [
  { id: "bank-old", category: "bank", type: "savings",
    number: "9999000000001234", depository: false },
  { id: "demat-old", category: "demat", type: "equity",
    number: "IN30047612345678", depository: true },
  { id: "demat-upper", category: "Demat", type: "equity",
    number: "IN30047612345679", depository: true },
  { id: "bonds-upper", category: "Bonds", type: "bond",
    number: "IN30047612345680", depository: true },
  { id: "bond-alias", category: "bond", type: "bond",
    number: "IN30047612345681", depository: true },
  { id: "demat-spaced", category: " demat ", type: "equity",
    number: "IN30047612345682", depository: true },
];

// The row shapes below were written by an older build, so the bytes have to
// read as an older database for the ordered migration to run.
function legacyBytes(store) {
  store.raw().run("PRAGMA user_version = 0");
  return store.exportBytes();
}

async function backfilledBytes() {
  const first = makeStore(SQL, null);
  await first.open();
  for (const row of REPAIR_ROWS) {
    first.createAccount({ id: row.id, label: row.id, number: row.number,
      category: row.category, type: row.type, subtype: row.type });
    const idn = boId(row.number);
    first.updateAccount(row.id, { bo_id: idn.boId, dp_id: idn.dpId,
      client_id: idn.clientId });
  }
  return legacyBytes(first);
}

function assertRepaired(store) {
  for (const row of REPAIR_ROWS) {
    const after = store.query("SELECT * FROM account WHERE id=?", [row.id])[0];
    const idn = boId(row.number);
    if (row.depository) {
      assert.equal(after.bo_id, idn.boId, `${row.id} keeps its BO ID`);
      assert.equal(after.dp_id, idn.dpId, `${row.id} keeps its DP ID`);
      assert.equal(after.client_id, idn.clientId, `${row.id} keeps its client ID`);
    } else {
      assert.equal(after.bo_id, "", `${row.id} clears the BO ID`);
      assert.equal(after.dp_id, "", `${row.id} clears the DP ID`);
      assert.equal(after.client_id, "", `${row.id} clears the client ID`);
    }
  }
}

// What assetForm() renders for an existing account, so a save with one changed
// field is a real round trip through the page's inputs.
const moneyIn = (paise) => (paise == null ? "" : inr(paise));
const INSURANCE_FREQUENCIES = ["yearly", "half-yearly", "quarterly", "monthly"];
const formFor = (account, over = {}) => {
  let meta = {};
  try { meta = JSON.parse(account.meta || "{}"); } catch (e) { meta = {}; }
  const cat = account.category || "other";
  const fields = {
    "s-cat": cat,
    "s-kind": account.subtype || account.type || "",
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
  };
  if (cat === "fd" || cat === "bonds") {
    Object.assign(fields, {
      "d-principal": moneyIn(account.principal_paise),
      "d-rate": account.rate_bps ? String(account.rate_bps / 100) : "",
      "d-start": account.start_date || "",
      "d-maturity": account.maturity_date || "",
      "d-received": moneyIn(account.interest_paid_paise),
      "s-fd-account": meta.linked_account_id || "",
    });
  } else if (cat === "gold") {
    Object.assign(fields, {
      "d-grams": String(meta.grams ?? ""),
      "d-buy": moneyIn(meta.buy_per_gram_paise),
      "d-buy-date": meta.buy_date || "",
      "d-current": moneyIn(meta.current_per_gram_paise),
      "d-price-date": meta.price_date || "",
      "d-realised": moneyIn(meta.realised_gain_paise),
      "d-gold-cost": moneyIn(account.value_paise),
    });
  } else if (cat === "demat") {
    Object.assign(fields, {
      "d-invested": moneyIn(meta.buy_value_paise),
      "d-current-value": moneyIn(meta.current_value_paise),
      "d-equity-date": meta.as_of || "",
      "s-source": meta.source || "manual",
    });
  } else if (cat === "insurance") {
    Object.assign(fields, {
      "d-cover": moneyIn(meta.sum_assured_paise),
      "d-premium": moneyIn(meta.premium_paise),
      "d-freq": INSURANCE_FREQUENCIES.includes(meta.frequency)
        ? meta.frequency : INSURANCE_FREQUENCIES[0],
      "d-nominee": meta.nominee || "",
      "d-policy-start": account.start_date || "",
      "d-policy-maturity": account.maturity_date || "",
    });
  } else {
    Object.assign(fields, {
      "s-value": moneyIn(account.value_paise),
      "s-date": account.value_date || "",
    });
  }
  return { ...fields, ...over };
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
      formFor(before, { "s-name": "New name" }), await db.listAccounts());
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
    formFor(before, { "s-name": "Edited demo" }), await db.listAccounts());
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

for (const [cat, kind] of [["fd", "fd"], ["bonds", "bond"],
  ["demat", "equity"], ["insurance", "term"]]) {
  test(`a ${cat} name edit keeps the stored value and its date`, async () => {
    const store = await routedStore();
    const meta = cat === "demat"
      ? JSON.stringify({ source: "manual", buy_value_paise: 500000,
        current_value_paise: 700000, as_of: "2026-05-01" })
      : cat === "insurance"
      ? JSON.stringify({ sum_assured_paise: 5000000, premium_paise: 250000,
        frequency: "yearly", nominee: "TEST" })
      : "";
    store.createAccount({ id: `value-${cat}`, label: "Old name",
      bank: "TEST BANK", number: "99990071842", holder: "TEST HOLDER",
      city: "Pune", type: kind, category: cat, subtype: kind,
      value_paise: 777700, value_date: "2026-05-01",
      principal_paise: ["fd", "bonds"].includes(cat) ? 1000000 : null,
      rate_bps: ["fd", "bonds"].includes(cat) ? 725 : null,
      start_date: ["fd", "bonds"].includes(cat) ? "2025-04-01" : "",
      maturity_date: cat === "fd" ? "2026-04-01"
        : cat === "bonds" ? "2030-04-01" : "",
      meta });
    const before = store.query("SELECT * FROM account WHERE id=?",
      [`value-${cat}`])[0];

    const { save, err } = accountEditor(
      formFor(before, { "s-name": "New name" }), await db.listAccounts());
    await save(before.id);
    assert.equal(err.textContent, "");

    const after = store.query("SELECT * FROM account WHERE id=?", [before.id])[0];
    assert.equal(after.label, "New name");
    assert.equal(after.value_paise, 777700, `${cat} keeps the manual value`);
    assert.equal(after.value_date, "2026-05-01", `${cat} keeps the value date`);
  });
}

test("a save keeps a legacy kind the select cannot show", async () => {
  const store = await routedStore();
  store.createAccount({ id: "ppf-1", label: "PPF", bank: "SBI",
    number: "99990071842", type: "ppf", category: "other", subtype: "ppf",
    value_paise: 500000, value_date: "2026-03-31" });
  const before = store.query("SELECT * FROM account WHERE id='ppf-1'")[0];

  const { save, err } = accountEditor(formFor(before, {
    "s-kind": "other", // the first option, because no option matches ppf
    "s-name": "PPF renamed",
  }), await db.listAccounts());
  await save("ppf-1");
  assert.equal(err.textContent, "");

  const after = store.query("SELECT * FROM account WHERE id='ppf-1'")[0];
  assert.equal(after.label, "PPF renamed");
  assert.equal(after.type, "ppf", "the legacy type survives the save");
  assert.equal(after.subtype, "ppf", "the legacy subtype survives the save");
});

test("a kind the select offers can still replace a legacy kind", async () => {
  const store = await routedStore();
  store.createAccount({ id: "policy-1", label: "Policy", bank: "TEST INSURER",
    number: "POL500", type: "policy", category: "insurance", subtype: "policy",
    value_paise: 100000, value_date: "2026-01-01" });
  const before = store.query("SELECT * FROM account WHERE id='policy-1'")[0];

  const { save } = accountEditor(formFor(before, { "s-kind": "health" }),
    await db.listAccounts());
  await save("policy-1");

  const after = store.query("SELECT * FROM account WHERE id='policy-1'")[0];
  assert.equal(after.type, "health", "the chosen kind is saved");
  assert.equal(after.subtype, "health", "the chosen kind is saved");
});

test("a number edit keeps ids for a client code and clears or derives them otherwise",
  async () => {
    const store = makeStore(SQL, null);
    await store.open();
    store.createAccount({ id: "ids-1", label: "Demat",
      number: "IN30047612345678", category: "demat", type: "equity",
      subtype: "equity" });
    store.updateAccount("ids-1", { bo_id: "IN30047612345678",
      dp_id: "IN300476", client_id: "12345678" });

    store.updateAccount("ids-1", { number: "CLIENT500" });
    let row = store.query("SELECT * FROM account WHERE id='ids-1'")[0];
    assert.equal(row.number, "CLIENT500");
    assert.equal(row.bo_id, "IN30047612345678",
      "a client code keeps the stored BO ID");
    assert.equal(row.dp_id, "IN300476");
    assert.equal(row.client_id, "12345678");

    store.updateAccount("ids-1", { number: "IN99990001344321" });
    row = store.query("SELECT * FROM account WHERE id='ids-1'")[0];
    assert.equal(row.bo_id, "IN99990001344321", "a BO ID re-derives the parts");
    assert.equal(row.dp_id, "IN999900");
    assert.equal(row.client_id, "01344321");

    store.updateAccount("ids-1", { number: "" });
    row = store.query("SELECT * FROM account WHERE id='ids-1'")[0];
    assert.equal(row.number, "");
    assert.equal(row.bo_id, "", "clearing the number clears the BO ID");
    assert.equal(row.dp_id, "", "clearing the number clears the DP ID");
    assert.equal(row.client_id, "", "clearing the number clears the client ID");
  });

test("a chosen first kind wins on a foreign bank and a register insurance row",
  async () => {
    const store = await routedStore();
    store.createAccount({ id: "bank-foreign", label: "Foreign bank",
      bank: "TEST BANK", number: "99990071842", type: "foreign",
      category: "bank", subtype: "foreign", value_paise: 100000,
      value_date: "2026-01-01" });
    store.createAccount({ id: "register-insurance-1", label: "Policy",
      bank: "TEST INSURER", number: "POL500", type: "insurance",
      category: "insurance", subtype: "insurance",
      meta: JSON.stringify({ sum_assured_paise: 5000000,
        premium_paise: 250000, frequency: "yearly", nominee: "TEST" }) });

    for (const [id, kind] of [["bank-foreign", "savings"],
      ["register-insurance-1", "term"]]) {
      const before = store.query("SELECT * FROM account WHERE id=?", [id])[0];
      const { save } = accountEditor(formFor(before, { "s-kind": kind }),
        await db.listAccounts(), { "s-kind": { changed: "1" } });
      await save(id);
      const after = store.query("SELECT * FROM account WHERE id=?", [id])[0];
      assert.equal(after.subtype, kind, `${id} saves the chosen first kind`);
      assert.equal(after.type, kind, `${id} saves the chosen first kind`);
    }
  });

test("a plain save keeps a stored type that differs from its subtype", async () => {
  const store = await routedStore();
  store.createAccount({ id: "bank-type", label: "Old name", bank: "TEST BANK",
    number: "99990071842", type: "savings", category: "bank",
    subtype: "current", value_paise: 100000, value_date: "2026-01-01" });
  const before = store.query("SELECT * FROM account WHERE id='bank-type'")[0];

  const { save } = accountEditor(formFor(before, { "s-name": "New name" }),
    await db.listAccounts());
  await save("bank-type");

  const after = store.query("SELECT * FROM account WHERE id='bank-type'")[0];
  assert.equal(after.type, "savings", "the stored type survives a name edit");
  assert.equal(after.subtype, "current");
});

test("an insurance name edit keeps a frequency the select cannot show",
  async () => {
    const store = await routedStore();
    store.createAccount({ id: "ins-annual", label: "Old name",
      bank: "TEST INSURER", number: "POL500", type: "term",
      category: "insurance", subtype: "term",
      meta: JSON.stringify({ sum_assured_paise: 5000000,
        premium_paise: 250000, frequency: "annual", nominee: "TEST" }) });
    const before = store.query("SELECT * FROM account WHERE id='ins-annual'")[0];

    const { save } = accountEditor(formFor(before, { "s-name": "New name" }),
      await db.listAccounts());
    await save("ins-annual");

    const after = store.query("SELECT * FROM account WHERE id='ins-annual'")[0];
    assert.equal(JSON.parse(after.meta).frequency, "annual",
      "the stored frequency survives a name edit");
  });

test("a bank number that reads as a BO ID does not derive depository ids",
  async () => {
    const store = makeStore(SQL, null);
    await store.open();
    store.createAccount({ id: "bank-16", label: "Bank",
      number: "99990071842", category: "bank", type: "savings",
      subtype: "savings" });
    store.updateAccount("bank-16", { number: "9999000000001234" });
    let row = store.query("SELECT * FROM account WHERE id='bank-16'")[0];
    assert.equal(row.number, "9999000000001234");
    assert.equal(row.bo_id, null, "a bank number does not become a BO ID");
    assert.equal(row.dp_id, null);
    assert.equal(row.client_id, null);

    store.createAccount({ id: "bonds-16", label: "Bonds", number: "",
      category: "bonds", type: "bond", subtype: "bond" });
    store.updateAccount("bonds-16", { number: "9999000000001234" });
    row = store.query("SELECT * FROM account WHERE id='bonds-16'")[0];
    assert.equal(row.bo_id, "9999000000001234", "a bond account still derives");
    assert.equal(row.dp_id, "99990000");
    assert.equal(row.client_id, "00001234");
  });

test("a reopen does not give a bank a depository identity", async () => {
  const old = new SQL.Database();
  old.run("CREATE TABLE account(id TEXT PRIMARY KEY, label TEXT, bank TEXT,"
    + " number TEXT, holder TEXT, city TEXT, type TEXT)");
  old.run("INSERT INTO account(id,label,number,type)"
    + " VALUES('bank-16','Bank','9999000000001234','savings')");
  old.run("INSERT INTO account(id,label,number,type)"
    + " VALUES('demat-16','Demat','IN30047612345678','demat')");

  const store = makeStore(SQL, null);
  await store.open(old.export());

  const bank = store.query("SELECT * FROM account WHERE id='bank-16'")[0];
  assert.equal(bank.bo_id, null, "a bank row keeps no BO ID");
  assert.equal(bank.dp_id, null);
  assert.equal(bank.client_id, null);

  const demat = store.query("SELECT * FROM account WHERE id='demat-16'")[0];
  assert.equal(demat.bo_id, "IN30047612345678", "a demat row still derives");
  assert.equal(demat.dp_id, "IN300476");
  assert.equal(demat.client_id, "12345678");
});

test("a reopen repairs depository ids on every depository spelling", async () => {
  const store = makeStore(SQL, null);
  await store.open(await backfilledBytes());
  assertRepaired(store);
});

test("a reopen moves a UCID out of the demat field", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "motilal-legacy", label: "Demat · Motilal Oswal",
    category: "demat", subtype: "equity", number: "",
    meta: JSON.stringify({ broker_only: "1", identity_source: "motilal",
      demat: "9990001" }) });
  const old = store.query("SELECT * FROM account WHERE id='motilal-legacy'")[0];
  const before = accountMatches({ accountKey: "9990001", accountKind: "ucid",
    family: "motilal", rows: [] }, [old]);
  assert.equal(before.attachId, "motilal-legacy",
    "a UCID in the demat field is readable before the repair");
  assert.equal(before.matches[0].identityKind, "UCID");

  const reopened = makeStore(SQL, null);
  await reopened.open(legacyBytes(store));
  const row = reopened.query("SELECT * FROM account WHERE id='motilal-legacy'")[0];
  const meta = JSON.parse(row.meta);
  assert.equal(meta.ucid, "9990001", "the key moves to the field its kind names");
  assert.equal(meta.demat, undefined, "the demat field is left empty");
  assert.equal(row.number, "", "the UCID does not stay in the account number");
  const result = accountMatches({ accountKey: "9990001", accountKind: "ucid",
    family: "motilal", rows: [] }, [row]);
  assert.equal(result.attachId, "motilal-legacy",
    "the repaired account is found by the UCID the report prints");
});

test("a reopen reads an alphanumeric UCID by the family that wrote it", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "motilal-word", label: "Demat · Motilal Oswal",
    category: "demat", subtype: "equity", number: "",
    meta: JSON.stringify({ broker_only: "1", identity_source: "motilal",
      demat: "TEST0001" }) });
  const reopened = makeStore(SQL, null);
  await reopened.open(legacyBytes(store));
  const row = reopened.query("SELECT * FROM account WHERE id='motilal-word'")[0];
  const meta = JSON.parse(row.meta);
  assert.equal(meta.ucid, "TEST0001",
    "the family names the key kind when its shape could be either");
  assert.equal(meta.demat, undefined);
  assert.equal(accountMatches({ accountKey: "TEST0001", accountKind: "ucid",
    family: "motilal", rows: [] }, [row]).attachId, "motilal-word");
});

test("a reopen leaves a real BO ID in the demat field", async () => {
  for (const bo of ["IN99990001344321", "9999000012345678"]) {
    const store = makeStore(SQL, null);
    await store.open();
    store.createAccount({ id: `demat-bo-${bo.slice(-4)}`, label: "Demat · Motilal Oswal",
      category: "demat", subtype: "equity", number: bo,
      meta: JSON.stringify({ broker_only: "1", identity_source: "motilal",
        demat: bo }) });
    const reopened = makeStore(SQL, null);
    await reopened.open(store.exportBytes());
    const row = reopened.query("SELECT * FROM account WHERE id=?",
      [`demat-bo-${bo.slice(-4)}`])[0];
    const meta = JSON.parse(row.meta);
    assert.equal(meta.demat, bo, "a real BO ID stays in the demat field");
    assert.equal(meta.ucid, undefined, "a demat is not moved to a key field");
    assert.equal(row.number, bo, "the account number is untouched");
    assert.equal(accountMatches({ accountKey: bo, accountKind: "bo", rows: [] },
      [row]).attachId, row.id, "the account still matches its demat");
  }
});

test("a reopen moves an 11 to 15 digit key out of the demat field", async () => {
  for (const key of ["99990000123", "9999000012345", "999900001234567"]) {
    const store = makeStore(SQL, null);
    await store.open();
    store.createAccount({ id: `long-key-${key.length}`, label: "Demat · Motilal Oswal",
      category: "demat", subtype: "equity", number: "",
      meta: JSON.stringify({ broker_only: "1", demat: key }) });
    const reopened = makeStore(SQL, null);
    await reopened.open(legacyBytes(store));
    const row = reopened.query("SELECT * FROM account WHERE id=?",
      [`long-key-${key.length}`])[0];
    const meta = JSON.parse(row.meta);
    assert.equal(meta.ucid, key, `${key.length} digits get a named field`);
    assert.equal(meta.demat, undefined, `${key.length} digits leave the demat field`);
  }
});

test("a PAN is stored as a salted hash", async () => {
  const store = makeStore(SQL, null);
  await store.open();
  await db.useDemoStore(store);
  const otherPan = "ABCDE1234F".replace("F", "Z");
  const one = await db.panHash("ABCDE1234F");
  const two = await db.panHash("ABCDE1234F");
  const other = await db.panHash(otherPan);
  assert.match(one, /^[0-9a-f]{64}$/);
  assert.equal(one, two, "the same PAN hashes the same");
  assert.notEqual(one, other, "a different PAN hashes differently");
  const salt = store.query("SELECT value FROM setting WHERE key='pan.salt'")[0]?.value;
  assert.match(salt, /^[0-9a-f]{32}$/);
  assert.equal(one.includes("ABCDE1234F"), false);
});

test("a reopen replaces a raw PAN with a salted hash", async () => {
  const otherPan = "ABCDE1234F".replace("F", "Z");
  const first = makeStore(SQL, null);
  await first.open();
  first.createAccount({ id: "d1", label: "Demat one", category: "demat",
    subtype: "equity", number: "IN99990001344321",
    meta: JSON.stringify({ pan: "ABCDE1234F" }) });
  first.createAccount({ id: "p1", label: "Portfolio one", category: "bonds",
    subtype: "bond", meta: JSON.stringify({ pan: "ABCDE1234F" }) });
  first.createAccount({ id: "p2", label: "Portfolio two", category: "bonds",
    subtype: "bond", meta: JSON.stringify({ pan: otherPan }) });
  const bytes = legacyBytes(first);
  assert.equal(new TextDecoder().decode(bytes).includes("ABCDE1234F"), true,
    "the old head wrote the raw PAN");
  const reopened = makeStore(SQL, null);
  await reopened.open(bytes);
  const rows = reopened.query("SELECT id, meta FROM account ORDER BY id");
  const metaFor = (id) => JSON.parse(rows.find((row) => row.id === id).meta);
  assert.equal(metaFor("d1").pan, undefined);
  assert.equal(metaFor("p1").pan, undefined);
  assert.equal(metaFor("p2").pan, undefined);
  assert.equal(metaFor("d1").panHash, metaFor("p1").panHash,
    "the same PAN hashes the same");
  assert.notEqual(metaFor("p1").panHash, metaFor("p2").panHash);
  assert.equal(new TextDecoder().decode(reopened.exportBytes())
    .includes("ABCDE1234F"), false, "the repaired export carries no raw PAN");
  assert.equal(costIdentity(rows.find((row) => row.id === "p1"),
    rows.find((row) => row.id === "d1")).state, "match");
  assert.equal(costIdentity(rows.find((row) => row.id === "p2"),
    rows.find((row) => row.id === "d1")).state, "foreign");
});

test("a restore repairs depository ids on every depository spelling", async () => {
  const bytes = await backfilledBytes();
  const store = makeStore(SQL, null);
  await store.open();
  await store.replaceWith(bytes);
  assertRepaired(store);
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

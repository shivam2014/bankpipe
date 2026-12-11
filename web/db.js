// Browser storage. SQLite via sql.js, persisted to IndexedDB as one blob.
// The dedupe and reconciliation rules come from ledger.js, so the browser and
// the Python reference agree on what a duplicate is.

import { duplicateIds, reconcileChain, orderForChain, reorderByChain,
  normNarration, planImport as planMergedImport } from "./ledger.js";
import { isSealed, sealBytes, openBytes } from "./dbatrest.js";
import { randomBytes, sha256 } from "./crypto.js";
import { receiptTotals } from "./receipt.js";
import { isoDay, todayIso } from "./dates.js";
import { assetShortIdentity } from "./asset-identity.js";
import { boId } from "./bo-id.js";
import { categoryOf, legacyCategory, canonicalCategory, holdingClass } from "./assets.js";
import { reconPositions, reconSummary, costSideForDemat, costIdentity } from "./recon.js";
import { reconInputs } from "./recon-diagnostics.js";
import { KEEP_KEY, KEEP_DEFAULT, clampKeep, keysToPrune, keysToPruneAfterWrite,
  deletableKeys } from "./snapshots.js";
import { RestorePointError } from "./restore-point.js";
import { bondHomeResult, isLiveBondRow } from "./bonds.js";
import { linkedCostPortfolios } from "./cas-apply.js";
import { moveCostPlan, moveReceipt } from "./cost-move.js";
import { planQuantityLots, quantityReceipt } from "./recon-verbs.js";
import { findSummaryRows, SUMMARY_NOTICE_KEY, SUMMARY_REASON } from "./excluded.js";
import { costSourcesKey, parseCostSources, mergeCostSource, backfillSource,
  dealerMovePlan, dealerMoveReceipt } from "./cost-sources.js";

const DB_KEY = "bankpipe.db.v1";

// The class of a holding row is decided once, by holdingClass() in assets.js,
// and written to the row as asset_class. The class totals read that column, so
// the store cannot re-derive a different answer from the page. A row with no
// stored class sits in none of the three totals, which shows a missed write as
// a shortfall instead of silently filing the row under shares. Market value is
// the measure, cost when a row has none; a disposed row is history and is in
// none of them.
const HOLDING_BOND_SQL = "COALESCE(h.asset_class,'')='bond'";
const HOLDING_EQUITY_SQL = "COALESCE(h.asset_class,'')='equity'";
const HOLDING_MF_SQL = "COALESCE(h.asset_class,'')='mf'";
const HOLDING_LIVE_SQL = "(h.disposed_at IS NULL OR h.disposed_at='')";
// One measure for a holding row. A zero price is a price, so only null falls
// back to cost; a row with neither contributes nothing.
const HOLDING_VALUE_SQL = "(CASE WHEN h.value_paise IS NOT NULL"
  + " THEN h.value_paise ELSE h.cost_paise END)";

// Same grouping as inr() in web/index.html. Issue details are stored strings,
// so they cannot call the UI helper when the review card renders them.
const inrText = (p) => {
  if (p === null || p === undefined) return "—";
  const v = Math.round(p), neg = v < 0, a = Math.abs(v);
  const whole = String(Math.trunc(a / 100)), frac = String(a % 100).padStart(2, "0");
  let out, head = whole.slice(0, -3), tail = whole.slice(-3);
  if (head) {
    const parts = [];
    while (head.length > 2) { parts.unshift(head.slice(-2)); head = head.slice(0, -2); }
    if (head) parts.unshift(head);
    out = parts.join(",") + "," + tail;
  } else out = tail;
  return (neg ? "-" : "") + out + "." + frac;
};

// The dashboard view should follow the data, not a stored preference. Any write
// marks this browser as holding real rows; a wipe clears it. index.html reads
// this before the first render, so "Use my data" never appears over real data.
function noteData(present) {
  try {
    if (typeof localStorage === "undefined") return;
    if (present) localStorage.setItem("bp.hasData", "1");
    else localStorage.removeItem("bp.hasData");
  } catch {}
}
let SQL = null;
let db = null;
let browserStore = null;
let dbPassphrase = null;
let dbSealed = false;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS account(
  id TEXT PRIMARY KEY, label TEXT, bank TEXT, number TEXT, holder TEXT,
  city TEXT, type TEXT);
CREATE TABLE IF NOT EXISTS fact(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL, txn_date TEXT, amount_paise INTEGER,
  balance_paise INTEGER, narration TEXT, ref TEXT, source_row INTEGER,
  chain_seq INTEGER, txn_key TEXT UNIQUE, run_id INTEGER);
CREATE INDEX IF NOT EXISTS fact_acct ON fact(account_id, txn_date);
CREATE TABLE IF NOT EXISTS holding(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL, security_id TEXT, label TEXT, issuer TEXT, category TEXT,
  asset_class TEXT,
  rating TEXT, frequency TEXT, yield_bps INTEGER, payout_paise INTEGER,
  quantity REAL, cost_paise INTEGER, value_paise INTEGER, face_paise INTEGER,
  purchase_date TEXT, interest_date TEXT, source_row INTEGER,
  as_of TEXT, value_source TEXT, redemption_dates TEXT,
  returned_at TEXT, returned_record_date TEXT, returned_source TEXT,
  disposed_at TEXT, disposed_quantity REAL, disposed_type TEXT,
  disposed_source TEXT, disposed_reason TEXT, disposed_cost_paise INTEGER,
  coupon_pct REAL, coupon_source TEXT, coupon_as_of TEXT,
  maturity TEXT, maturity_source TEXT, maturity_as_of TEXT,
  face_source TEXT, face_as_of TEXT,
  txn_key TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS holding_asset ON holding(asset_id);
CREATE TABLE IF NOT EXISTS import_run(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT, file TEXT,
  started_at TEXT, rows_read INTEGER, rows_kept INTEGER);
CREATE TABLE IF NOT EXISTS issue(
  id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id INTEGER, account_id TEXT,
  kind TEXT, detail TEXT, state TEXT DEFAULT 'open');
CREATE TABLE IF NOT EXISTS setting(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS locker(
  id TEXT PRIMARY KEY, account_id TEXT, number TEXT, branch TEXT,
  size TEXT, rent_paise INTEGER, renewal_date TEXT, notes TEXT, contents TEXT,
  value_paise INTEGER);
`;

// A stored category and type are trimmed and lowercased. The same clean form is
// used on write and on open, so a raw SQL check and categoryOf() read the same
// value in the same session.
const clean = (value) => String(value ?? "").trim().toLowerCase();

// The legacy type-to-category fill, shared by createAccount and migrate. It uses
// the same alias table as categoryOf, with the open-time default of bank for a
// row that has no type at all.
function categoryFromType(type) {
  const value = clean(type);
  if (!value) return "bank";
  return legacyCategory(value) || "other";
}

// Older databases only have id/label/bank/number/holder/city/type. Add the
// asset columns in place; ALTER TABLE is cheap and keeps existing facts. This
// is migration 1, the first step the version marker records.
function migrateColumns(conn) {
  const info = conn.exec("PRAGMA table_info(account)");
  const have = new Set(info.length ? info[0].values.map((v) => v[1]) : []);
  const add = [["category", "TEXT"], ["subtype", "TEXT"], ["value_paise", "INTEGER"],
    ["value_date", "TEXT"], ["notes", "TEXT"], ["principal_paise", "INTEGER"],
    ["rate_bps", "INTEGER"], ["start_date", "TEXT"], ["maturity_date", "TEXT"],
    ["interest_paid_paise", "INTEGER"], ["meta", "TEXT"],
    ["ifsc", "TEXT"], ["branch", "TEXT"], ["address", "TEXT"], ["state", "TEXT"],
    ["currency", "TEXT"], ["bo_id", "TEXT"], ["dp_id", "TEXT"], ["client_id", "TEXT"]];
  for (const [name, type] of add) {
    if (!have.has(name)) conn.run(`ALTER TABLE account ADD COLUMN ${name} ${type}`);
  }
  // A category or type written with stray spaces or capitals is the same class.
  // Clean both once here, before the category fill reads type, so every later
  // raw read sees the canonical spelling.
  conn.run("UPDATE account SET category = LOWER(TRIM(category))"
    + " WHERE category IS NOT NULL AND category <> LOWER(TRIM(category))");
  conn.run("UPDATE account SET type = LOWER(TRIM(type))"
    + " WHERE type IS NOT NULL AND type <> LOWER(TRIM(type))");
  conn.run("UPDATE account SET subtype = LOWER(TRIM(subtype))"
    + " WHERE subtype IS NOT NULL AND subtype <> LOWER(TRIM(subtype))");
  // A category stored as a known alias ("bond", "savings") keeps its meaning
  // but takes the id the read rule and the report SQL both use. An unknown
  // category folds to its type's class, or to other when neither names one.
  const aliases = conn.exec(
    "SELECT id, category, type FROM account WHERE category IS NOT NULL");
  for (const [id, category, type] of (aliases[0]?.values || [])) {
    const mapped = canonicalCategory(category, type);
    if (mapped !== category) {
      conn.run("UPDATE account SET category=? WHERE id=?", [mapped, id]);
    }
  }
  // The old fill put an insurance type in Other. Those rows already have a
  // category, so the fill below cannot repair them; do it here once.
  conn.run("UPDATE account SET category='insurance'"
    + " WHERE category='other' AND type IN ('insurance','policy')");
  const unfilled = conn.exec(
    "SELECT id, type FROM account WHERE category IS NULL OR category = ''");
  for (const [id, type] of (unfilled[0]?.values || [])) {
    conn.run("UPDATE account SET category=? WHERE id=?", [categoryFromType(type), id]);
  }
  conn.run(`UPDATE account SET subtype = type
    WHERE (subtype IS NULL OR subtype = '') AND type IS NOT NULL`);
  // The old backfill derived the parts from any number, including a bank's
  // 16-digit account number. Clear them on a non-depository row only when the
  // stored BO ID equals the one its own number derives, which proves the old
  // backfill wrote it. The category is read through the app's own rule, so a
  // spelling like "Demat" or a legacy "bond" type is still a depository account.
  try {
    const rows = conn.exec(
      "SELECT id, number, bo_id, category, type FROM account"
      + " WHERE bo_id IS NOT NULL AND bo_id <> ''");
    for (const [id, number, bo, category, type] of (rows[0]?.values || [])) {
      const effective = categoryOf({ category, type });
      if (effective === "demat" || effective === "bonds") continue;
      const idn = boId(number);
      if (idn.kind === "bo" && idn.boId === String(bo || "")) {
        conn.run("UPDATE account SET bo_id='', dp_id='', client_id='' WHERE id=?",
          [id]);
      }
    }
  } catch {}
  // A depository account's identity is the BO ID the depository prints, not the
  // string a person typed. Fill it once, after the category fill, for depository
  // accounts only. A bank's 16-digit number only has the same shape, and a
  // client code stays unset rather than becoming an identity. The category is
  // read through the app's own rule, so a padded or legacy spelling qualifies.
  try {
    const rows = conn.exec(
      "SELECT id, number, category, type FROM account"
      + " WHERE bo_id IS NULL OR bo_id = ''");
    for (const [id, number, category, type] of (rows[0]?.values || [])) {
      const effective = categoryOf({ category, type });
      if (effective !== "demat" && effective !== "bonds") continue;
      const idn = boId(number);
      if (idn.kind === "bo") {
        conn.run("UPDATE account SET bo_id=?, dp_id=?, client_id=? WHERE id=?",
          [idn.boId, idn.dpId, idn.clientId, id]);
      }
    }
  } catch {}
  // The old broker account creation wrote a UCID or client key into meta.demat.
  // A key is not a demat, so the identity ladder could not read it back. Move
  // it once to the field its kind names and leave the demat empty. A real BO ID
  // is left untouched.
  try {
    const rows = conn.exec("SELECT id, number, meta FROM account"
      + " WHERE meta IS NOT NULL AND meta <> ''");
    for (const [id, number, metaText] of (rows[0]?.values || [])) {
      let meta;
      try { meta = JSON.parse(metaText) || {}; } catch (e) { continue; }
      const raw = String(meta.demat || "").trim();
      if (!raw || boId(raw).kind === "bo") continue;
      // The family that wrote the key knows which kind it is. A row with no
      // source falls back to the value's shape.
      const source = String(meta.identity_source || "").toLowerCase();
      const field = source === "motilal" ? "ucid"
        : source === "zerodha" ? "clientKey"
          : /^\d{6,15}$/.test(raw) ? "ucid"
            : /^[A-Za-z][A-Za-z0-9]{2,14}$/.test(raw) ? "clientKey" : "";
      if (!field) continue;
      if (!meta[field]) meta[field] = raw;
      delete meta.demat;
      conn.run("UPDATE account SET meta=? WHERE id=?", [JSON.stringify(meta), id]);
      const num = String(number || "").trim();
      if (num && num === raw && boId(num).kind !== "bo") {
        conn.run("UPDATE account SET number='' WHERE id=?", [id]);
      }
    }
  } catch {}

  // Holdings gained rating, payout frequency and purchase yield so the bond
  // table can sort and explain the cashflow without a second lookup.
  const hinfo = conn.exec("PRAGMA table_info(holding)");
  const hhave = new Set(hinfo.length ? hinfo[0].values.map((v) => v[1]) : []);
  for (const [name, type] of [["rating", "TEXT"], ["frequency", "TEXT"],
    ["yield_bps", "INTEGER"], ["payout_paise", "INTEGER"], ["source", "TEXT"],
    ["issuer", "TEXT"],
    ["rating_at_purchase", "TEXT"], ["future_interest_paise", "INTEGER"],
    ["future_principal_paise", "INTEGER"], ["principal_dates", "TEXT"],
    ["redemption_dates", "TEXT"], ["value_source", "TEXT"],
    ["face_paise", "INTEGER"], ["returned_paise", "INTEGER"],
    ["returned_at", "TEXT"], ["returned_record_date", "TEXT"],
    ["returned_source", "TEXT"],
    ["disposed_at", "TEXT"], ["disposed_quantity", "REAL"],
    ["disposed_type", "TEXT"], ["disposed_source", "TEXT"],
    ["disposed_reason", "TEXT"], ["disposed_cost_paise", "INTEGER"],
    // A bond's terms are facts, not a name to re-read. Each keeps the source
    // that supplied it and the day it was supplied, so a lookup can be replaced
    // by a report but never the other way round. Older rows gain the columns
    // empty: they keep reading the label exactly as before.
    ["coupon_pct", "REAL"], ["coupon_source", "TEXT"], ["coupon_as_of", "TEXT"],
    ["maturity", "TEXT"], ["maturity_source", "TEXT"], ["maturity_as_of", "TEXT"],
    ["face_source", "TEXT"], ["face_as_of", "TEXT"],
    // A row a person entered by hand stays manual after a file updates it. The
    // day the person first accepted a file as its authority is the adoption.
    ["adopted_at", "TEXT"]]) {
    if (!hhave.has(name)) conn.run(`ALTER TABLE holding ADD COLUMN ${name} ${type}`);
  }
  // The workbook put the credit rating in category. Move it to rating once;
  // category stays the instrument kind so "bond" is not shown as a rating.
  try {
    const rows = conn.exec("SELECT id, category FROM holding");
    const rating = /^(A|AA|AAA|B|BB|BBB|C|CC|CCC|D)([+-])?$/i;
    for (const [id, category] of (rows[0]?.values || [])) {
      if (rating.test(String(category || "").trim())) {
        conn.run("UPDATE holding SET rating=?, category='bond' WHERE id=?", [category, id]);
      }
    }
  } catch (e) {}

  // A locker can say what is inside it, as a memo. Never added to net worth:
  // the contents are either counted elsewhere (gold, jewellery) or are not
  // financial assets at all.
  const lkInfo = conn.exec("PRAGMA table_info(locker)");
  const lkHave = new Set(lkInfo.length ? lkInfo[0].values.map((v) => v[1]) : []);
  if (!lkHave.has("value_paise")) conn.run("ALTER TABLE locker ADD COLUMN value_paise INTEGER");

  // The rating a lot carried when it was first recorded is the baseline a later
  // upgrade or downgrade is measured against. Only empty baselines are filled,
  // so a change is never swallowed by the next launch.
  conn.run("UPDATE holding SET rating_at_purchase = rating"
    + " WHERE (rating_at_purchase IS NULL OR rating_at_purchase = '')"
    + " AND rating IS NOT NULL AND rating <> ''");

  // The reconciliation chain used to be read in source_row order, which is the
  // physical line. A newest-first file therefore reconciled backwards once it
  // was stored in date order. chain_seq separates the two: source_row stays the
  // line for review messages, and the chain reads chain_seq. Old rows keep the
  // order they already had by seeding it from source_row (or the row id when a
  // file carried no line numbers).
  const finfo = conn.exec("PRAGMA table_info(fact)");
  const fhave = new Set(finfo.length ? finfo[0].values.map((v) => v[1]) : []);
  if (!fhave.has("chain_seq")) conn.run("ALTER TABLE fact ADD COLUMN chain_seq INTEGER");
  conn.run("UPDATE fact SET chain_seq = CASE"
    + " WHEN source_row > 0 THEN source_row ELSE id END WHERE chain_seq IS NULL");

  // A run used to know only how many rows it read and kept. A source receipt
  // adds one batch per import action and counts-only JSON per sheet, so Health
  // can show what the file held without storing a value from it. Old runs keep
  // both columns null.
  const rinfo = conn.exec("PRAGMA table_info(import_run)");
  const rhave = new Set(rinfo.length ? rinfo[0].values.map((v) => v[1]) : []);
  for (const [name, type] of [["batch", "TEXT"], ["receipt", "TEXT"]]) {
    if (!rhave.has(name)) conn.run(`ALTER TABLE import_run ADD COLUMN ${name} ${type}`);
  }
}

// --- PAN, kept only as a salted hash ----------------------------------------
//
// A PAN names the holder, so it is useful for the same-holder rule. It is also
// personal data, so the account stores a salted SHA-256 and never the number.
// One random salt per database lives in the settings table; the database export
// carries it with the hashes.

const PAN_SALT_KEY = "pan.salt";
const panText = (value) => String(value ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hashPan(pan, salt) {
  const raw = panText(pan);
  if (!raw) return "";
  return hexOf(await sha256(new TextEncoder().encode(`${salt}:${raw}`)));
}

async function migratePan(conn) {
  const rows = conn.exec(
    "SELECT id, meta FROM account WHERE meta IS NOT NULL AND meta <> ''");
  let changed = false;
  let salt = "";
  const saltOnce = () => {
    if (salt) return salt;
    const found = conn.exec("SELECT value FROM setting WHERE key=?", [PAN_SALT_KEY]);
    salt = String(found[0]?.values?.[0]?.[0] || "");
    if (!salt) {
      salt = hexOf(randomBytes(16));
      conn.run("INSERT OR REPLACE INTO setting(key,value) VALUES(?,?)",
        [PAN_SALT_KEY, salt]);
    }
    return salt;
  };
  for (const [id, metaText] of (rows[0]?.values || [])) {
    let meta;
    try { meta = JSON.parse(metaText) || {}; } catch (e) { continue; }
    if (!("pan" in meta)) continue;
    const raw = String(meta.pan || "").trim();
    if (raw && !meta.panHash) meta.panHash = await hashPan(raw, saltOnce());
    delete meta.pan;
    conn.run("UPDATE account SET meta=? WHERE id=?", [JSON.stringify(meta), id]);
    changed = true;
  }
  return changed;
}

// Migration 3 adds the reversible exclusion marker. The detector itself runs
// on every open so a re-import of an old statement is caught too; it skips a
// row the owner chose to keep.
function migrateExcluded(conn) {
  const info = conn.exec("PRAGMA table_info(fact)");
  const have = new Set(info.length ? info[0].values.map((v) => v[1]) : []);
  for (const [name, type] of [["excluded_at", "TEXT"], ["excluded_reason", "TEXT"]]) {
    if (!have.has(name)) conn.run(`ALTER TABLE fact ADD COLUMN ${name} ${type}`);
  }
}

const SUMMARY_KEPT_KEY = "fact.summary.kept";

function keptSummaryIds(conn) {
  const result = conn.exec("SELECT value FROM setting WHERE key=?", [SUMMARY_KEPT_KEY]);
  try {
    return new Set((JSON.parse(result[0]?.values?.[0]?.[0] || "[]") || []).map(Number));
  } catch {
    return new Set();
  }
}

function detectExcluded(conn) {
  const kept = keptSummaryIds(conn);
  const accounts = conn.exec(
    "SELECT DISTINCT account_id FROM fact WHERE account_id IS NOT NULL"
    + " AND (excluded_at IS NULL OR excluded_at='')");
  const at = new Date().toISOString();
  let changed = 0;
  for (const [accountId] of (accounts[0]?.values || [])) {
    const result = conn.exec(
      "SELECT id, txn_date AS date, narration, amount_paise AS amount,"
      + " balance_paise AS balance FROM fact WHERE account_id=?"
      + " AND (excluded_at IS NULL OR excluded_at='') ORDER BY txn_date, id",
      [accountId]);
    const rows = (result[0]?.values || []).map((row) =>
      Object.fromEntries(row.map((value, i) => [result[0].columns[i], value])))
      .filter((row) => !kept.has(Number(row.id)));
    const ids = findSummaryRows(rows);
    if (!ids.length) continue;
    const marks = ids.map(() => "?").join(",");
    conn.run(`UPDATE fact SET excluded_at=?, excluded_reason=? WHERE id IN (${marks})`,
      [at, SUMMARY_REASON, ...ids]);
    conn.run(`DELETE FROM issue WHERE state='open' AND fact_id IN (${marks})`, ids);
    changed += ids.length;
  }
  if (changed) {
    // A new hide is news again, even after the owner dismissed an earlier one.
    conn.run("DELETE FROM setting WHERE key=?", [SUMMARY_NOTICE_KEY]);
  }
  return changed;
}

// A holding's class used to be re-derived in SQL from its category and name,
// and read a padded, legacy or folio row differently from holdingClass(). The
// page's answer is stored on the row once and the class totals read it. The
// column is added here for a database written before it existed, and every row
// is refilled with its account, because a fund folio gives its rows one class.
function migrateHoldingClass(conn) {
  const info = conn.exec("PRAGMA table_info(holding)");
  const have = new Set(info.length ? info[0].values.map((v) => v[1]) : []);
  if (!have.has("asset_class")) conn.run("ALTER TABLE holding ADD COLUMN asset_class TEXT");
  const accounts = new Map();
  const accountRows = conn.exec("SELECT id, category, type, subtype, number FROM account");
  for (const [id, category, type, subtype, number] of (accountRows[0]?.values || [])) {
    accounts.set(id, { category, type, subtype, number });
  }
  const rows = conn.exec("SELECT id, asset_id, category, label, security_id FROM holding");
  for (const [id, assetId, category, label, securityId] of (rows[0]?.values || [])) {
    conn.run("UPDATE holding SET asset_class=? WHERE id=?", [
      holdingClass({ category, label, security_id: securityId },
        accounts.get(assetId) || null),
      id,
    ]);
  }
}

// Ordered migrations. `PRAGMA user_version` holds the version of the last step
// applied, so each backfill runs once rather than on every open. A database
// from before the marker reads 0 and runs every step; a new database starts at
// 0 too and runs the same steps, which is harmless because the SCHEMA already
// made the columns and the fills only touch empty or old-shaped rows.
const MIGRATIONS = [
  { version: 1, run: migrateColumns },
  { version: 2, run: migratePan },
  { version: 3, run: migrateExcluded },
  { version: 4, run: migrateHoldingClass },
];

function schemaVersion(conn) {
  const result = conn.exec("PRAGMA user_version");
  return Number(result[0]?.values?.[0]?.[0] || 0);
}

function setSchemaVersion(conn, version) {
  conn.run(`PRAGMA user_version = ${Number(version)}`);
}

async function migrate(conn) {
  let version = schemaVersion(conn);
  let changed = false;
  for (const step of MIGRATIONS) {
    if (version >= step.version) continue;
    await step.run(conn);
    setSchemaVersion(conn, step.version);
    version = step.version;
    changed = true;
  }
  return changed;
}

function idb() {
  return new Promise((res, rej) => {
    const req = indexedDB.open("bankpipe", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("blobs");
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function idbGet(key) {
  const store = await idb();
  return new Promise((res, rej) => {
    const tx = store.transaction("blobs", "readonly").objectStore("blobs").get(key);
    tx.onsuccess = () => res(tx.result || null);
    tx.onerror = () => rej(tx.error);
  });
}

async function idbPut(key, value) {
  const store = await idb();
  return new Promise((res, rej) => {
    const tx = store.transaction("blobs", "readwrite");
    tx.objectStore("blobs").put(value, key);
    tx.oncomplete = () => res(true);
    tx.onerror = () => rej(tx.error);
  });
}

async function idbKeys() {
  const store = await idb();
  return new Promise((res, rej) => {
    const req = store.transaction("blobs", "readonly").objectStore("blobs").getAllKeys();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

async function idbDelete(key) {
  const store = await idb();
  return new Promise((res, rej) => {
    const tx = store.transaction("blobs", "readwrite");
    tx.objectStore("blobs").delete(key);
    tx.oncomplete = () => res(true);
    tx.onerror = () => rej(tx.error);
  });
}

const SNAPSHOT_PREFIX = "snapshot.";
// How many snapshots stay on the device. The limit is a setting because each
// snapshot is the whole database: a dozen of a large ledger is a lot of a
// phone's storage, so four is the default and the rest is the person's choice.
function keepLimit() {
  try {
    return clampKeep(localStorage.getItem(KEEP_KEY));
  } catch { return KEEP_DEFAULT; }
}

// Listeners run after every successful save. They are best-effort: a failing
// listener must never break the write that triggered it.
const saveHooks = new Set();
export function onDbSaved(fn) {
  saveHooks.add(fn);
  return () => saveHooks.delete(fn);
}

// One snapshot write, including the prune. The new key is never a prune
// candidate, and the read after the prune proves it survived a clock rollback.
async function writeSnapshot(label, data) {
  const at = new Date().toISOString();
  const key = `${SNAPSHOT_PREFIX}${at.replace(/[:.]/g, "-")}-${Math.random()
    .toString(36).slice(2, 6)}`;
  await idbPut(key, { at, label: String(label || ""), data });
  const all = await listDbSnapshots();
  for (const old of keysToPruneAfterWrite(all, key, keepLimit())) await idbDelete(old);
  const written = await idbGet(key);
  if (!written || !written.data) {
    throw new Error("the snapshot was not saved on this device");
  }
  return { key, at, bytes: data.byteLength || 0 };
}

export async function snapshotDb(label = "") {
  refuseOnDemo();
  if (!db) await openDb();
  if (!dbPassphrase) throw new Error("unlock the database to save a version");
  await persist();
  const saved = await idbGet(DB_KEY);
  if (!saved) throw new Error("no database on this device");
  return writeSnapshot(label, saved);
}

// Copies the sealed database at rest. It needs no open database and no
// passphrase, so it also covers a real database hidden behind sample data.
// Returns null on a device that has no database yet.
export async function snapshotStoredDb(label = "") {
  const saved = await idbGet(DB_KEY);
  if (!saved) return null;
  return writeSnapshot(label, saved);
}

export async function sealedDbInfo() {
  const saved = await idbGet(DB_KEY);
  return { present: !!saved, bytes: saved?.byteLength || saved?.length || 0 };
}

export async function listDbSnapshots() {
  const keys = await idbKeys();
  const out = [];
  for (const key of keys) {
    if (!String(key).startsWith(SNAPSHOT_PREFIX)) continue;
    const v = await idbGet(key);
    if (!v || !v.data) continue;
    out.push({ key, at: v.at || "", label: v.label || "",
      bytes: v.data.byteLength || v.data.length || 0 });
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

export async function readDbSnapshot(key) {
  const v = await idbGet(key);
  if (!v || !v.data) throw new Error("that snapshot is no longer on this device");
  return { at: v.at || "", label: v.label || "", data: v.data };
}

export async function deleteDbSnapshot(key) {
  if (!String(key).startsWith(SNAPSHOT_PREFIX)) return false;
  // The last local version is the fallback when nothing has been restored or
  // downloaded yet. Deleting it is never worth the click.
  const all = await listDbSnapshots();
  if (all.length <= 1 && all.some((x) => x.key === key)) return false;
  await idbDelete(key);
  return true;
}

// Bulk delete for the settings page: one pass, and the count comes back so the
// caller can say what happened instead of silently shrinking the list. The live
// database lives under a different key and is refused by the prefix guard;
// the newest snapshot is kept when the selection would empty the list.
export async function deleteDbSnapshots(keys = []) {
  const all = await listDbSnapshots();
  const { keys: go, kept } = deletableKeys(all, keys);
  for (const key of go) await idbDelete(key);
  return { removed: go.length, kept };
}

// Store the limit and prune to it at once, so the choice is applied on the same
// screen the person made it.
export async function setSnapshotKeep(value) {
  const keep = clampKeep(value);
  try { localStorage.setItem(KEEP_KEY, String(keep)); } catch {}
  const all = await listDbSnapshots();
  const prune = keysToPrune(all, keep);
  for (const key of prune) await idbDelete(key);
  return { keep, removed: prune.length };
}

export async function restoreDbSnapshot(key) {
  if (!String(key).startsWith(SNAPSHOT_PREFIX)) throw new Error("not a version");
  const snap = await idbGet(key);
  if (!snap || !snap.data) throw new Error("version not found");
  await idbPut(DB_KEY, snap.data);
  lockDb();
  return true;
}

export function makeStore(SQLlib, save) {
  let conn = null;
  const store = {
    async open(bytes) {
      if (conn) return conn;
      conn = bytes ? new SQLlib.Database(new Uint8Array(bytes)) : new SQLlib.Database();
      conn.run(SCHEMA);
      const migrated = await migrate(conn);
      const detected = detectExcluded(conn);
      if (migrated || detected) await store.save();
      return conn;
    },
    raw: () => conn,
    exportBytes: () => (conn ? conn.export() : new Uint8Array()),
    async save() { if (save) await save(store.exportBytes()); },
    // Restore path. The caller has already verified the bytes; this only swaps
    // the connection and persists, so a failed restore leaves the old file in
    // place rather than half written.
    async replaceWith(bytes) {
      const next = new SQLlib.Database(new Uint8Array(bytes));
      next.run(SCHEMA);
      await migrate(next);
      detectExcluded(next);
      if (conn) conn.close();
      conn = next;
      await store.save();
      return conn;
    },
  };
  const all = (sql, params = []) => {
    const res = conn.exec(sql, params);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map((v) => Object.fromEntries(v.map((x, i) => [columns[i], x])));
  };
  store.query = all;
  // The account fields holdingClass() reads, asked once per write instead of
  // once per row. A holding whose account is missing classifies on the row
  // alone, the same way the page reads it with no account.
  const classAccount = (assetId) => all(
    "SELECT category, type, subtype, number FROM account WHERE id=?", [assetId])[0] || null;
  // Rewrite the stored class of every row an account holds. The account's
  // category, subtype and number decide whether it is a fund folio, so a write
  // to any of them changes the class of rows already stored.
  const reclassifyHoldings = (assetId) => {
    const account = classAccount(assetId);
    for (const row of all("SELECT id, category, label, security_id FROM holding"
      + " WHERE asset_id=?", [assetId])) {
      conn.run("UPDATE holding SET asset_class=? WHERE id=?",
        [holdingClass(row, account), row.id]);
    }
  };
  // The bank's printed order is the truth. Runs are placed by their earliest
  // transaction date, so a back-dated second import sits before the run it
  // precedes. Within a run the chain order (chain_seq) is kept; source_row
  // stays the physical line for review messages. Display sorting is separate
  // and unchanged.
  const printedRows = (accountId) => all(
    "SELECT f.id, f.txn_date AS date, f.amount_paise AS amount,"
    + " f.balance_paise AS balance, f.narration, f.source_row, f.chain_seq, f.run_id,"
    + " r.first_date AS run_first_date, 0 AS excluded"
    + " FROM fact f LEFT JOIN (SELECT run_id, MIN(txn_date) AS first_date FROM fact"
    + "   WHERE account_id=? AND (excluded_at IS NULL OR excluded_at='')"
    + "   GROUP BY run_id) r ON r.run_id=f.run_id"
    + " WHERE f.account_id=? AND (f.excluded_at IS NULL OR f.excluded_at='')"
    + " ORDER BY (r.first_date IS NULL), r.first_date, (f.run_id IS NULL),"
    + " f.run_id, COALESCE(f.chain_seq, f.source_row, f.id), f.id", [accountId, accountId]);
  // A day printed newest-first inside an otherwise chronological file is the
  // one case the chain may flip. Everything else stays where the file put it.
  const chainRows = (accountId) => orderForChain(printedRows(accountId)).rows;
  // One derivation for import and Re-check: balance breaks come from the printed
  // chain; the file's own oddities are items. `factIds` limits the oddities to
  // the rows an import just landed without narrowing the chain, which must see
  // the whole account. `replace` clears this account's open items first.
  const syncReviewIssues = (accountId,
    { factIds = null, balanceBreaks = true, replace = false } = {}) => {
    let cleared = 0;
    if (replace) {
      cleared = all("SELECT COUNT(*) AS n FROM issue WHERE account_id=? AND state='open'"
        + " AND kind IN ('balance_break','no_date','out_of_order')", [accountId])[0]?.n || 0;
      conn.run("DELETE FROM issue WHERE account_id=? AND state='open'"
        + " AND kind IN ('balance_break','no_date','out_of_order')", [accountId]);
    }

    const rows = chainRows(accountId);
    const rowAt = new Map(rows.map((row, index) =>
      [row.id, row.source_row || index + 2]));
    const derived = [];
    if (balanceBreaks) {
      reconcileChain(rows).issues.forEach((is) => {
        const rowNo = rowAt.get(is.id);
        derived.push({ factId: is.id, kind: "balance_break",
          detail: `balance ${inrText(is.actual)} expected ${inrText(is.expected)}`
            + (rowNo ? `, row ${rowNo}` : "") });
      });
    }
    const wanted = factIds ? new Set(factIds) : null;
    const inversions = [];
    let previousDate = "";
    rows.forEach((row, index) => {
      const rowNo = row.source_row || index + 2;
      if (!row.date) {
        if (!wanted || wanted.has(row.id)) {
          derived.push({ factId: row.id, kind: "no_date",
            detail: `row ${rowNo} has no date; amount and balance imported as printed` });
        }
        return;
      }
      if (previousDate && row.date < previousDate) {
        inversions.push({ row, index, rowNo, previousDate });
      }
      previousDate = row.date;
    });
    const affected = inversions.filter(({ row }) => !wanted || wanted.has(row.id));
    if (affected.length) {
      if (reorderByChain(rows).verifiedAsPrinted) {
        const rowNos = affected.map(({ rowNo }) => rowNo);
        const from = Math.min(...rowNos), to = Math.max(...rowNos);
        const range = from === to ? `row ${from}` : `rows ${from}-${to}`;
        const n = affected.length;
        const verb = n === 1 ? "prints a date" : "print dates";
        derived.push({ factId: null, kind: "out_of_order",
          detail: `${n} row${n === 1 ? "" : "s"} (${range}) ${verb}`
            + " earlier than the row above; balances chain, so the order is trusted" });
      } else {
        affected.forEach(({ row, rowNo, previousDate: after }) => {
          derived.push({ factId: row.id, kind: "out_of_order",
            detail: `printed after ${after} but dated ${row.date}, row ${rowNo}` });
        });
      }
    }

    // An accepted or ignored decision about the same fact and kind is a real
    // answer; Re-check must not reopen it as a second, open item.
    const held = new Set(all("SELECT fact_id, kind FROM issue WHERE account_id=?"
      + " AND kind IN ('balance_break','no_date','out_of_order')", [accountId])
      .map((r) => `${r.fact_id}:${r.kind}`));
    let added = 0;
    for (const issue of derived) {
      const key = `${issue.factId}:${issue.kind}`;
      if (held.has(key)) continue;
      held.add(key);
      conn.run("INSERT INTO issue(fact_id,account_id,kind,detail) VALUES(?,?,?,?)",
        [issue.factId, accountId, issue.kind, issue.detail]);
      added += 1;
    }
    return { cleared, added,
      breaks: derived.filter((issue) => issue.kind === "balance_break").length };
  };
  store.heldRows = (account) => all(
    "SELECT id, txn_date AS date, amount_paise AS amount, balance_paise AS balance, "
    + "narration FROM fact WHERE account_id=?"
    + " AND (excluded_at IS NULL OR excluded_at='') ORDER BY id", [account]);
  // A manual account has no transactions yet. INSERT OR REPLACE keeps this
  // idempotent: adding the same account twice updates it instead of duplicating.
  store.createAccount = (a) => {
    const type = clean(a.type || a.subtype);
    const subtype = clean(a.subtype || a.type);
    const category = canonicalCategory(a.category, type) || "other";
    conn.run("INSERT OR REPLACE INTO account(id,label,bank,number,holder,city,type,"
      + "category,subtype,value_paise,value_date,notes,principal_paise,rate_bps,"
      + "start_date,maturity_date,interest_paid_paise,meta,ifsc,branch,address,state,currency)"
      + " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [a.id, a.label || a.bank || a.id, a.bank || "", a.number || "",
       a.holder || "", a.city || "", type,
       category, subtype,
       a.value_paise === undefined ? null : a.value_paise,
       a.value_date || "", a.notes || "",
       a.principal_paise === undefined ? null : a.principal_paise,
       a.rate_bps === undefined ? null : a.rate_bps,
       a.start_date || "", a.maturity_date || "",
       a.interest_paid_paise === undefined ? null : a.interest_paid_paise,
       a.meta ? (typeof a.meta === "string" ? a.meta : JSON.stringify(a.meta)) : "",
       a.ifsc || "", a.branch || "", a.address || "", a.state || "",
       a.currency || "INR"]);
    reclassifyHoldings(a.id);
  };
  store.updateAccount = (id, fields) => {
    if (fields) {
      if (fields.category !== undefined) {
        let type = fields.type;
        if (type === undefined) {
          const stored = all("SELECT type FROM account WHERE id=?", [id])[0] || {};
          type = stored.type;
        }
        fields = { ...fields, category: canonicalCategory(fields.category, type) };
      }
      if (fields.type !== undefined) {
        fields = { ...fields, type: clean(fields.type) };
      }
      if (fields.subtype !== undefined) {
        fields = { ...fields, subtype: clean(fields.subtype) };
      }
    }
    const allowed = ["label", "bank", "number", "holder", "city", "type", "category",
      "subtype", "value_paise", "value_date", "notes", "principal_paise", "rate_bps",
      "start_date", "maturity_date", "interest_paid_paise", "meta", "ifsc", "branch",
      "address", "state", "currency", "bo_id", "dp_id", "client_id"];
    // The number is what a person edits; the BO ID is what the depository says.
    // A BO ID re-derives the parts, but only for a depository account: a bank's
    // 16-digit number only has the same shape. An explicit empty number clears
    // them, since no number is left to identify. A client code is only a label,
    // so it must not erase the depository parts.
    if (fields && fields.number !== undefined) {
      const idn = boId(fields.number);
      if (idn.kind === "bo") {
        const stored = all("SELECT category, type FROM account WHERE id=?", [id])[0] || {};
        const category = fields.category === undefined
          ? stored.category : fields.category;
        const type = fields.type === undefined ? stored.type : fields.type;
        if (["demat", "bonds"].includes(categoryOf({ category, type }))) {
          fields = { ...fields, bo_id: idn.boId, dp_id: idn.dpId,
            client_id: idn.clientId };
        }
      } else if (idn.kind === "empty") {
        fields = { ...fields, bo_id: "", dp_id: "", client_id: "" };
      }
    }
    const keys = Object.keys(fields || {}).filter((k) => allowed.includes(k));
    if (!keys.length) return false;
    conn.run(`UPDATE account SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`,
      [...keys.map((k) => fields[k]), id]);
    // These four decide the account's fund-folio reading, and with it the class
    // of every row it holds, so the rows follow the account in the same write.
    if (keys.some((k) => ["category", "type", "subtype", "number"].includes(k))) {
      reclassifyHoldings(id);
    }
    return true;
  };
  // Holdings are a snapshot, not a ledger: a fresh import replaces the set for
  // that asset. Re-importing the same file therefore cannot duplicate lots.
  store.replaceHoldings = (assetId, rows, asOf, opts = {}) => {
    const incoming = rows || [];
    const account = classAccount(assetId);
    const caller = String(opts.caller || "unspecified caller");
    // Lots added by hand are not in any report, so a sync must not delete them.
    // A write set may replace one only when it names it: by id, or by carrying
    // the same transaction key. Anything else fails closed before a delete.
    const manual = all("SELECT id, security_id, txn_key, disposed_at FROM holding"
      + " WHERE asset_id=? AND source='manual'", [assetId]);
    const manualByIsin = new Map();
    for (const row of manual) {
      // A disposal is history. A report that names the ISIN again is a new
      // position beside it, not a replacement of the sold row.
      if (row.disposed_at) continue;
      const isin = String(row.security_id || "").toUpperCase();
      if (!isin) continue;
      const list = manualByIsin.get(isin) || [];
      list.push(row);
      manualByIsin.set(isin, list);
    }
    // A write may carry more than one row for an ISIN: a hand-entered row it
    // continues, and a report lot kept beside it. The consent rule is that the
    // hand-entered row must be named somewhere in the write, not that every
    // row for its ISIN names it.
    for (const [isin, candidates] of manualByIsin) {
      const rowsForIsin = incoming.filter((row) => !row.disposed_at
        && String(row.security_id || "").toUpperCase() === isin);
      // A write that does not name the ISIN keeps the hand-entered row. Only a
      // write that names the ISIN must also name the row it replaces.
      if (!rowsForIsin.length) continue;
      const named = rowsForIsin.some((row) => candidates.some((prior) =>
        (row.supersedes_id && Number(row.supersedes_id) === Number(prior.id))
        || (row.id && Number(row.id) === Number(prior.id))
        || (row.txn_key && prior.txn_key
          && String(row.txn_key) === String(prior.txn_key))));
      if (!named) {
        throw new Error(`A file row for ${isin} would replace a hand-entered `
          + `holding without consent (${caller}).`);
      }
    }
    const manualById = new Map(manual.map((row) => [Number(row.id), row]));
    const manualByKey = new Map(manual.filter((row) => row.txn_key)
      .map((row) => [String(row.txn_key), row]));
    // A re-import must not reset the rating a lot was bought at, or a downgrade
    // would vanish on the next sync. Keep the baseline by ISIN.
    const priorRating = new Map(all("SELECT security_id, rating_at_purchase FROM holding"
      + " WHERE asset_id=?", [assetId]).map((r) => [String(r.security_id || "").toUpperCase(),
        r.rating_at_purchase || ""]));
    // A report that does not carry a term does not erase one. Terms and their
    // provenance follow the ISIN from the row already held into the new row.
    const priorTerms = new Map(all("SELECT security_id, coupon_pct, coupon_source,"
      + " coupon_as_of, maturity, maturity_source, maturity_as_of, face_paise,"
      + " face_source, face_as_of FROM holding WHERE asset_id=? AND security_id IS NOT NULL"
      + " AND security_id<>''", [assetId])
      .map((r) => [String(r.security_id).toUpperCase(), r]));
    const carryTerm = (row, prior, key, sourceKey, asOfKey) => {
      const value = row[key];
      const empty = value === null || value === undefined || value === "";
      if (!empty) {
        if ((row[sourceKey] === null || row[sourceKey] === undefined || row[sourceKey] === "")
          && prior && String(prior[key]) === String(value)) {
          return { ...row, [sourceKey]: prior[sourceKey] || "",
            [asOfKey]: prior[asOfKey] || "" };
        }
        return row;
      }
      if (!prior) return row;
      return { ...row, [key]: prior[key], [sourceKey]: prior[sourceKey] || "",
        [asOfKey]: prior[asOfKey] || "" };
    };
    const supersededIds = new Set(incoming
      .map((row) => Number(row.supersedes_id))
      .filter(Boolean));
    // A row carrying a manual row's id or transaction key continues it; the
    // INSERT OR REPLACE below would replace it by that unique key, and the
    // delete makes the intent explicit. Only an explicit supersede or a
    // continuation reaches this list.
    const incomingKeys = new Set(incoming.map((row) => String(row.txn_key || ""))
      .filter(Boolean));
    const superseded = manual.filter((m) => supersededIds.has(Number(m.id))
      || incoming.some((row) => Number(row.id) === Number(m.id))
      || (m.txn_key && incomingKeys.has(String(m.txn_key))));
    for (const m of superseded) conn.run("DELETE FROM holding WHERE id=?", [m.id]);
    conn.run("DELETE FROM holding WHERE asset_id=? AND (source IS NULL OR source<>'manual')",
      [assetId]);
    let inserted = 0;
    for (const raw of rows || []) {
      const prior = priorTerms.get(String(raw.security_id || "").toUpperCase()) || null;
      const priorManual = (raw.supersedes_id
        && manualById.get(Number(raw.supersedes_id)))
        || (raw.txn_key && manualByKey.get(String(raw.txn_key)))
        || (raw.id && manualById.get(Number(raw.id)));
      let r = {
        ...raw,
        // A row that names a hand-entered row is its continuation. The source
        // never drifts to report just because the caller left it out.
        source: priorManual ? "manual" : raw.source,
        coupon_pct: raw.coupon_pct ?? raw.couponPct ?? null,
        coupon_source: raw.coupon_source ?? raw.couponSource ?? "",
        coupon_as_of: raw.coupon_as_of ?? raw.couponAsOf ?? "",
        maturity: raw.maturity || raw.maturity_date || "",
        maturity_source: raw.maturity_source ?? raw.maturitySource ?? "",
        maturity_as_of: raw.maturity_as_of ?? raw.maturityAsOf ?? "",
        face_source: raw.face_source ?? raw.faceSource ?? "",
        face_as_of: raw.face_as_of ?? raw.faceAsOf ?? "",
      };
      for (const [key, sourceKey, asOfKey] of [
        ["coupon_pct", "coupon_source", "coupon_as_of"],
        ["maturity", "maturity_source", "maturity_as_of"],
        ["face_paise", "face_source", "face_as_of"],
      ]) {
        r = carryTerm(r, prior, key, sourceKey, asOfKey);
      }
      const key = r.txn_key || [assetId, r.security_id, r.label, r.category, r.rating,
        r.frequency, r.yield_bps, r.payout_paise, r.quantity, r.cost_paise, r.value_paise,
        r.source_row].join("|");
      conn.run("INSERT OR REPLACE INTO holding(asset_id,security_id,label,issuer,category,"
        + "rating,frequency,yield_bps,payout_paise,quantity,cost_paise,value_paise,face_paise,purchase_date,"
        + "interest_date,rating_at_purchase,future_interest_paise,"
        + "future_principal_paise,principal_dates,redemption_dates,value_source,returned_paise,"
        + "returned_at,returned_record_date,returned_source,disposed_at,disposed_quantity,"
        + "disposed_type,disposed_source,disposed_reason,disposed_cost_paise,"
        + "coupon_pct,coupon_source,coupon_as_of,maturity,maturity_source,maturity_as_of,"
        + "face_source,face_as_of,asset_class,"
        + "source_row,as_of,adopted_at,txn_key,source) VALUES("
        + Array(45).fill("?").join(",") + ")",
        [assetId, r.security_id || "", r.label || "", r.issuer || "", r.category || "",
         r.rating || "", r.frequency || "",
         r.yield_bps === undefined ? null : r.yield_bps,
         r.payout_paise === undefined ? null : r.payout_paise,
         r.quantity === undefined ? null : r.quantity,
         r.cost_paise === undefined ? null : r.cost_paise,
         r.value_paise === undefined ? null : r.value_paise,
         r.face_paise === undefined ? null : r.face_paise,
         r.purchase_date || "", r.interest_date || "",
         r.rating_at_purchase
           || priorRating.get(String(r.security_id || "").toUpperCase()) || r.rating || "",
         r.future_interest_paise ?? null, r.future_principal_paise ?? null,
         r.principal_dates || "", r.redemption_dates || "", r.value_source || "",
         r.returned_paise ?? null,
         r.returned_at || "", r.returned_record_date || "", r.returned_source || "",
         r.disposed_at || "", r.disposed_quantity ?? null, r.disposed_type || "",
         r.disposed_source || "", r.disposed_reason || "", r.disposed_cost_paise ?? null,
         r.coupon_pct ?? r.couponPct ?? null,
         r.coupon_source ?? r.couponSource ?? "",
         r.coupon_as_of ?? r.couponAsOf ?? "",
         r.maturity || r.maturity_date || "",
         r.maturity_source ?? r.maturitySource ?? "",
         r.maturity_as_of ?? r.maturityAsOf ?? "",
         r.face_source ?? r.faceSource ?? "", r.face_as_of ?? r.faceAsOf ?? "",
         holdingClass(r, account),
         r.source_row || 0,
         // A flow row never borrows the report's date as a custody date.
         r.no_snapshot_date ? "" : (r.as_of || asOf || ""),
         r.adopted_at || r.adoptedAt || "",
         key, r.source || "report"]);
      inserted++;
    }
    return { inserted, manualKept: manual.length - superseded.length,
      manualSuperseded: superseded.length };
  };
  // Dry run: what would an import add, correct, and what is already held? No writes.
  // The merged check: the account's held rows plus this file, through the same
  // planner importRows runs. Nothing is written. `breaks` is the count the
  // import will report; `breakRows` carries the day-level detail for the
  // preview. `closing` is the file's printed closing balance, when it has one.
  store.previewImport = (account, rows, opts = {}) => {
    const usable = (rows || []).filter((r) => r.date || r.amount !== null);
    const plan = planMergedImport({ held: printedRows(account), incoming: usable,
      today: opts.today, closing: opts.closing });
    return {
      inserted: plan.insert.filter(Boolean).length,
      duplicates: plan.duplicates,
      corrected: plan.corrected,
      breaks: plan.breaks.length,
      breakRows: plan.breaks,
      insert: plan.insert,
      merged: plan.merged,
      noDate: plan.noDate,
      outOfOrder: plan.outOfOrder,
      closing: plan.closing,
    };
  };
  store.searchFacts = (opts = {}) => {
    const f = factFilter(opts);
    if (!opts.includeExcluded) {
      f.clauses.push("(f.excluded_at IS NULL OR f.excluded_at='')");
    }
    let where = f.clauses.length ? " WHERE " + f.clauses.join(" AND ") : "";
    const params = f.params.slice();
    if (opts.account) {
      where = (where ? where + " AND" : " WHERE") + " f.account_id=?";
      params.push(opts.account);
    }
    const { limit, offset } = pageOf(opts);
    const order = factOrder(opts);
    const rows = all(
      "SELECT f.id, f.txn_date AS date, f.account_id AS account,"
      + " COALESCE(a.label, a.bank, f.account_id) AS account_label,"
      + " COALESCE(a.currency, 'INR') AS account_currency,"
      + " f.narration AS description, f.amount_paise AS amount, f.balance_paise AS balance"
      + " FROM fact f LEFT JOIN account a ON a.id=f.account_id" + where
      + ` ORDER BY ${order.col} ${order.dir}, f.id ${order.dir} LIMIT ? OFFSET ?`,
      [...params, limit, offset]);
    const totals = all(
      "SELECT COUNT(*) n, SUM(CASE WHEN f.amount_paise>0 THEN f.amount_paise ELSE 0 END) inn,"
      + " SUM(CASE WHEN f.amount_paise<0 THEN -f.amount_paise ELSE 0 END) out"
      + " FROM fact f" + where, params)[0] || {};
    return { rows, totals, limit, offset };
  };
  // Every id matching the same filters as searchFacts, with no page limit.
  // The account page's header checkbox means "select every matching row", not
  // just the rows currently rendered, so it needs the full id list.
  store.factIds = (opts = {}) => {
    const f = factFilter(opts);
    if (!opts.includeExcluded) {
      f.clauses.push("(f.excluded_at IS NULL OR f.excluded_at='')");
    }
    let where = f.clauses.length ? " WHERE " + f.clauses.join(" AND ") : "";
    const params = f.params.slice();
    if (opts.account) {
      where = (where ? where + " AND" : " WHERE") + " f.account_id=?";
      params.push(opts.account);
    }
    return all("SELECT f.id FROM fact f" + where + " ORDER BY f.id", params)
      .map((r) => r.id);
  };
  store.appAudit = () => {
    const accounts = all(
      "SELECT f.account_id, COALESCE(a.category,'bank') AS category, COUNT(*) AS n,"
      + " SUM(CASE WHEN f.amount_paise>0 THEN f.amount_paise ELSE 0 END) AS credits,"
      + " SUM(CASE WHEN f.amount_paise<0 THEN -f.amount_paise ELSE 0 END) AS debits,"
      + " MIN(f.txn_date) AS first_date, MAX(f.txn_date) AS last_date,"
      + " SUM(CASE WHEN f.txn_date IS NULL OR f.txn_date='' THEN 1 ELSE 0 END) AS missing_date,"
      + " SUM(CASE WHEN f.amount_paise IS NULL THEN 1 ELSE 0 END) AS missing_amount,"
      + " SUM(CASE WHEN f.balance_paise IS NULL THEN 1 ELSE 0 END) AS missing_balance,"
      + " (SELECT b.balance_paise - b.amount_paise FROM fact b"
      + "  WHERE b.account_id=f.account_id AND b.balance_paise IS NOT NULL"
      + "  AND (b.excluded_at IS NULL OR b.excluded_at='')"
      + "  ORDER BY b.txn_date ASC, b.id ASC LIMIT 1) AS opening,"
      + " (SELECT b.balance_paise FROM fact b WHERE b.account_id=f.account_id"
      + "  AND b.balance_paise IS NOT NULL AND (b.excluded_at IS NULL OR b.excluded_at='')"
      + "  ORDER BY b.txn_date DESC, b.id DESC LIMIT 1) AS closing"
      + " FROM fact f LEFT JOIN account a ON a.id=f.account_id"
      + " WHERE (f.excluded_at IS NULL OR f.excluded_at='')"
      + " GROUP BY f.account_id ORDER BY f.account_id");
    const issues = new Map(all("SELECT account_id, COUNT(*) AS n FROM issue"
      + " WHERE state='open' AND kind='balance_break' GROUP BY account_id")
      .map((r) => [r.account_id, r.n]));
    const review = new Map(all("SELECT account_id, COUNT(*) AS n FROM issue"
      + " WHERE state='open' GROUP BY account_id").map((r) => [r.account_id, r.n]));
    for (const a of accounts) {
      a.breaks = issues.get(a.account_id) || 0;
      a.items = review.get(a.account_id) || 0;
    }
    const holdings = all("SELECT COUNT(*) AS lots, COUNT(DISTINCT asset_id) AS assets,"
      + " SUM(cost_paise) AS cost, SUM(value_paise) AS value,"
      + " SUM(CASE WHEN value_paise IS NULL THEN 1 ELSE 0 END) AS missing_value"
      + " FROM holding")[0] || {};
    const register = all("SELECT COUNT(*) AS assets, SUM(value_paise) AS value"
      + " FROM account WHERE id LIKE 'register-%'")[0] || {};
    const other = all("SELECT COUNT(*) AS n FROM account WHERE category='other'"
      + " AND id NOT LIKE 'register-%'")[0] || { n: 0 };
    const facts = all("SELECT COUNT(*) AS n,"
      + " SUM(CASE WHEN amount_paise>0 THEN amount_paise ELSE 0 END) AS credits,"
      + " SUM(CASE WHEN amount_paise<0 THEN -amount_paise ELSE 0 END) AS debits"
      + " FROM fact WHERE (excluded_at IS NULL OR excluded_at='')")[0] || {};
    return { accounts, holdings, register, other, facts };
  };
  store.validation = () => {
    const audit = store.appAudit();
    const labels = new Map(all("SELECT id, label, bank, number FROM account")
      .map((a) => [a.id, a]));
    for (const a of audit.accounts) {
      const meta = labels.get(a.account_id) || {};
      a.label = meta.label || meta.bank || a.account_id;
      a.number = meta.number || "";
      const net = (a.credits || 0) - (a.debits || 0);
      a.delta = a.opening === null || a.opening === undefined
        || a.closing === null || a.closing === undefined
        ? null : a.closing - a.opening - net;
    }
    const today = todayIso();
    const one = (sql, params = []) => all(sql, params)[0] || {};
    const importRun = one("SELECT MAX(started_at) AS last_at,"
      + " SUM(rows_read) AS rows_read, SUM(rows_kept) AS rows_kept FROM import_run");
    const duplicates = one("SELECT COUNT(*) AS n FROM (SELECT txn_key FROM fact"
      + " WHERE (excluded_at IS NULL OR excluded_at='')"
      + " GROUP BY txn_key HAVING COUNT(*) > 1)")?.n || 0;
    const zeroAmounts = one("SELECT COUNT(*) AS n FROM fact"
      + " WHERE (excluded_at IS NULL OR excluded_at='') AND amount_paise = 0")?.n || 0;
    const futureDates = one("SELECT COUNT(*) AS n FROM fact"
      + " WHERE (excluded_at IS NULL OR excluded_at='') AND txn_date > ?", [today])?.n || 0;
    const range = one("SELECT MIN(txn_date) AS first_date, MAX(txn_date) AS last_date"
      + " FROM fact WHERE (excluded_at IS NULL OR excluded_at='')");
    const register = all("SELECT category, COUNT(*) AS n,"
      + " SUM(CASE WHEN principal_paise IS NULL THEN 1 ELSE 0 END) AS no_principal,"
      + " SUM(CASE WHEN maturity_date IS NULL OR maturity_date='' THEN 1 ELSE 0 END) AS no_maturity,"
      + " SUM(CASE WHEN number IS NULL OR number='' THEN 1 ELSE 0 END) AS no_number,"
      + " SUM(CASE WHEN rate_bps IS NULL THEN 1 ELSE 0 END) AS no_rate"
      + " FROM account WHERE id LIKE 'register-%' GROUP BY category");
    const regRequired = all("SELECT COUNT(*) AS n,"
      + " SUM(CASE WHEN principal_paise IS NULL AND category IN ('fd','bonds') THEN 1 ELSE 0 END) AS no_principal,"
      + " SUM(CASE WHEN (maturity_date IS NULL OR maturity_date='') AND category IN ('fd','insurance','bonds') THEN 1 ELSE 0 END) AS no_maturity"
      + " FROM account WHERE id LIKE 'register-%'")[0] || {};
    const totals = {
      facts: audit.facts?.n || 0,
      credits: audit.facts?.credits || 0,
      debits: audit.facts?.debits || 0,
      accounts: (audit.accounts || []).length,
      holdings_lots: audit.holdings?.lots || 0,
      holdings_assets: audit.holdings?.assets || 0,
      register_assets: audit.register?.assets || 0,
      other_assets: audit.other?.n || 0,
      ...range,
    };
    return { generated: new Date().toISOString(), today,
      totals,
      duplicates, zero_amounts: zeroAmounts, future_dates: futureDates,
      accounts: audit.accounts, holdings: audit.holdings, register,
      register_required: regRequired, import: importRun };
  };
  store.auditAccounts = () => all(
    "SELECT f.account_id, COUNT(*) n,"
    + " SUM(CASE WHEN f.amount_paise>0 THEN f.amount_paise ELSE 0 END) credits,"
    + " SUM(CASE WHEN f.amount_paise<0 THEN -f.amount_paise ELSE 0 END) debits,"
    + " MIN(f.txn_date) first_date, MAX(f.txn_date) last_date,"
    + " (SELECT b.balance_paise - b.amount_paise FROM fact b"
    + "  WHERE b.account_id=f.account_id AND b.balance_paise IS NOT NULL"
    + "  AND (b.excluded_at IS NULL OR b.excluded_at='')"
    + "  ORDER BY b.txn_date ASC, b.id ASC LIMIT 1) opening,"
    + " (SELECT b.balance_paise FROM fact b WHERE b.account_id=f.account_id"
    + "  AND b.balance_paise IS NOT NULL AND (b.excluded_at IS NULL OR b.excluded_at='')"
    + "  ORDER BY b.txn_date DESC, b.id DESC LIMIT 1) closing"
    + " FROM fact f WHERE (f.excluded_at IS NULL OR f.excluded_at='')"
    + " GROUP BY f.account_id ORDER BY f.account_id");
  store.listIssues = () => all(
    "SELECT i.id, i.kind, i.detail, i.state, i.account_id, i.fact_id,"
    + " a.label AS account, f.txn_date AS date, f.amount_paise AS amount,"
    + " f.balance_paise AS balance"
    + " FROM issue i LEFT JOIN fact f ON f.id=i.fact_id"
    + " LEFT JOIN account a ON a.id=i.account_id"
    + " WHERE i.state='open' ORDER BY f.txn_date DESC, i.id DESC");
  store.listIgnoredIssues = () => all(
    "SELECT i.id, i.kind, i.detail, i.state, i.account_id, i.fact_id,"
    + " a.label AS account, f.txn_date AS date, f.amount_paise AS amount,"
    + " f.balance_paise AS balance"
    + " FROM issue i LEFT JOIN fact f ON f.id=i.fact_id"
    + " LEFT JOIN account a ON a.id=i.account_id"
    + " WHERE i.state='ignored' ORDER BY f.txn_date DESC, i.id DESC");
  // The rows hidden by the summary detector. They stay in the database, so
  // Undo is a column write rather than a restore.
  store.excludedFacts = (reason = "") => all(
    "SELECT f.id, f.txn_date AS date, f.amount_paise AS amount,"
    + " f.balance_paise AS balance, f.excluded_at, f.excluded_reason AS reason,"
    + " f.account_id AS account,"
    + " COALESCE(a.label, a.bank, f.account_id) AS account_label"
    + " FROM fact f LEFT JOIN account a ON a.id=f.account_id"
    + " WHERE f.excluded_at IS NOT NULL AND f.excluded_at<>''"
    + (reason ? " AND f.excluded_reason=?" : "")
    + " ORDER BY f.txn_date DESC, f.id DESC", reason ? [reason] : []);
  store.includeFacts = (ids = []) => {
    if (!ids.length) return 0;
    const marks = ids.map(() => "?").join(",");
    conn.run(`UPDATE fact SET excluded_at=NULL, excluded_reason=NULL`
      + ` WHERE id IN (${marks})`, ids);
    const changed = all("SELECT changes() AS n")[0]?.n || 0;
    // Remember the owner's choice. The detector runs on every open, and a row
    // the owner put back must not be hidden again.
    const kept = keptSummaryIds(conn);
    for (const id of ids) kept.add(Number(id));
    conn.run("INSERT OR REPLACE INTO setting(key,value) VALUES(?,?)",
      [SUMMARY_KEPT_KEY, JSON.stringify([...kept])]);
    return changed;
  };
  store.excludeFacts = (ids = [], reason = SUMMARY_REASON) => {
    if (!ids.length) return 0;
    const marks = ids.map(() => "?").join(",");
    conn.run(`UPDATE fact SET excluded_at=?, excluded_reason=?`
      + ` WHERE id IN (${marks})`, [new Date().toISOString(), reason, ...ids]);
    const changed = all("SELECT changes() AS n")[0]?.n || 0;
    conn.run(`DELETE FROM issue WHERE state='open' AND fact_id IN (${marks})`, ids);
    return changed;
  };
  store.resolveIssue = (id, state) => {
    conn.run("UPDATE issue SET state=? WHERE id=?", [state, id]);
  };
  store.resolveIssueIds = (ids, state) => {
    if (!ids || !ids.length) return 0;
    const marks = ids.map(() => "?").join(",");
    conn.run(`UPDATE issue SET state=? WHERE id IN (${marks})`, [state, ...ids]);
    return all("SELECT changes() AS n")[0]?.n || 0;
  };
  store.resolveAllIssues = (state) => {
    conn.run("UPDATE issue SET state=? WHERE state='open'", [state]);
  };
  store.listHoldings = (assetId) => all(
    "SELECT id, security_id, label, issuer, category, rating, rating_at_purchase, frequency,"
    + " yield_bps, payout_paise, quantity, cost_paise, value_paise, face_paise, purchase_date,"
    + " interest_date, future_interest_paise, future_principal_paise, principal_dates,"
    + " returned_paise, returned_at, returned_record_date, returned_source,"
    + " disposed_at, disposed_quantity, disposed_type, disposed_source, disposed_reason,"
    + " disposed_cost_paise, txn_key,"
    + " as_of, value_source, redemption_dates,"
    + " coupon_pct, coupon_source, coupon_as_of,"
    + " maturity, maturity_source, maturity_as_of,"
    + " face_source, face_as_of,"
    + " source_row, adopted_at, source FROM holding WHERE asset_id=? ORDER BY label", [assetId]);
  // The columns a holding write may set, in insert order. An update writes only
  // the ones the caller names: a column absent from the object keeps its stored
  // value, so an edit form with no control for a field cannot wipe it. A caller
  // that means to clear a field says so with null or "".
  const HOLDING_WRITE = ["security_id", "label", "issuer", "category", "rating",
    "frequency", "yield_bps", "payout_paise", "quantity", "cost_paise", "value_paise",
    "face_paise", "purchase_date", "interest_date", "rating_at_purchase",
    "future_interest_paise", "future_principal_paise", "principal_dates",
    "redemption_dates", "value_source", "as_of", "returned_paise", "returned_at",
    "returned_record_date", "returned_source",
    "coupon_pct", "coupon_source", "coupon_as_of",
    "maturity", "maturity_source", "maturity_as_of",
    "face_source", "face_as_of", "adopted_at"];
  const HOLDING_NUMBERS = new Set(["yield_bps", "payout_paise", "quantity",
    "cost_paise", "value_paise", "face_paise", "future_interest_paise",
    "future_principal_paise", "returned_paise", "coupon_pct"]);
  const holdingValue = (key, value) =>
    HOLDING_NUMBERS.has(key) ? (value ?? null) : (value || "");
  store.upsertHolding = (assetId, h) => {
    const account = classAccount(assetId);
    // The rating at purchase is what a later upgrade or downgrade is measured
    // against, so an edit keeps the stored one and a new lot starts at today's.
    const baseline = () => {
      if (h.rating_at_purchase !== undefined) return h.rating_at_purchase;
      const prior = h.id
        ? all("SELECT rating_at_purchase FROM holding WHERE id=?", [h.id])[0] : null;
      return String(prior?.rating_at_purchase || "").trim() || String(h.rating || "").trim();
    };
    if (h.id) {
      const writes = {};
      for (const key of HOLDING_WRITE) {
        if (h[key] !== undefined) writes[key] = h[key];
      }
      // A row with no baseline is measured against the rating it carries now,
      // the same fallback an insert uses. This column is never left orphaned.
      if (writes.rating_at_purchase === undefined) writes.rating_at_purchase = baseline();
      // An edit names only the fields it changes, so the class follows the row
      // the write leaves behind rather than the part of it named here.
      const stored = all("SELECT category, label, security_id FROM holding WHERE id=?",
        [h.id])[0] || {};
      writes.asset_class = holdingClass({ ...stored, ...writes }, account);
      const keys = Object.keys(writes);
      conn.run(`UPDATE holding SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`,
        [...keys.map((k) => holdingValue(k, writes[k])), h.id]);
      return h.id;
    }
    const key = ["manual", assetId, Date.now(), Math.random().toString(36).slice(2)].join("|");
    const values = HOLDING_WRITE.map((k) => {
      if (k === "category") return h.category || "bond";
      if (k === "rating_at_purchase") return baseline();
      return holdingValue(k, h[k]);
    });
    conn.run("INSERT INTO holding(asset_id," + HOLDING_WRITE.join(",")
      + ",asset_class,source_row,txn_key,source) VALUES("
      + Array(HOLDING_WRITE.length + 5).fill("?").join(",") + ")",
      [assetId, ...values, holdingClass({ ...h, category: h.category || "bond" }, account),
        0, key, "manual"]);
    return all("SELECT last_insert_rowid() AS id")[0].id;
  };
  // The same transaction can arrive twice from two sources (a workbook and the
  // bank's own export) with different running balances. Date, amount and
  // narration identify it; the extra copies are safe to drop.
  store.duplicateFacts = (accountId) => duplicateIds(all(
    "SELECT id, txn_date AS date, amount_paise AS amount, balance_paise AS balance,"
    + " narration FROM fact WHERE account_id=?"
    + " AND (excluded_at IS NULL OR excluded_at='') ORDER BY id", [accountId]));
  // Live check: which rows do not follow from the row above them, in the order
  // the bank printed them.
  store.balanceBreaks = (accountId) => reconcileChain(chainRows(accountId)).issues;
  // A run stored before the importer read the file's direction has its chain in
  // printed (newest-first) order. When that order does not reconcile but its
  // reverse does, flip the run's chain_seq. A run that already reconciles, or
  // whose reverse still leaves a break, is left alone for the existing issues.
  const repairChainOrder = (accountId) => {
    const runs = all("SELECT DISTINCT run_id FROM fact WHERE account_id=?"
      + " AND run_id IS NOT NULL AND (excluded_at IS NULL OR excluded_at='')"
      + " ORDER BY run_id", [accountId]).map((r) => r.run_id);
    let repaired = 0;
    for (const runId of runs) {
      const rows = all("SELECT id, txn_date AS date, amount_paise AS amount,"
        + " balance_paise AS balance FROM fact WHERE account_id=? AND run_id=?"
        + " AND (excluded_at IS NULL OR excluded_at='')"
        + " ORDER BY COALESCE(chain_seq, source_row, id), id", [accountId, runId]);
      if (rows.length < 2) continue;
      if (reconcileChain(rows).issues.length === 0) continue;
      const reversed = rows.slice().reverse();
      if (reconcileChain(reversed).issues.length !== 0) continue;
      reversed.forEach((row, i) => conn.run("UPDATE fact SET chain_seq=? WHERE id=?",
        [i + 1, row.id]));
      repaired += 1;
    }
    return repaired;
  };
  // Clear this account's stale open items and derive all three kinds again from
  // the rows already held. Accepted/ignored decisions and other kinds stay.
  store.recheckAccount = (accountId) => {
    repairChainOrder(accountId);
    const { cleared, added } = syncReviewIssues(accountId, { replace: true });
    return { cleared, added };
  };
  // One pass for the whole ledger: the same Re-check, once per account that
  // actually holds rows. A bare asset has nothing to derive from, so it is
  // skipped rather than counted as clean. The wrapper below saves once.
  store.recheckAll = () => {
    const accounts = all("SELECT DISTINCT account_id AS id FROM fact"
      + " WHERE account_id IS NOT NULL ORDER BY account_id").map((r) => r.id);
    let cleared = 0;
    let added = 0;
    for (const accountId of accounts) {
      repairChainOrder(accountId);
      const res = syncReviewIssues(accountId, { replace: true });
      cleared += res.cleared;
      added += res.added;
    }
    return { accounts: accounts.length, cleared, added };
  };
  // A statement exported newest-first puts a day's rows in reverse. The importer
  // reads the direction now, but rows imported before that stay reversed; this
  // rewrites one day in the order its own balances show. It refuses when
  // reversing does not settle the chain, so a real error is never hidden.
  store.reorderDay = (accountId, date) => {
    const rows = all("SELECT id, txn_date, amount_paise, balance_paise, narration, ref,"
      + " source_row, chain_seq, txn_key, run_id FROM fact WHERE account_id=? AND txn_date=?"
      + " AND (excluded_at IS NULL OR excluded_at='')"
      + " ORDER BY COALESCE(chain_seq, source_row, id), id", [accountId, date]);
    if (rows.length < 2) return { fixed: false, reason: "only one row on this day" };
    const before = all("SELECT balance_paise FROM fact WHERE account_id=? AND txn_date<?"
      + " AND (excluded_at IS NULL OR excluded_at='')"
      + " ORDER BY txn_date DESC, id DESC LIMIT 1", [accountId, date]);
    const previous = before.length ? before[0].balance_paise : null;
    const chains = (list) => {
      let bal = previous;
      for (const r of list) {
        if (r.amount_paise === null || r.balance_paise === null) continue;
        if (bal !== null && r.balance_paise !== bal + r.amount_paise) return false;
        bal = r.balance_paise;
      }
      return true;
    };
    if (chains(rows)) return { fixed: false, reason: "the day already chains" };
    const reversed = rows.slice().reverse();
    if (!chains(reversed)) {
      return { fixed: false, reason: "reversing does not settle this day; a row's balance is wrong" };
    }
    // The chain reads chain_seq, so the day's rows swap the sequence slots they
    // already hold; the inserted ids are fresh and do not decide the order.
    const slots = rows.map((r) => r.chain_seq ?? r.source_row ?? r.id).sort((a, b) => a - b);
    for (const r of rows) conn.run("DELETE FROM fact WHERE id=?", [r.id]);
    reversed.forEach((r, i) => {
      conn.run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,narration,ref,"
        + " source_row,chain_seq,txn_key,run_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [accountId, r.txn_date, r.amount_paise, r.balance_paise, r.narration, r.ref,
         r.source_row, slots[i], r.txn_key, r.run_id]);
    });
    return { fixed: true, rows: reversed.length };
  };
  store.duplicateGroups = (accountId) => {
    const rows = all("SELECT id, txn_date, amount_paise, balance_paise, narration"
      + " FROM fact WHERE account_id=? AND (excluded_at IS NULL OR excluded_at='')"
      + " ORDER BY id", [accountId]);
    const groups = new Map();
    for (const r of rows) {
      const key = [r.txn_date || "", r.amount_paise, normNarration(r.narration)].join("|");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    return [...groups.values()].filter((g) => g.length > 1).map((g) => {
      // Same balance: the same event recorded twice. Different balances: a run
      // of real transactions (three ATM withdrawals of ₹3,500, say).
      const exact = g.every((r) => r.balance_paise === g[0].balance_paise);
      return { date: g[0].txn_date || "", description: g[0].narration || "",
        amount: g[0].amount_paise, rows: g, exact,
        keep: exact ? g[0] : null, drop: exact ? g.slice(1) : [] };
    });
  };
  store.mergeDuplicateFacts = (accountId) => {
    const drop = store.duplicateFacts(accountId);
    for (const id of drop) conn.run("DELETE FROM fact WHERE id=?", [id]);
    return drop.length;
  };
  // A row can be corrected from the ledger: the statement was misread, or a
  // balance was typed wrong. The chain is re-checked on the next render.
  store.updateFact = (id, fields) => {
    const keys = Object.keys(fields || {}).filter((k) =>
      ["txn_date", "narration", "amount_paise", "balance_paise"].includes(k));
    if (!keys.length) return false;
    conn.run(`UPDATE fact SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`,
      [...keys.map((k) => fields[k]), id]);
    return true;
  };
  store.deleteFact = (id) => {
    conn.run("DELETE FROM issue WHERE fact_id=?", [id]);
    conn.run("DELETE FROM fact WHERE id=?", [id]);
    return true;
  };
  // Deleting a selection, or every row in an account. The account itself stays.
  // Review items that pointed at the deleted rows go with them; otherwise the
  // next import adds a second copy of the same break.
  store.deleteFacts = (ids) => {
    let n = 0;
    for (const id of ids || []) {
      conn.run("DELETE FROM issue WHERE fact_id=?", [id]);
      conn.run("DELETE FROM fact WHERE id=?", [id]);
      n += 1;
    }
    return n;
  };
  store.deleteAllFacts = (accountId) => {
    const rows = all("SELECT id FROM fact WHERE account_id=?", [accountId]);
    conn.run("DELETE FROM issue WHERE account_id=?", [accountId]);
    for (const r of rows) conn.run("DELETE FROM fact WHERE id=?", [r.id]);
    return rows.length;
  };
  store.deleteHolding = (id) => {
    conn.run("DELETE FROM holding WHERE id=?", [id]);
    return true;
  };
  store.updateHoldingValue = (id, valuePaise, asOf, source) => {
    if (asOf === undefined) {
      conn.run("UPDATE holding SET value_paise=? WHERE id=?",
        [valuePaise === null || valuePaise === undefined ? null : valuePaise, id]);
    } else {
      conn.run("UPDATE holding SET value_paise=?, as_of=?, value_source=? WHERE id=?",
        [valuePaise === null || valuePaise === undefined ? null : valuePaise,
          String(asOf || ""), String(source || ""), id]);
    }
    return true;
  };
  store.deleteAccount = (id) => {
    conn.run("DELETE FROM holding WHERE asset_id=?", [id]);
    conn.run("DELETE FROM locker WHERE account_id=?", [id]);
    conn.run("DELETE FROM issue WHERE account_id=?", [id]);
    conn.run("DELETE FROM fact WHERE account_id=?", [id]);
    conn.run("DELETE FROM import_run WHERE account_id=?", [id]);
    conn.run("DELETE FROM account WHERE id=?", [id]);
    // Per-account settings name rows that no longer exist. A stale cost source
    // or reconcile acceptance would attach to a future import with the same id.
    conn.run("DELETE FROM setting WHERE key IN (?,?)",
      [costSourcesKey(id), acceptanceSetting(id)]);
  };
  // The whole database, not a page of it. Settings go too: the PAN salt, the
  // bank-login vault, cost sources and acceptance answers all describe data that
  // is being deleted, and leaving a salt behind with no rows is worse than a new
  // one on the next write.
  store.clearAll = () => {
    conn.run("DELETE FROM fact; DELETE FROM import_run; DELETE FROM issue;"
      + " DELETE FROM holding; DELETE FROM account; DELETE FROM locker;"
      + " DELETE FROM setting;");
  };
  store.getSetting = (key) => all("SELECT value FROM setting WHERE key=?", [key])[0]?.value || null;
  store.setSetting = (key, value) => {
    conn.run("INSERT OR REPLACE INTO setting(key,value) VALUES(?,?)", [key, String(value)]);
  };
  store.monthFlow = (since) => all(
    "SELECT SUM(CASE WHEN amount_paise>0 THEN amount_paise ELSE 0 END) inn,"
    + " SUM(CASE WHEN amount_paise<0 THEN -amount_paise ELSE 0 END) out,"
    + " COUNT(*) n FROM fact WHERE txn_date >= ?"
    + " AND (excluded_at IS NULL OR excluded_at='')", [since])[0]
    || { inn: 0, out: 0, n: 0 };
  store.monthlyFlows = (limit = 36) => all(
    "SELECT substr(txn_date,1,7) AS month,"
    + " SUM(CASE WHEN amount_paise>0 THEN amount_paise ELSE 0 END) inn,"
    + " SUM(CASE WHEN amount_paise<0 THEN -amount_paise ELSE 0 END) out,"
    + " COUNT(*) n FROM fact"
    + " WHERE txn_date IS NOT NULL AND txn_date<>'' AND length(txn_date)>=7"
    + " AND (excluded_at IS NULL OR excluded_at='')"
    + " GROUP BY month ORDER BY month DESC LIMIT ?", [limit]);
  store.summary = () => ({
    facts: all("SELECT COUNT(*) n FROM fact"
      + " WHERE (excluded_at IS NULL OR excluded_at='')")[0]?.n || 0,
    runs: all("SELECT COUNT(*) n FROM import_run")[0]?.n || 0,
    accounts: all("SELECT COUNT(*) n FROM account")[0]?.n || 0,
    issues: all("SELECT COUNT(*) n FROM issue WHERE state='open'")[0]?.n || 0,
  });
  // The newest import action, read back as source counts. The batch is the
  // timestamp shared by every sheet in that action; the receipts inside it are
  // ordered by sheet index so Health lists them the way the file did.
  store.latestReceipt = () => {
    const head = all("SELECT batch, MAX(started_at) AS at FROM import_run"
      + " WHERE batch IS NOT NULL AND batch <> '' GROUP BY batch"
      + " ORDER BY at DESC, batch DESC LIMIT 1")[0];
    if (!head) return { batch: null, at: null, rows: [], totals: receiptTotals([]) };
    const rows = all("SELECT r.receipt, r.account_id,"
      + " a.label AS account_label, a.number AS account_number,"
      + " a.holder AS account_holder FROM import_run r"
      + " LEFT JOIN account a ON a.id=r.account_id"
      + " WHERE r.batch=? ORDER BY r.id", [head.batch])
      .map((r) => {
        let receipt = null;
        try { receipt = JSON.parse(r.receipt || "null"); } catch (e) {}
        if (!receipt || typeof receipt !== "object") return null;
        if (!Array.isArray(receipt.accounts)) {
          receipt.accounts = r.account_label
            ? [assetShortIdentity({ label: r.account_label,
              number: r.account_number, holder: r.account_holder })]
            : [];
        }
        return receipt;
      })
      .filter((r) => r && typeof r === "object")
      .sort((a, b) => (Number(a.sheet) || 0) - (Number(b.sheet) || 0));
    return { batch: head.batch, at: head.at, rows, totals: receiptTotals(rows) };
  };
  store.importRows = (account, rows, opts = {}) => {
    const usable = rows.filter((r) => r.date || r.amount !== null);
    // The same planner the preview runs, on the same held rows and file rows.
    // The write loop below only applies its decisions.
    const plan = planMergedImport({ held: printedRows(account), incoming: usable,
      today: opts.today, closing: opts.closing });
    const updates = plan.updates || [];
    const now = new Date().toISOString();
    const receipt = opts.receipt && typeof opts.receipt === "object" ? opts.receipt : null;
    // A receipt always belongs to a batch. Callers that import several sheets
    // pass one timestamp for the whole action; a single run falls back to its
    // own start time. No receipt means both columns stay null.
    const batch = receipt ? String(opts.batch || now) : null;
    conn.run("INSERT OR IGNORE INTO account(id,label,category,type) VALUES(?,?,?,?)",
      [account, account, "bank", "savings"]);
    conn.run("INSERT INTO import_run(account_id,file,started_at,rows_read,rows_kept,"
      + "batch,receipt) VALUES(?,?,?,?,0,?,?)",
      [account, account, now, usable.length, batch, receipt ? JSON.stringify(receipt) : null]);
    const runId = all("SELECT last_insert_rowid() AS id")[0].id;
    let inserted = 0, corrected = 0;
    const occurrence = new Map();
    usable.forEach((r, i) => {
      const fix = updates[i] || null;
      if (fix) {
        // Replace the row rather than editing it in place: the statement's row
        // order is part of the truth, and a new id puts it back in file order
        // for same-day rows. An old review item about the replaced balance no
        // longer describes the row that is stored.
        conn.run("DELETE FROM issue WHERE fact_id=?", [fix.id]);
        conn.run("DELETE FROM fact WHERE id=?", [fix.id]);
        corrected++;
      } else if (!plan.insert[i]) {
        return;
      }
      const stem = [account, r.date, r.amount, r.balance, r.narration || ""].join("|");
      const n = (occurrence.get(stem) || 0) + 1;
      occurrence.set(stem, n);
      const key = `${stem}|${n}`;
      try {
        conn.run("INSERT INTO fact(account_id,txn_date,amount_paise,balance_paise,"
          + "narration,ref,source_row,chain_seq,txn_key,run_id)"
          + " VALUES(?,?,?,?,?,?,?,?,?,?)",
          [account, r.date || null, r.amount, r.balance, r.description || r.narration || "",
           r.ref || "", r.source_row || 0, i + 1, key, runId]);
        if (!fix) inserted++;
      } catch (e) {
        if (!/UNIQUE/.test(String(e))) throw e;
      }
    });
    conn.run("UPDATE import_run SET rows_kept=? WHERE id=?", [inserted, runId]);
    // Reconcile only when the stored rows changed. A re-import of held rows must
    // not add the same issues again or reopen ones the user already accepted.
    // Corrections change the chain, so they re-derive the breaks as well.
    const landed = all("SELECT id FROM fact WHERE run_id=? ORDER BY source_row, id", [runId])
      .map((r) => r.id);
    if (inserted > 0 || landed.length) {
      syncReviewIssues(account, {
        factIds: landed,
        balanceBreaks: inserted > 0 || corrected > 0,
      });
    }
    // Report the merged check the preview showed, not only the items this run
    // happened to add: the account holds them either way.
    return { inserted, duplicates: plan.duplicates, corrected, runId,
      breaks: plan.breaks.length, closing: plan.closing };
  };
  store.listLockers = (accountId) => all(
    "SELECT * FROM locker WHERE account_id=? ORDER BY number", [accountId]);
  store.saveLocker = (locker) => {
    const id = locker.id || `locker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    conn.run("INSERT OR REPLACE INTO locker(id,account_id,number,branch,size,"
      + "rent_paise,renewal_date,notes,contents,value_paise) VALUES(?,?,?,?,?,?,?,?,?,?)",
      [id, locker.account_id, locker.number || "", locker.branch || "",
       locker.size || "", locker.rent_paise === undefined ? null : locker.rent_paise,
       locker.renewal_date || "", locker.notes || "", locker.contents || "",
       locker.value_paise === undefined ? null : locker.value_paise]);
    return id;
  };
  store.deleteLocker = (id) => conn.run("DELETE FROM locker WHERE id=?", [id]);
  store.lockerPayments = (accountId) => all(
    "SELECT txn_date, amount_paise, narration FROM fact WHERE account_id=?"
    + " AND (excluded_at IS NULL OR excluded_at='')"
    + " AND amount_paise < 0 AND (LOWER(narration) LIKE '%locker%'"
    + " OR LOWER(narration) LIKE '%safe deposit%') ORDER BY txn_date DESC", [accountId]);
  return store;
}

// The sample portfolio reads through the same store as an import, so every page
// works unchanged. The connection is in memory and the save hook is null: no
// code path below can reach IndexedDB without a save function, which is what
// keeps the demo off bankpipe.db.v1.
let demoDb = false;

export function isDemoDb() { return demoDb; }

export async function useDemoStore(store) {
  if (db) { try { db.close(); } catch (e) {} }
  browserStore = store;
  db = store.raw();
  dbPassphrase = null;
  dbSealed = false;
  demoDb = true;
  return store;
}

export async function openDemoDb(seed) {
  SQL = await initSqlJs({ locateFile: (f) => `vendor/${f}` });
  const store = makeStore(SQL, null);
  await store.open();
  await seed(store);
  return useDemoStore(store);
}

// Restoring a file, saving a version or replacing the database are all real
// database actions. In the demo they would either fail confusingly or write
// over the person's own database, so they say what to do instead.
function refuseOnDemo() {
  if (demoDb) {
    throw new Error('this is sample data; choose "Use my data" to open your own database');
  }
}

export async function exportSealedDb() {
  refuseOnDemo();
  const saved = await idbGet(DB_KEY);
  if (!saved) throw new Error("no database on this device");
  const bytes = new Uint8Array(saved);
  if (!isSealed(bytes)) throw new Error("the database is not encrypted");
  return bytes;
}

export async function verifySealedDb(bytes, passphrase) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isSealed(b)) throw new Error("not a sealed BankPipe database");
  if (!passphrase) throw new Error("enter the passphrase for this database file");
  const plain = await openBytes(b, passphrase);
  const header = new TextDecoder().decode(plain.slice(0, 16));
  if (header !== "SQLite format 3\u0000") {
    throw new Error("that passphrase opened the file, but it is not a BankPipe database");
  }
  return plain;
}

export async function importSealedDb(bytes, passphrase) {
  // Importing is the one write allowed from the sample: it replaces the demo
  // with a real database. The check below runs before anything is written.
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const plain = await verifySealedDb(b, passphrase);
  if (!SQL) SQL = await initSqlJs({ locateFile: (f) => `vendor/${f}` });
  let probe;
  try {
    probe = new SQL.Database(plain);
    const check = probe.exec("PRAGMA integrity_check");
    const result = check?.[0]?.values?.[0]?.[0];
    if (result && result !== "ok") {
      throw new Error("the database file failed its integrity check");
    }
  } catch (e) {
    if (e instanceof Error && /integrity check|not a database|file is not a database/i.test(e.message)) throw e;
    throw new Error("the database file is not a readable SQLite database");
  } finally {
    if (probe) probe.close();
  }
  // The file replaces whatever sealed database is on this device, including
  // one hidden behind sample data. That copy is the restore point, and a
  // failure to write it refuses the import before the overwrite.
  try {
    await snapshotStoredDb("Before importing an encrypted database");
  } catch (error) {
    throw new RestorePointError(String(error?.message || error || "unknown error"),
      { label: "Before importing an encrypted database", action: "replaced" });
  }
  await idbPut(DB_KEY, b.buffer);
  noteData(true);
  lockDb();
  return true;
}

export async function dbStatus() {
  const saved = await idbGet(DB_KEY);
  if (!saved) return "empty";
  return isSealed(new Uint8Array(saved)) ? "sealed" : "plain";
}

export async function verifyDbPassphrase(passphrase) {
  const saved = await idbGet(DB_KEY);
  if (!saved) return false;
  try {
    await openBytes(new Uint8Array(saved), passphrase);
    return true;
  } catch (e) {
    return false;
  }
}

export async function openDb(passphrase) {
  if (db) return db;
  // Only reachable when nothing is open. A demo connection is always open, so
  // this clears a flag left behind by a failed demo boot rather than letting a
  // real database open underneath it.
  demoDb = false;
  if (passphrase) dbPassphrase = passphrase;
  SQL = await initSqlJs({ locateFile: (f) => `vendor/${f}` });
  const saved = await idbGet(DB_KEY);
  let bytes = saved ? new Uint8Array(saved) : null;
  const sealed = bytes ? isSealed(bytes) : false;
  if (sealed) {
    if (!dbPassphrase) {
      const e = new Error("database is locked");
      e.code = "locked";
      throw e;
    }
    bytes = await openBytes(bytes, dbPassphrase);
  }
  dbSealed = sealed;
  browserStore = makeStore(SQL, async (out) => {
    const data = dbPassphrase
      ? await sealBytes(out, dbPassphrase)
      : new Uint8Array(out);
    await idbPut(DB_KEY, data.buffer);
    dbSealed = !!dbPassphrase;
    // Every mutation lands here. Automatic Drive backup listens instead of
    // wrapping each of the fifty callers.
    for (const fn of saveHooks) {
      try { fn(); } catch (e) {}
    }
  });
  await browserStore.open(bytes);
  db = browserStore.raw();
  // A legacy plaintext database is re-sealed as soon as a passphrase exists.
  if (!saved && dbPassphrase) await persist();
  if (bytes && !sealed && dbPassphrase) await persist();
  return db;
}

export async function sealDb(passphrase) {
  if (!db) await openDb();
  dbPassphrase = passphrase;
  await persist();
  dbSealed = true;
  return true;
}

export async function changeDbPassphrase(next) {
  if (!db) throw new Error("database is locked");
  dbPassphrase = next;
  await persist();
  return true;
}

export function lockDb() {
  if (db) db.close();
  db = null;
  browserStore = null;
  SQL = null;
  dbPassphrase = null;
  dbSealed = false;
  demoDb = false;
}

export function isUnlocked() { return !!db; }
export function getDbPassphrase() { return dbPassphrase; }
export function isSealedAtRest() { return dbSealed; }

export async function persist() {
  if (!browserStore) return;
  await browserStore.save();
}

function all(sql, params = []) {
  const res = db.exec(sql, params);
  if (!res.length) return [];
  const { columns, values } = res[0];
  return values.map((v) => Object.fromEntries(v.map((x, i) => [columns[i], x])));
}

export async function heldRows(account) {
  if (!browserStore) await openDb();
  return browserStore.heldRows(account);
}

export async function summary() {
  if (!browserStore) await openDb();
  return browserStore.summary();
}

export async function listAccounts() {
  if (!browserStore) await openDb();
  return browserStore.query(
    "SELECT a.id, a.label, a.bank, a.number, a.city, a.holder, a.type,"
    + " a.category, a.subtype, a.value_paise, a.value_date, a.notes,"
    + " a.principal_paise, a.rate_bps, a.start_date, a.maturity_date,"
    + " a.interest_paid_paise, a.meta, a.ifsc, a.branch, a.address, a.state, a.currency,"
    + " a.bo_id, a.dp_id, a.client_id,"
    + " (SELECT COALESCE(SUM(" + HOLDING_VALUE_SQL + "),0) FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL} AND ${HOLDING_BOND_SQL})`
    + "   AS class_bond_value,"
    + " (SELECT COALESCE(SUM(" + HOLDING_VALUE_SQL + "),0) FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL} AND ${HOLDING_EQUITY_SQL})`
    + "   AS class_equity_value,"
    + " (SELECT COALESCE(SUM(" + HOLDING_VALUE_SQL + "),0) FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL} AND ${HOLDING_MF_SQL})`
    + "   AS class_mf_value,"
    + " (SELECT SUM(h.cost_paise) FROM holding h WHERE h.asset_id=a.id) AS holdings_cost,"
    + " (SELECT SUM(h.value_paise) FROM holding h WHERE h.asset_id=a.id) AS holdings_value,"
    + " (SELECT SUM(" + HOLDING_VALUE_SQL + ") FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL}) AS holdings_live_value,`
    + " (SELECT SUM(h.cost_paise) FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL}) AS holdings_live_cost,`
    + " (SELECT COUNT(*) FROM holding h"
    + `   WHERE h.asset_id=a.id AND ${HOLDING_LIVE_SQL}`
    + "   AND h.value_paise IS NOT NULL) AS holdings_valued_count,"
    + " (SELECT SUM(CASE WHEN h.value_paise IS NOT NULL AND h.cost_paise IS NOT NULL"
    + "   AND ABS(h.value_paise-h.cost_paise) >= 1 THEN h.value_paise END)"
    + "   FROM holding h WHERE h.asset_id=a.id) AS holdings_priced_value,"
    + " (SELECT SUM(CASE WHEN h.value_paise IS NOT NULL AND h.cost_paise IS NOT NULL"
    + "   AND ABS(h.value_paise-h.cost_paise) >= 1 THEN h.cost_paise END)"
    + "   FROM holding h WHERE h.asset_id=a.id) AS holdings_priced_cost,"
    + " (SELECT SUM(CASE WHEN h.value_paise IS NOT NULL AND h.cost_paise IS NOT NULL"
    + "   AND ABS(h.value_paise-h.cost_paise) >= 1 THEN 1 ELSE 0 END)"
    + "   FROM holding h WHERE h.asset_id=a.id) AS holdings_priced_count,"
    + " (SELECT COUNT(*) FROM holding h WHERE h.asset_id=a.id"
    + `   AND ${HOLDING_LIVE_SQL}) AS holdings_count,`
    + " (SELECT COUNT(*) FROM fact f WHERE f.account_id=a.id"
    + "   AND (f.excluded_at IS NULL OR f.excluded_at='')) AS facts,"
    + " (SELECT f.balance_paise FROM fact f WHERE f.account_id=a.id AND f.balance_paise IS NOT NULL"
    + "  AND (f.excluded_at IS NULL OR f.excluded_at='')"
    + "  ORDER BY f.txn_date DESC, f.id DESC LIMIT 1) AS balance,"
    + " (SELECT MIN(f.txn_date) FROM fact f WHERE f.account_id=a.id"
    + "   AND (f.excluded_at IS NULL OR f.excluded_at='')) AS first_date,"
    + " (SELECT MAX(f.txn_date) FROM fact f WHERE f.account_id=a.id"
    + "   AND (f.excluded_at IS NULL OR f.excluded_at='')) AS last_date"
    + " FROM account a ORDER BY a.id");
}

const FACT_SORT = {
  date: "f.txn_date", amount: "f.amount_paise", balance: "f.balance_paise",
  description: "f.narration", account: "f.account_id",
};
function factOrder(opts = {}) {
  const col = FACT_SORT[opts.sort] || FACT_SORT.date;
  const dir = Number(opts.dir) === 1 ? "ASC" : "DESC";
  return { col, dir };
}

function factFilter(opts = {}) {
  const clauses = [], params = [];
  const q = String(opts.q || "").trim();
  if (q) { clauses.push("f.narration LIKE ?"); params.push(`%${q}%`); }
  if (opts.from) { clauses.push("f.txn_date >= ?"); params.push(opts.from); }
  if (opts.to) { clauses.push("f.txn_date <= ?"); params.push(opts.to); }
  if (opts.min !== null && opts.min !== undefined && opts.min !== "") {
    clauses.push("f.amount_paise >= ?"); params.push(Number(opts.min));
  }
  if (opts.max !== null && opts.max !== undefined && opts.max !== "") {
    clauses.push("f.amount_paise <= ?"); params.push(Number(opts.max));
  }
  if (opts.gap === "date") clauses.push("(f.txn_date IS NULL OR f.txn_date='')");
  if (opts.gap === "balance") clauses.push("f.balance_paise IS NULL");
  if (opts.gap === "amount") clauses.push("f.amount_paise IS NULL");
  return { clauses, params };
}
function pageOf(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 2000);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  return { limit, offset };
}

export async function accountDetail(id, opts = {}) {
  if (!browserStore) await openDb();
  const account = browserStore.query("SELECT * FROM account WHERE id=?", [id])[0] || null;
  const f = factFilter(opts);
  const where = ["f.account_id=?"].concat(f.clauses);
  if (!opts.includeExcluded) where.push("(f.excluded_at IS NULL OR f.excluded_at='')");
  const params = [id].concat(f.params);
  const { limit, offset } = pageOf(opts);
  const order = factOrder(opts);
  const facts = browserStore.query(
    "SELECT f.id, f.txn_date, f.amount_paise, f.balance_paise, f.narration, f.ref"
    + " FROM fact f WHERE " + where.join(" AND ")
    + ` ORDER BY ${order.col} ${order.dir}, f.id ${order.dir} LIMIT ? OFFSET ?`,
    [...params, limit, offset]);
  const totals = browserStore.query(
    "SELECT SUM(CASE WHEN f.amount_paise>0 THEN f.amount_paise ELSE 0 END) inn,"
    + " SUM(CASE WHEN f.amount_paise<0 THEN -f.amount_paise ELSE 0 END) out,"
    + " COUNT(*) n FROM fact f WHERE " + where.join(" AND "), params)[0] || {};
  return { account, facts, totals, limit, offset };
}

export async function searchFacts(opts = {}) {
  if (!browserStore) await openDb();
  return browserStore.searchFacts(opts);
}

// The ledger is filtered and paginated, but Delete all removes the whole
// account. Offer it only when the selection is exactly that whole account:
// a partial page (200 of 1046) must never look like "all". An over-count
// (stale ids from another render) is refused too.
export function showDeleteAll(selected, total) {
  const n = Number(selected) || 0;
  const t = Number(total) || 0;
  return t > 0 && n === t;
}

export async function factIds(opts = {}) {
  if (!browserStore) await openDb();
  return browserStore.factIds(opts);
}

export async function recentTransactions(limit = 200) {
  if (!browserStore) await openDb();
  return browserStore.query(
    "SELECT f.txn_date AS date, f.account_id AS account, f.narration AS description,"
    + " f.amount_paise AS amount, f.balance_paise AS balance"
    + " FROM fact f WHERE (f.excluded_at IS NULL OR f.excluded_at='')"
    + " ORDER BY f.txn_date DESC, f.id DESC LIMIT ?", [limit]);
}

export async function getSetting(key) {
  if (!browserStore) await openDb();
  return browserStore.getSetting(key);
}

export async function setSetting(key, value) {
  if (!browserStore) await openDb();
  browserStore.setSetting(key, value);
  await browserStore.save();
  return true;
}

/** The salted hash of a PAN, for the same-holder rule. The raw number is not stored. */
export async function panHash(pan) {
  if (!panText(pan)) return "";
  if (!browserStore) await openDb();
  let salt = browserStore.getSetting(PAN_SALT_KEY);
  if (!salt) {
    salt = hexOf(randomBytes(16));
    await setSetting(PAN_SALT_KEY, salt);
  }
  return hashPan(pan, salt);
}

export async function monthFlow(since) {
  if (!browserStore) await openDb();
  return browserStore.monthFlow(since);
}

export async function monthlyFlows(limit) {
  if (!browserStore) await openDb();
  return browserStore.monthlyFlows(limit);
}

export async function createAccount(a) {
  if (!browserStore) await openDb();
  browserStore.createAccount(a);
  await browserStore.save();
  return a.id;
}

export async function updateAccount(id, fields) {
  if (!browserStore) await openDb();
  const ok = browserStore.updateAccount(id, fields);
  if (ok) await browserStore.save();
  return ok;
}

export async function appAudit() {
  if (!browserStore) await openDb();
  return browserStore.appAudit();
}

export async function validation() {
  if (!browserStore) await openDb();
  return browserStore.validation();
}

export async function latestReceipt() {
  if (!browserStore) await openDb();
  return browserStore.latestReceipt();
}

export async function auditAccounts() {
  if (!browserStore) await openDb();
  return browserStore.auditAccounts();
}

export async function listIssues() {
  if (!browserStore) await openDb();
  return browserStore.listIssues();
}

export async function excludedFacts(reason = "") {
  if (!browserStore) await openDb();
  return browserStore.excludedFacts(reason);
}

export async function listIgnoredIssues() {
  if (!browserStore) await openDb();
  return browserStore.listIgnoredIssues();
}

export async function includeFacts(ids = []) {
  if (!browserStore) await openDb();
  const n = browserStore.includeFacts(ids);
  if (n) await browserStore.save();
  return n;
}

export async function excludeFacts(ids = [], reason) {
  if (!browserStore) await openDb();
  const n = browserStore.excludeFacts(ids, reason);
  if (n) await browserStore.save();
  return n;
}
export async function listLockers(accountId) {
  if (!browserStore) await openDb();
  return browserStore.listLockers(accountId);
}
export async function saveLocker(locker) {
  if (!browserStore) await openDb();
  const id = browserStore.saveLocker(locker);
  await browserStore.save();
  return id;
}
export async function deleteLocker(id) {
  if (!browserStore) await openDb();
  browserStore.deleteLocker(id);
  await browserStore.save();
  return true;
}
export async function lockerPayments(accountId) {
  if (!browserStore) await openDb();
  return browserStore.lockerPayments(accountId);
}

export async function resolveAllIssues(state) {
  if (!browserStore) await openDb();
  browserStore.resolveAllIssues(state);
  await browserStore.save();
  return true;
}

export async function resolveIssue(id, state) {
  if (!browserStore) await openDb();
  browserStore.resolveIssue(id, state);
  await browserStore.save();
  return true;
}

export async function resolveIssueIds(ids, state) {
  if (!browserStore) await openDb();
  const n = browserStore.resolveIssueIds(ids, state);
  await browserStore.save();
  return n;
}

export async function query(sql, params = []) {
  if (!browserStore) await openDb();
  return browserStore.query(sql, params);
}

export async function previewImport(account, rows, opts = {}) {
  if (!browserStore) await openDb();
  return browserStore.previewImport(account, rows, opts);
}

export async function replaceHoldings(assetId, rows, asOf, opts = {}) {
  if (!browserStore) await openDb();
  const res = browserStore.replaceHoldings(assetId, rows, asOf, opts);
  await browserStore.save();
  return res;
}

export async function listHoldings(assetId) {
  if (!browserStore) await openDb();
  return browserStore.listHoldings(assetId);
}

// The audit for one account, never the whole app. A bond portfolio compares its
// lots with the one demat it feeds; a demat compares the cost portfolios linked
// to it with its own positions. A fund folio, an equity-only demat or a demat
// with no bond rows has no bond reconcile to show.
function reconMeta(asset) {
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch (e) { return {}; }
}
const isFundDemat = (asset) => categoryOf(asset) === "demat"
  && /mutual\s*fund|^mf$/i.test(String(asset?.subtype || ""));
// The statement is as new as its newest row. An account that mixed a newer
// broker report into an older CAS must not be audited as if the older date
// covered the newer rows; the latest row is the one piece of evidence left.
const latestDay = (...values) => values.map(isoDay).filter(Boolean).sort().pop() || "";

export async function reconFor(assetId, today = todayIso()) {
  const assets = await listAccounts();
  const me = assets.find((a) => a.id === assetId);
  if (!me) return null;
  const cat = categoryOf(me);
  const isBondPortfolio = cat === "bonds";
  const isDemat = cat === "demat" && !isFundDemat(me);
  const hidden = (reason, extra = {}) => ({ asset: me, seller: null, custodian: null,
    reason, ...extra, lines: [], inputs: reconInputs([], []), ...reconSummary([]) });
  if (!isBondPortfolio && !isDemat) return hidden("not-applicable");

  const myBonds = (await listHoldings(me.id)).filter(isLiveBondRow);
  if (isDemat && !myBonds.length) return hidden("no-bond-holdings");

  const demats = assets.filter((a) => categoryOf(a) === "demat" && !isFundDemat(a));
  const positionsOf = new Map();
  for (const demat of demats) {
    positionsOf.set(demat.id, (await listHoldings(demat.id)).filter(isLiveBondRow));
  }

  if (isBondPortfolio) {
    const home = bondHomeResult(myBonds, me, demats, positionsOf);
    if (!home.id) {
      // A weak overlap is not a link, and a guess would compare the portfolio
      // with an account most of its bonds are not in. Say which gap it is: a
      // demat the portfolio names but that is not on file, a UCID or client key
      // no account carries, two accounts that both hold enough of it to be
      // plausible, or several that carry its key.
      if (home.reason === "ambiguous-key") {
        return hidden("ambiguous-key", { keyHolds: home.holds || 0 });
      }
      const reason = home.reason === "ambiguous" ? "ambiguous-demat"
        : home.reason === "named-missing" ? "unlinked-demat"
          : home.reason === "ucid-missing" ? "unlinked-ucid"
            : home.reason === "client-missing" ? "unlinked-client"
              : "no-linked-demat";
      return hidden(reason);
    }
    const custodian = demats.find((d) => d.id === home.id);
    // A printed identity that names another holder is a refusal, not a link.
    const verdict = costIdentity(me, custodian);
    if (verdict.state === "foreign") {
      return { asset: me, seller: null, custodian, reason: "foreign-holder",
        foreign: [{ seller: me, ...verdict }], sourceKind: "none", sourceDate: "",
        lines: [], inputs: reconInputs([], []), ...reconSummary([]) };
    }
    const positions = positionsOf.get(home.id) || [];
    if (!positions.length) return hidden("no-second-statement");
    const asOf = latestDay(reconMeta(custodian).holdings_as_of, custodian?.value_date,
      ...positions.map((row) => row.as_of));
    const lines = reconPositions({ lots: myBonds.map((lot) =>
      ({ ...lot, source: me.id })), positions, today, asOf });
    return { asset: me, seller: me, custodian, reason: "ok", lines, asOf,
      sourceKind: "portfolio",
      sourceDate: String(reconMeta(me).cost_as_of || ""),
      sourceLabel: String(reconMeta(me).cost_source || reconMeta(me).cost_file || ""),
      foreign: [],
      inputs: reconInputs(myBonds, positions), ...reconSummary(lines) };
  }

  // A demat's own cost comes first. Only when its rows carry none may a
  // separate portfolio stand in, and only an explicit attachment or an agreeing
  // printed identity makes that portfolio this account's.
  const portfolios = [];
  for (const seller of assets.filter((a) => categoryOf(a) === "bonds")) {
    const lots = (await listHoldings(seller.id)).filter(isLiveBondRow);
    if (lots.length) portfolios.push({ account: seller, lots });
  }
  const side = costSideForDemat({ demat: me, ownRows: myBonds, portfolios,
    date: latestDay(reconMeta(me).cost_as_of, reconMeta(me).broker_as_of) });
  if (side.kind === "none") {
    if (side.foreign.length) {
      return { asset: me, seller: null, custodian: me, reason: "foreign-holder",
        foreign: side.foreign, sourceKind: "none", sourceDate: "",
        lines: [], inputs: reconInputs([], []), ...reconSummary([]) };
    }
    return hidden("no-cost-source");
  }
  const asOf = latestDay(reconMeta(me).holdings_as_of, me.value_date,
    ...myBonds.map((row) => row.as_of));
  const lines = reconPositions({ lots: side.lots, positions: myBonds, today, asOf });
  return { asset: me, seller: side.sellers.length === 1 ? side.sellers[0] : null,
    sellers: side.sellers, sourceKind: side.kind, sourceDate: side.date,
    sourceLabel: side.label, foreign: side.foreign,
    custodian: me, reason: "ok", lines, asOf,
    inputs: reconInputs(side.lots, myBonds), ...reconSummary(lines) };
}

// --- the card's verbs -------------------------------------------------------
//
// A move changes which demat a cost file belongs to, never a holding row. The
// file's lots stay where they are; the link is what reconciles. Moving back is
// the same action with the accounts swapped.

export async function moveCostSource(sourceId, targetId) {
  if (!browserStore) await openDb();
  const assets = await listAccounts();
  const source = assets.find((asset) => asset.id === sourceId) || null;
  const target = assets.find((asset) => asset.id === targetId) || null;
  if (!source) return moveCostPlan({});
  const sourceLots = await listHoldings(source.id);
  const cache = new Map();
  for (const account of assets) {
    const cat = categoryOf(account);
    if (cat !== "bonds" && cat !== "demat") continue;
    cache.set(account.id, await listHoldings(account.id));
  }
  const targetCosts = target
    ? linkedCostPortfolios(target.id, assets, (id) => cache.get(id) || [])
      .map((account) => ({ account, lots: cache.get(account.id) || [] }))
    : [];
  const plan = moveCostPlan({ source, sourceLots, target,
    targetRows: target ? cache.get(target.id) || [] : [],
    targetCosts,
    fromAccount: assets.find((asset) =>
      asset.id === String(reconMeta(source).linked_asset || "")) || null });
  if (!plan.ok) return plan;
  await updateAccount(source.id, { meta: JSON.stringify({ ...reconMeta(source),
    linked_asset: target.id, linked_label: target.label || target.id }) });
  return { ...plan, receipt: moveReceipt(plan) };
}

// The depository's quantity wins because the statement is the custody record.
// Only the cost lot's `quantity` is written: its cost, purchase date and every
// other lot stay as they were.
export async function setQuantityFromStatement({ assetId, isin, quantity }) {
  if (!browserStore) await openDb();
  const rows = await listHoldings(assetId);
  const plan = planQuantityLots(rows, isin, quantity);
  if (!plan.ok) return { ...plan, receipt: "" };
  const label = rows.find((row) =>
    String(row.security_id || "").toUpperCase() === String(isin || "").toUpperCase())?.label
    || String(isin || "");
  for (const patch of plan.changed) {
    await upsertHolding(assetId, { id: patch.id, quantity: patch.to });
  }
  return { ...plan, receipt: quantityReceipt(plan, isin, label) };
}

const acceptanceSetting = (assetId) => `bp.recon.accepted.${String(assetId || "")}`;

export async function reconAcceptances(assetId) {
  const raw = await getSetting(acceptanceSetting(assetId));
  try { return JSON.parse(raw || "{}") || {}; } catch (e) { return {}; }
}

export async function reconAccept(assetId, isin, { asOf = "", reason = "",
  quantity = undefined, label = "" } = {}) {
  const key = String(isin || "").trim().toUpperCase();
  if (!assetId || !key || !reason) return null;
  const all = await reconAcceptances(assetId);
  const entry = { isin: key, asOf: String(asOf || ""), reason, at: todayIso() };
  if (quantity !== undefined) entry.quantity = Number(quantity);
  if (label) entry.label = String(label);
  all[key] = entry;
  await setSetting(acceptanceSetting(assetId), JSON.stringify(all));
  return entry;
}

// --- dealer reports written into a demat's own rows -------------------------
//
// A report that filled cost into existing statement rows is still a file. The
// setting names it and the bonds it priced. Moving it copies those lots into a
// cost file, clears the cost from the rows (never the row, units or value), and
// links the new file to the target. The existing cost-file move then owns it.

export async function costSources(assetId) {
  if (!browserStore) await openDb();
  const account = (await listAccounts()).find((item) => item.id === assetId) || null;
  const stored = parseCostSources(await getSetting(costSourcesKey(assetId)));
  if (stored.length) {
    if (!account) return stored;
    const meta = reconMeta(account);
    let changed = false;
    const resolved = stored.map((entry) => {
      if (entry.origin) return entry;
      changed = true;
      const same = entry.file && meta.cost_file
        && entry.file === String(meta.cost_file)
        && entry.asOf && meta.cost_as_of
        && entry.asOf === String(meta.cost_as_of);
      return { ...entry, origin: same ? "import" : "backfill" };
    });
    if (changed) {
      await setSetting(costSourcesKey(assetId), JSON.stringify(resolved));
    }
    return resolved;
  }
  if (!account || categoryOf(account) !== "demat") return [];
  const entry = backfillSource(account, await listHoldings(assetId));
  if (!entry) return [];
  await setSetting(costSourcesKey(assetId), JSON.stringify([entry]));
  return [entry];
}

export async function recordCostSource(assetId, entry) {
  if (!browserStore) await openDb();
  const stored = parseCostSources(await getSetting(costSourcesKey(assetId)));
  const next = mergeCostSource(stored, { ...entry, origin: "import" });
  await setSetting(costSourcesKey(assetId), JSON.stringify(next));
  return next;
}

export async function moveDealerCost(sourceAccountId, sourceId, targetId) {
  if (!browserStore) await openDb();
  const assets = await listAccounts();
  const sourceAccount = assets.find((asset) => asset.id === sourceAccountId) || null;
  const target = assets.find((asset) => asset.id === targetId) || null;
  if (!sourceAccount) return dealerMovePlan({});
  const sources = await costSources(sourceAccountId);
  const entry = sources.find((source) => source.id === sourceId) || null;
  const sourceRows = entry ? await listHoldings(sourceAccountId) : [];
  const targetRows = target ? await listHoldings(target.id) : [];
  const cache = new Map([[sourceAccountId, sourceRows], [targetId, targetRows]]);
  for (const account of assets) {
    const cat = categoryOf(account);
    if (cache.has(account.id) || (cat !== "bonds" && cat !== "demat")) continue;
    cache.set(account.id, await listHoldings(account.id));
  }
  const linked = target
    ? linkedCostPortfolios(target.id, assets, (id) => cache.get(id) || []) : [];
  const targetMarkers = target ? await costSources(target.id) : [];
  const targetSources = [
    ...linked.map((account) => ({ id: account.id, label: account.label,
      isins: (cache.get(account.id) || []).filter((row) => isLiveBondRow(row)
        && row.cost_paise !== null && row.cost_paise !== undefined)
        .map((row) => String(row.security_id || "").toUpperCase()) })),
    ...targetMarkers.map((source) => ({ id: source.id, label: source.label,
      isins: source.isins })),
  ];
  const plan = dealerMovePlan({ entry, sourceAccount, sourceRows, target,
    targetRows, targetSources });
  if (!plan.ok) return plan;
  const wanted = new Set(entry.isins);
  const originals = sourceRows.filter((row) => !row.disposed_at
    && (row.quantity === null || row.quantity === undefined || Number(row.quantity) > 0)
    && row.cost_paise !== null && row.cost_paise !== undefined
    && wanted.has(String(row.security_id || "").trim().toUpperCase()));
  // A copied lot gets its own row and key. Reusing either would replace the
  // source row through the unique columns instead of copying it.
  const lots = originals.map(({ id, txn_key, supersedes_id, ...row }) =>
    ({ ...row, value_paise: null }));
  let id = `dealer-${sourceAccountId}`;
  let n = 2;
  while (assets.some((asset) => asset.id === id)) id = `dealer-${sourceAccountId}-${n++}`;
  const sourceMeta = reconMeta(sourceAccount);
  await createAccount({
    id, label: entry.label, bank: sourceMeta.broker_source || "",
    category: "bonds", subtype: "bond", holder: entry.holder || sourceAccount.holder || "",
    meta: JSON.stringify({
      cost_only: "1", linked_asset: target.id, linked_label: target.label || target.id,
      cost_source: entry.label, cost_file: entry.file || "",
      cost_as_of: entry.asOf || "", depository: sourceMeta.depository || "",
      holder: entry.holder || sourceAccount.holder || "",
      ucid: entry.ucid || sourceMeta.ucid || "", moved_from: sourceAccount.id,
    }),
  });
  await replaceHoldings(id, lots, entry.asOf || todayIso(),
    { caller: "dealer report move" });
  for (const row of originals) {
    await upsertHolding(sourceAccountId, { id: row.id, cost_paise: null });
  }
  // The source account no longer owns the report or the identity the report
  // printed. Leaving its UCID or holder behind would make the moved file match
  // the old account again.
  const nextMeta = { ...sourceMeta };
  if (String(nextMeta.cost_source || "") === entry.label) delete nextMeta.cost_source;
  if (String(nextMeta.cost_file || "") === entry.file) delete nextMeta.cost_file;
  if (String(nextMeta.cost_as_of || "") === entry.asOf) delete nextMeta.cost_as_of;
  // A UCID printed by another holder's report was never this account's. Removing
  // it is the repair; a report for the same holder keeps the shared identity.
  const holderKey = (value) => String(value || "").toUpperCase().replace(/\s+/g, " ").trim();
  if (entry.ucid && String(nextMeta.ucid || "") === entry.ucid
    && holderKey(entry.holder) !== holderKey(sourceAccount.holder)) {
    delete nextMeta.ucid;
  }
  if (entry.holder && String(nextMeta.report_holder || "") === entry.holder) {
    delete nextMeta.report_holder;
  }
  await updateAccount(sourceAccount.id, { meta: JSON.stringify(nextMeta) });
  await setSetting(costSourcesKey(sourceAccountId),
    JSON.stringify(sources.filter((source) => source.id !== entry.id)));
  return { ...plan, receipt: dealerMoveReceipt(plan), costFileId: id };
}

export async function upsertHolding(assetId, holding) {
  if (!browserStore) await openDb();
  const id = browserStore.upsertHolding(assetId, holding);
  await browserStore.save();
  return id;
}

export async function duplicateFacts(accountId) {
  if (!browserStore) await openDb();
  return browserStore.duplicateFacts(accountId);
}

export async function deleteFact(id) {
  if (!browserStore) await openDb();
  const ok = browserStore.deleteFact(id);
  await browserStore.save();
  return ok;
}

export async function deleteFacts(ids) {
  if (!browserStore) await openDb();
  const n = browserStore.deleteFacts(ids);
  await browserStore.save();
  return n;
}

export async function deleteAllFacts(accountId) {
  if (!browserStore) await openDb();
  const n = browserStore.deleteAllFacts(accountId);
  await browserStore.save();
  return n;
}

export async function reorderDay(accountId, date) {
  if (!browserStore) await openDb();
  const res = browserStore.reorderDay(accountId, date);
  if (res.fixed) await browserStore.save();
  return res;
}

export async function updateFact(id, fields) {
  if (!browserStore) await openDb();
  const ok = browserStore.updateFact(id, fields);
  await browserStore.save();
  return ok;
}

export async function balanceBreaks(accountId) {
  if (!browserStore) await openDb();
  return browserStore.balanceBreaks(accountId);
}

export async function recheckAccount(accountId) {
  if (!browserStore) await openDb();
  const res = browserStore.recheckAccount(accountId);
  await browserStore.save();
  return res;
}

export async function recheckAll() {
  if (!browserStore) await openDb();
  const res = browserStore.recheckAll();
  await browserStore.save();
  return res;
}

export async function duplicateGroups(accountId) {
  if (!browserStore) await openDb();
  return browserStore.duplicateGroups(accountId);
}

export async function mergeDuplicateFacts(accountId) {
  if (!browserStore) await openDb();
  const removed = browserStore.mergeDuplicateFacts(accountId);
  await browserStore.save();
  return removed;
}

export async function deleteHolding(id) {
  if (!browserStore) await openDb();
  const ok = browserStore.deleteHolding(id);
  await browserStore.save();
  return ok;
}

export async function updateHoldingValue(id, valuePaise, asOf, source) {
  if (!browserStore) await openDb();
  const ok = browserStore.updateHoldingValue(id, valuePaise, asOf, source);
  await browserStore.save();
  return ok;
}

export async function deleteAccount(id) {
  if (!browserStore) await openDb();
  browserStore.deleteAccount(id);
  await browserStore.save();
  return true;
}

export async function eraseDb() {
  // The database is one blob, not rows in a table. Emptying the tables leaves
  // the sealed file behind, so the next visit asks for the passphrase of the
  // database the person just erased. Snapshots stay: they are the only copy
  // left on this device, and Settings can still restore one.
  await idbDelete(DB_KEY);
  lockDb();
  noteData(false);
  return true;
}

export async function clearAll() {
  if (!browserStore) await openDb();
  browserStore.clearAll();
  await browserStore.save();
  noteData(false);
  return true;
}

export async function importRows(account, rows, opts = {}) {
  if (!browserStore) await openDb();
  const res = await browserStore.importRows(account, rows, opts);
  await browserStore.save();
  if (res && (res.inserted > 0 || res.corrected > 0)) noteData(true);
  return res;
}

export async function resetDb() {
  if (!browserStore) await openDb();
  browserStore.clearAll();
  await browserStore.save();
}

export function currentStore() { return browserStore; }

export async function importBytes(bytes) {
  refuseOnDemo();
  if (!browserStore) await openDb();
  browserStore.raw().close();
  browserStore = makeStore(SQL, (b) => idbPut(DB_KEY, b.buffer));
  await browserStore.open(bytes);
  db = browserStore.raw();
  await browserStore.save();
  return browserStore.summary();
}

export function exportBytes() {
  return browserStore ? browserStore.exportBytes() : new Uint8Array();
}

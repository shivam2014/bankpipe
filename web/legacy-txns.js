// The old build wrote a localStorage copy of every imported transaction before
// the database write, and the Day view read it. That copy can be the only
// survivor of a failed write, so it is removed only after a real store opens
// and holds every row it contains. A partial copy belongs to its owner: it is
// exported or dismissed, never imported automatically.

import { toCsv } from "./export.js";

export const LEGACY_KEY = "bankpipe.txns.v1";

const field = (value) => (value === null || value === undefined ? "" : value);

export function legacyRows(storage) {
  try {
    const rows = JSON.parse(storage.getItem(LEGACY_KEY) || "[]");
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    return [];
  }
}

// The old writer's identity: the account, day, amount and closing balance. The
// trailing run number is only a duplicate marker, not part of the fact.
export function legacyId(row) {
  return [field(row?.account), field(row?.date), field(row?.amount),
    field(row?.balance)].join("|");
}

export function uniqueLegacyRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    const id = legacyId(row);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

// Every old row is either already in the ledger or it is not. A copy is safe to
// remove only when none are missing.
export function recoveryPlan(rows, heldRows) {
  const held = new Set((heldRows || []).map((row) =>
    [field(row.account), field(row.date), field(row.amount),
      field(row.balance)].join("|")));
  const missing = (rows || []).filter((row) => !held.has(legacyId(row)));
  return {
    action: missing.length ? "prompt" : "clear",
    old: (rows || []).length,
    stored: (rows || []).length - missing.length,
    missing: missing.length,
  };
}

export function recoveryHtml(oldCount, storedCount, missingCount) {
  const oldText = `${oldCount} transaction${oldCount === 1 ? "" : "s"}`;
  const heldText = storedCount > 0
    ? `The database already holds ${storedCount} of them. ` : "";
  const missingText = missingCount === oldCount
    ? "None of the old rows are in the database."
    : missingCount === 1
      ? "1 of the old rows is not in the database."
      : `${missingCount} of the old rows are not in the database.`;
  return `<span><b>Older transactions found.</b> This browser still holds
    ${oldText} from an older copy. ${heldText}${missingText}
    Nothing was imported from this copy.</span>
    <span class="recovery-actions">
      <button type="button" class="banner-link"
        onclick="bpDownloadLegacyTransactions()">Download old transactions</button>
      <button type="button" onclick="bpDismissLegacyRecovery()">Dismiss</button>
    </span>`;
}

export function legacyCsv(rows) {
  return toCsv((rows || []).map((row) => ({
    account: row.account,
    date: row.date,
    amount: row.amount,
    balance: row.balance,
    narration: row.description,
    ref: row.ref,
    source_row: row.source_row,
  })), ["account", "date", "amount", "balance", "narration", "ref", "source_row"]);
}

export async function checkLegacy(storage, store) {
  const rows = uniqueLegacyRows(legacyRows(storage));
  if (!rows.length) return { action: "none", old: 0, stored: 0, missing: 0 };
  const held = await store.query(
    "SELECT account_id AS account, txn_date AS date, amount_paise AS amount,"
    + " balance_paise AS balance FROM fact");
  const plan = recoveryPlan(rows, held);
  if (plan.action === "clear") {
    try { storage.removeItem(LEGACY_KEY); } catch (e) {}
  }
  return plan;
}

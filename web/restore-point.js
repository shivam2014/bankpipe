// A destructive write may only run after the restore point the dialog promises
// is on the device. This module owns that order, so a call site cannot take a
// snapshot, hide the failure, and delete anyway.
//
// The page passes the db.js module namespace; a test passes a store with the
// same methods. Either way the rule is the same: no snapshot, no write.

export class RestorePointError extends Error {
  constructor(reason, { label = "", action = "changed" } = {}) {
    super(reason);
    this.name = "RestorePointError";
    this.code = "restore-point-failed";
    this.reason = reason;
    this.label = label;
    this.action = action;
  }
}

export function isRestorePointError(error) {
  return error?.code === "restore-point-failed";
}

// Takes the snapshot and throws when it cannot be written. A demo database
// lives in memory and reloads from the sample, so it has no restore point to
// save and the imports it allows are not refused for that.
export async function requireSnapshot(store, label, action = "changed") {
  if (typeof store?.isDemoDb === "function" && store.isDemoDb()) {
    return { demo: true, key: "", at: "", bytes: 0 };
  }
  try {
    if (!store || typeof store.snapshotDb !== "function") {
      throw new Error("this build cannot save a snapshot");
    }
    return await store.snapshotDb(label);
  } catch (error) {
    throw new RestorePointError(String(error?.message || error || "unknown error"),
      { label, action });
  }
}

// Snapshot, then write. The write callback never runs when the snapshot fails.
export async function withRestorePoint(store, label, write, action = "changed") {
  const snapshot = await requireSnapshot(store, label, action);
  return await write(snapshot);
}

// What the owner reads when a write is refused. The first sentence says nothing
// changed, the second names the storage reason, the last says what to try.
export function restorePointMessage(error, action = "changed") {
  const reason = String(error?.reason || error?.message || error || "").trim();
  const verb = action || "changed";
  return `Nothing was ${verb}. The restore point could not be saved`
    + `${reason ? `: ${reason}` : ""}. The data on this device is unchanged. `
    + "Free up space in this browser or allow storage for this site, then try again.";
}

export function deleteAccountSafely(store, id, label) {
  return withRestorePoint(store, label, () => store.deleteAccount(id), "deleted");
}

export function deleteHoldingSafely(store, id, label) {
  return withRestorePoint(store, label, () => store.deleteHolding(id), "deleted");
}

export function deleteTransactionSafely(store, id, label) {
  return withRestorePoint(store, label, () => store.deleteFact(id), "deleted");
}

export function deleteTransactionsSafely(store, ids, label) {
  return withRestorePoint(store, label, () => store.deleteFacts(ids), "deleted");
}

export function deleteAccountTransactionsSafely(store, accountId, label) {
  return withRestorePoint(store, label, () => store.deleteAllFacts(accountId), "deleted");
}

export function deleteLockerSafely(store, id, label) {
  return withRestorePoint(store, label, () => store.deleteLocker(id), "deleted");
}

export function mergeDuplicateFactsSafely(store, accountId, label) {
  return withRestorePoint(store, label,
    () => store.mergeDuplicateFacts(accountId), "deleted");
}

export function clearDatabaseSafely(store, label) {
  return withRestorePoint(store, label, () => store.clearAll(), "cleared");
}

export function replaceHoldingsSafely(store, { assetId, rows, asOf = "", opts = {}, label }) {
  return withRestorePoint(store, label,
    () => store.replaceHoldings(assetId, rows, asOf, opts), "replaced");
}

function fileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

// What the encrypted-import dialog says it will replace. Sample data is only a
// view, so naming the hidden real database is the difference between a
// considered replacement and an accident.
export function sealedImportNotice({ demo = false, present = false, bytes = 0 } = {}) {
  if (demo && present) {
    return "The sample portfolio is only a view. This file replaces the real "
      + `database stored in this browser (${fileSize(bytes)}). A snapshot of it `
      + "is saved first, so you can restore it from Settings.";
  }
  if (demo) {
    return "The sample portfolio is only a view. There is no real database on "
      + "this device yet, so this file becomes it.";
  }
  if (!present) return "There is no database on this device yet. This file becomes it.";
  return `This replaces the database in this browser (${fileSize(bytes)}). `
    + "A snapshot of it is saved first, so you can restore it from Settings.";
}

// The receipt after an import whose automatic consolidation was blocked. The
// import is on disk; only the cost merge is missing.
export function importSavedMessage(reason = "") {
  return "The import is saved. The cost records were not consolidated: the "
    + `restore point could not be saved${reason ? `: ${reason}` : ""}. `
    + "Free up space in this browser or allow storage for this site, then choose "
    + "Consolidate across demats again.";
}

// How many local snapshots a browser keeps, and which ones a bulk delete should
// remove. Snapshots are sealed copies of the whole database, so a few of them is
// tens of megabytes of storage on a phone: the limit is a setting, not a
// constant, and four is the default because that is enough to undo a bad import.
//
// Pure: the caller passes the stored value and the list, so this is testable
// without a browser.

export const KEEP_DEFAULT = 4;
export const KEEP_OPTIONS = [3, 4, 6, 12, 24];
export const KEEP_KEY = "bp.snapshots.keep";

/** A stored limit, or the default when the value is missing or not offered. */
export function clampKeep(value) {
  const n = Number(value);
  return KEEP_OPTIONS.includes(n) ? n : KEEP_DEFAULT;
}

/** Read the limit from a Storage object. A blocked storage reads as the default. */
export function readKeep(storage) {
  try {
    return clampKeep(storage?.getItem(KEEP_KEY));
  } catch { return KEEP_DEFAULT; }
}

/** Keys past the limit, newest first, ready to delete. */
export function keysToPrune(list, keep) {
  const n = clampKeep(keep);
  return (list || []).slice(n).map((x) => x?.key).filter(Boolean);
}

/**
 * Keys to delete after writing `newKey`. The new snapshot is never in the
 * result, even when a clock rollback sorts it below the cut. The caller keeps
 * the new key plus the newest `keep - 1` others, so a failed clock cannot
 * delete the version the write just reported.
 */
export function keysToPruneAfterWrite(list, newKey, keep) {
  const n = clampKeep(keep);
  return (list || [])
    .filter((x) => x?.key && x.key !== newKey)
    .slice(Math.max(0, n - 1))
    .map((x) => x.key);
}

/** Every key in a selection that still exists. A stale key must not be deleted. */
export function selectedKeys(list, selected) {
  const have = new Set((list || []).map((x) => x?.key).filter(Boolean));
  return [...(selected || [])].filter((key) => have.has(key));
}

/** Are all of these rows selected? An empty list is not "all". */
export function allSelected(list, selected) {
  const keys = (list || []).map((x) => x?.key).filter(Boolean);
  if (!keys.length) return false;
  const sel = new Set(selected || []);
  return keys.every((key) => sel.has(key));
}

/** Add or remove one key, returning a new set. */
export function toggleKey(selected, key) {
  const next = new Set(selected || []);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/**
 * Which keys a bulk delete may remove. The live database is a different key
 * entirely, so it can never be in this list; what this protects is the last
 * snapshot, because a ledger with no local version and no off-device copy has
 * nothing to fall back to. The newest row is the one kept.
 * @param {Array<{key:string}>} list newest first, as listDbSnapshots returns it
 * @param {Set<string>|Array<string>} selected
 * @returns {{keys: string[], kept: string}}
 */
export function deletableKeys(list, selected) {
  const rows = Array.isArray(list) ? list.filter((x) => x && x.key) : [];
  const picked = selectedKeys(rows, selected);
  if (!picked.length) return { keys: [], kept: "" };
  const left = rows.map((x) => x.key).filter((key) => !picked.includes(key));
  if (left.length) return { keys: picked, kept: "" };
  const kept = rows[0].key;
  return { keys: picked.filter((key) => key !== kept), kept };
}

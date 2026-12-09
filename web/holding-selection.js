// Selecting holdings on an account page, and deleting the ticked rows in one
// action. The page owns the ticks and the cards; this module owns the count,
// the words the confirm uses, and the one-snapshot-then-loop. A holding lives
// only inside its account, so every id is checked against that account's rows
// before anything is written.

export function selectedHoldings(rows, selected) {
  const wanted = new Set([...(selected || [])].map(String));
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || !wanted.has(String(row.id)) || seen.has(String(row.id))) continue;
    seen.add(String(row.id));
    out.push(row);
  }
  return out;
}

export function holdingSelectionSummary(rows, selected) {
  const picked = selectedHoldings(rows, selected);
  return { ids: picked.map((row) => String(row.id)), count: picked.length };
}

export function holdingDeleteBarText(count) {
  if (!count) return "Delete selected";
  return `Delete ${count} holding${count === 1 ? "" : "s"}`;
}

export function holdingDeleteConfirmText(count) {
  return `Delete ${count} holding${count === 1 ? "" : "s"}? `
    + "The units, cost and terms on those rows go with them. "
    + "A snapshot of the database is taken first, so this can be restored from Settings.";
}

/**
 * One snapshot, then one deleteHolding per ticked id. A row that vanished
 * between the render and the press is dropped. A failure stops the loop and
 * names the id, so the page can say which row is still there.
 *
 * @param {{store: object, assetId: string, ids: Array<string|number>, label?: string}} args
 */
export async function bulkDeleteHoldings({ store, assetId, ids, label = "" }) {
  const wanted = [...new Set((ids || []).map(String).filter(Boolean))];
  if (!assetId || !wanted.length) {
    return { deleted: [], missing: wanted, failed: null, remaining: [],
      snapshot: null, snapshotError: "" };
  }
  const before = await store.listHoldings(assetId);
  const present = selectedHoldings(before, wanted).map((row) => String(row.id));
  const missing = wanted.filter((id) => !present.includes(id));
  if (!present.length) {
    return { deleted: [], missing, failed: null, remaining: [],
      snapshot: null, snapshotError: "" };
  }
  const snapshotLabel = label || `Before deleting ${present.length} `
    + `holding${present.length === 1 ? "" : "s"}`;
  let snapshot = null;
  try {
    // A delete without a restore point is not a safe delete. If the snapshot
    // cannot be written, nothing is removed and the page says why.
    if (typeof store.snapshotDb !== "function") {
      throw new Error("no snapshot store");
    }
    snapshot = await store.snapshotDb(snapshotLabel);
  } catch (error) {
    return { deleted: [], missing, failed: null, remaining: present,
      snapshot: null, snapshotError: String(error?.message || error),
      blocked: "snapshot" };
  }
  const deleted = [];
  for (let index = 0; index < present.length; index += 1) {
    const id = present[index];
    try {
      await store.deleteHolding(id);
      deleted.push(id);
    } catch (error) {
      return { deleted, missing, failed: id, error: String(error?.message || error),
        remaining: present.slice(index + 1), snapshot, snapshotError: "" };
    }
  }
  return { deleted, missing, failed: null, remaining: [], snapshot, snapshotError: "" };
}

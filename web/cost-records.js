// A cost record is what was paid for lots that sit in a demat. It is not an
// account and not an asset, so it never becomes an asset row. The only thing
// its own portfolio page owes the reader is a task when the record is not
// attached to a live demat yet, and that task has to name the account it would
// join. The Assets page lists assets, so it renders no task.
//
// Pure: the page passes the accounts and their rows; nothing here reads storage.

import { bondHomeResult } from "./bonds.js";
import { categoryOf, isFundAccount } from "./assets.js";
import { costIdentity } from "./recon.js";
import { boId } from "./bo-id.js";
import { accountIdentity, identityMatch } from "./identity-ladder.js";

export const NO_DEMAT_SENTENCE = "No demat account holds its bonds.";

function metaOf(asset) {
  if (asset?.meta && typeof asset.meta === "object") return asset.meta;
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch { return {}; }
}

// The same test assetValue and assetSections use. A cost record is marked in
// meta, not by category, so every reader parses the column the same way.
export function isCostRecord(asset) {
  return !!metaOf(asset).cost_only;
}

// A fund folio is a demat-shaped account that holds units, never bonds. It can
// never be the account a bond cost record joins.
export function liveDemats(assets) {
  return (assets || []).filter((asset) => categoryOf(asset) === "demat"
    && !isFundAccount(asset) && !isCostRecord(asset));
}

// Attached means the stored link resolves to a current, non-fund demat. A
// linked_label is only prose: the label can outlive the account it named, so it
// is never evidence that the record is attached.
export function unattachedCostRecords(assets) {
  const live = new Set(liveDemats(assets).map((account) => account.id));
  return (assets || []).filter((asset) => isCostRecord(asset)
    && categoryOf(asset) === "bonds"
    && !(metaOf(asset).linked_asset && live.has(metaOf(asset).linked_asset)));
}

function rowsOf(source, id) {
  if (source instanceof Map) return source.get(id) || [];
  return source?.[id] || [];
}

const isinOf = (row) => String(row?.security_id || "").trim().toUpperCase();
const hasUnits = (row) => row?.quantity === null || row?.quantity === undefined
  || Number(row.quantity) > 0;

// A disposed row or a closed position is history. `bondHomeOf` checks units on
// positions but not disposal, so the page filters first.
const liveRows = (rows) => (rows || []).filter((row) =>
  !row?.disposed_at && hasUnits(row));

function liveIsins(rows) {
  const out = new Set();
  for (const row of liveRows(rows)) {
    const isin = isinOf(row);
    if (isin) out.add(isin);
  }
  return out;
}

// Distinct ISINs a demat holds from the record. A printed demat number is only
// a hint: an account that holds none of the bonds is not the account the
// record can sit in.
function heldCount(dematId, isins, positionsOf) {
  const seen = new Set();
  for (const row of positionsOf.get(dematId) || []) {
    const isin = isinOf(row);
    if (isins.has(isin)) seen.add(isin);
  }
  return seen.size;
}

/**
 * One task per unattached cost record, in the order the page lists them.
 * `target` is the live demat the record's bonds sit in, found the way the rest
 * of the app finds it: the stored link, the demat number, a UCID or client code
 * a demat carries, then a majority of the ISINs. It is null when the link is
 * weak or two demats are plausible. `targets` lists every demat that holds at
 * least one lot or carries the record's client key, so the page can ask the
 * person instead of guessing; it is empty when none does. `empty` lists the
 * choices that carry its client key but hold none of its bonds.
 *
 * @param {{assets?: Array<object>,
 *   lots?: Map<string, Array<object>>|object,
 *   positions?: Map<string, Array<object>>|object}} input
 * @returns {Array<{record: object, target: object|null, targets: Array<object>,
 *   empty: Array<object>}>}
 */
export function costRecordTasks({ assets = [], lots = new Map(),
  positions = new Map() } = {}) {
  const demats = liveDemats(assets);
  if (!demats.length) return unattachedCostRecords(assets)
    .map((record) => ({ record, target: null, targets: [], empty: [] }));
  const positionsOf = new Map();
  for (const demat of demats) {
    // A disposed row is history and must not pull a cost record back onto the
    // account.
    const rows = (positions instanceof Map
      ? positions.get(demat.id) : positions?.[demat.id]) || [];
    positionsOf.set(demat.id, liveRows(rows));
  }
  return unattachedCostRecords(assets).map((record) => {
    const rows = rowsOf(lots, record.id);
    const isins = liveIsins(rows);
    const home = bondHomeResult(rows, record, demats, positionsOf);
    const printed = accountIdentity(record);
    const clientKey = printed.ucid || printed.clientId;
    let target = demats.find((demat) => demat.id === home.id) || null;
    // A home whose identity names another holder is a refusal, not a target,
    // even when the ISIN overlap is strong.
    if (target && costIdentity(record, target).state === "foreign") target = null;
    // A printed demat number can name an account that holds none of the
    // record's bonds. That is the no-account case, not an attach. A UCID or
    // client code is a different fact: it is the same client, so it stands
    // even before the first holdings report fills that demat.
    if (target && home.reason !== "client"
      && heldCount(target.id, isins, positionsOf) === 0) target = null;
    const targets = demats
      .map((demat) => ({ demat, hits: heldCount(demat.id, isins, positionsOf),
        identity: !!clientKey && !!identityMatch(printed, demat) }))
      .filter((row) => row.hits > 0 || row.identity)
      .sort((a, b) => Number(b.identity) - Number(a.identity) || b.hits - a.hits);
    return {
      record,
      target,
      targets: targets.map((row) => row.demat),
      // The key-carrying demat can be a choice while holding none of the
      // record's bonds. The chooser sentence must not claim otherwise.
      empty: targets.filter((row) => !row.hits).map((row) => row.demat),
    };
  });
}

// The sentence above the choice buttons. Two demats holding bonds keep the old
// wording. When a choice carries the record's client key but none of its bonds,
// say that instead of claiming it holds some.
export function costTaskChoiceLine(choices = [], empty = []) {
  if ((choices || []).length <= 1) return "";
  if (!(empty || []).length) {
    return "More than one demat holds some of its bonds. Choose one:";
  }
  if (empty.length === choices.length) {
    return "More than one demat can take it. Every demat here carries its key but "
      + "holds none of its bonds. Choose one:";
  }
  // The other choice can carry the key too, so name one of them, not "the one".
  return "More than one demat can take it. One of these demats carries its key but "
    + "holds none of its bonds. Choose one:";
}

// The sentence the task block leads with. Singular when one record waits,
// plural when several do; both say what the record is in one line.
export function costRecordSentence(count) {
  if (Number(count) === 1) {
    return "A cost record has no account. It holds what you paid, so the gain can be shown.";
  }
  return `${Number(count) || 0} cost records have no account. `
    + "They hold what you paid, so the gain can be shown.";
}

// "Attach to Demat · Account Holder · …3122": the account's own label, with the
// account tail only when the label does not already carry it.
export function attachActionLabel(account) {
  const label = String(account?.label || "").trim() || "Demat";
  const id = boId(account?.number || "");
  const tail = id.kind === "bo" ? id.boId.slice(-4) : "";
  return `Attach to ${label}${tail && !label.includes(tail) ? ` · …${tail}` : ""}`;
}

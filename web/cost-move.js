// Moving a cost file from one demat to another. The lots do not move: the file
// stays one record and only its home changes, so no holding row is written,
// duplicated or deleted. A move is reversible by pointing the file back.
//
// Pure: the caller passes the accounts and their rows. The store write lives in
// db.js.

import { categoryOf, isFundAccount } from "./assets.js";
import { dayLabel } from "./dates.js";

const metaOf = (asset) => {
  if (asset?.meta && typeof asset.meta === "object") return asset.meta;
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch (e) { return {}; }
};

const isinOf = (row) => String(row?.security_id || "").trim().toUpperCase();
const live = (row) => !row?.disposed_at
  && (row?.quantity === null || row?.quantity === undefined
    || Number(row.quantity) > 0);

/** The report's own date, then the broker's, then the import day. */
export function costSourceDate(asset) {
  const meta = metaOf(asset);
  return String(meta.cost_as_of || meta.broker_as_of || meta.cost_at || "");
}

/** The distinct live ISINs a cost file holds. */
export function costFileIsins(lots = []) {
  const out = new Set();
  for (const lot of lots || []) {
    if (!live(lot)) continue;
    const isin = isinOf(lot);
    if (isin) out.add(isin);
  }
  return out;
}

function overlapWithTarget(isins, targetCosts) {
  for (const entry of targetCosts || []) {
    if (!entry?.account) continue;
    const theirs = costFileIsins(entry.lots);
    const shared = [...isins].filter((isin) => theirs.has(isin));
    if (shared.length) return { account: entry.account, shared };
  }
  return null;
}

/**
 * Plan a move of one cost file to another demat.
 * @param {{source?: object, sourceLots?: Array<object>, target?: object,
 *   targetRows?: Array<object>,
 *   targetCosts?: Array<{account: object, lots: Array<object>}>,
 *   fromAccount?: object|null}} input
 * @returns {{ok: boolean, reason?: string, message?: string, source?: object,
 *   target?: object, count?: number, isins?: string[], date?: string,
 *   sourceLabel?: string, targetLabel?: string}}
 */
export function moveCostPlan({ source = null, sourceLots = [], target = null,
  targetRows = [], targetCosts = [], fromAccount = null } = {}) {
  const no = (reason, message) => ({ ok: false, reason, message, source, target });
  if (!source || categoryOf(source) !== "bonds") {
    return no("no-source", "That cost file is no longer here.");
  }
  if (!target) return no("no-target", "Choose the demat account this cost belongs to.");
  if (categoryOf(target) !== "demat" || isFundAccount(target)) {
    return no("not-demat", `${target.label || "That account"} is not a demat account.`);
  }
  const home = String(metaOf(source).linked_asset || "");
  if (source.id === target.id || home === target.id) {
    return no("same-account", "The cost file already belongs to that account.");
  }
  const lots = (sourceLots || []).filter(live);
  const isins = costFileIsins(lots);
  if (!lots.length || !isins.size) {
    return no("no-lots", `${source.label || "That cost file"} holds no live lots to move.`);
  }
  // The target's own rows are a cost base too. Writing a file onto them would
  // create two answers for one bond, and the file would sit unused.
  const targetLive = (targetRows || []).filter(live);
  for (const isin of isins) {
    const hit = targetLive.filter((row) => isinOf(row) === isin
      && row.cost_paise !== null && row.cost_paise !== undefined);
    if (!hit.length) continue;
    const labels = [...new Set(hit.map((row) => String(row.label || "").trim() || isin))]
      .slice(0, 3).join(", ");
    return no("target-cost", `${target.label || "The target account"} already holds cost `
      + `on its own rows for ${labels}. Nothing was moved, so the two cost bases cannot `
      + `double up.`);
  }
  const other = overlapWithTarget(isins, targetCosts.filter((entry) =>
    entry?.account?.id && entry.account.id !== source.id));
  if (other) {
    const one = other.shared.length === 1;
    return no("overlap", `${target.label || "The target account"} already holds cost for `
      + `${one ? "this bond" : `${other.shared.length} of these bonds`} from `
      + `${other.account.label || other.account.id}. Nothing was moved, so the two cost `
      + `files cannot double up.`);
  }
  return {
    ok: true, source, target, count: lots.length, isins: [...isins],
    date: costSourceDate(source),
    sourceLabel: String(fromAccount?.label || homeLabel(source, fromAccount)
      || source.label || source.id || "the cost file"),
    targetLabel: String(target.label || target.id || "the demat"),
  };
}

const homeLabel = (source, fromAccount) =>
  fromAccount?.label || (metaOf(source).linked_label
    ? String(metaOf(source).linked_label).split(" + ")[0] : "");

const lotWord = (n) => `${n} cost lot${Number(n) === 1 ? "" : "s"}`;

/** The sentence a person reads before pressing Move. */
export function moveSentence(plan) {
  if (!plan?.ok) return plan?.message || "";
  const when = plan.date ? ` (as of ${dayLabel(plan.date)})` : "";
  return `Move ${lotWord(plan.count)}${when} from ${plan.sourceLabel} to `
    + `${plan.targetLabel}? Both accounts keep every holding row; only the cost's `
    + `home changes.`;
}

/** What the move did, in one line. */
export function moveReceipt(plan) {
  if (!plan?.ok) return plan?.message || "";
  return `Moved ${lotWord(plan.count)} from ${plan.sourceLabel} to `
    + `${plan.targetLabel}. No holding row changed.`;
}

// A dealer report that filled cost into a demat's own rows is still a file with
// a name and a date. This module keeps that identity in a setting, so the report
// can be listed beside the separate cost files and moved like one: the cost is
// copied into a cost file and the demat rows keep only what the statement said.
//
// Pure: the caller passes the accounts, rows and stored sources.

import { categoryOf, isFundAccount } from "./assets.js";
import { dayLabel } from "./dates.js";

export const COST_SOURCES_PREFIX = "bp.cost.sources.";
export const BACKFILL_REFUSAL = "This report was written into the account before its "
  + "file was recorded, so the app cannot tell which rows it priced. "
  + "Re-import the file to make it movable.";

export function costSourcesKey(assetId) {
  return `${COST_SOURCES_PREFIX}${String(assetId || "")}`;
}

const metaOf = (asset) => {
  if (asset?.meta && typeof asset.meta === "object") return asset.meta;
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch (e) { return {}; }
};
const isinOf = (row) => String(row?.security_id || "").trim().toUpperCase();
const live = (row) => !row?.disposed_at
  && (row?.quantity === null || row?.quantity === undefined
    || Number(row.quantity) > 0);

function hash(text) {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
}

const cleanEntry = (entry) => {
  const isins = [...new Set((entry?.isins || []).map((isin) =>
    String(isin || "").trim().toUpperCase()).filter(Boolean))];
  if (!entry || !isins.length) return null;
  return {
    id: String(entry.id || `dealer-${hash(`${entry.asOf}|${entry.file}|${entry.label}`)}`),
    label: String(entry.label || "Dealer report"),
    file: String(entry.file || ""),
    asOf: String(entry.asOf || ""),
    holder: String(entry.holder || ""),
    ucid: String(entry.ucid || ""),
    isins,
    at: String(entry.at || ""),
    origin: entry.origin === "backfill" ? "backfill"
      : entry.origin === "import" ? "import" : "",
  };
};

/** Bundles in a plan that change no row and still supply cost. A dealer file
 * beside a writing cashflow file keeps its source. */
export function noWorkSourceBundles(bundles = [], hasWork = () => false) {
  return (bundles || []).filter((bundle) => bundle && bundle.family
    && bundle.family !== "cas" && bundle.targetId
    && !hasWork(bundle.plan) && !bundle.plan?.identityChange);
}

/**
 * The sources a mixed plan records for its quiet dealer files. The apply step
 * runs this same list, so a writing file does not hide a dealer file's source.
 * @param {{bundles?: Array<object>, hasWork?: Function, accounts?: Array<object>,
 *   existingOf?: Function, labelOf?: Function}} input
 * @returns {Promise<Array<{targetId: string, entry: object}>>}
 */
export async function quietSourceEntries({ bundles = [], hasWork = () => false,
  accounts = [], existingOf = async () => [], labelOf = (bundle) => bundle?.label || "" } = {}) {
  const out = [];
  for (const bundle of noWorkSourceBundles(bundles, hasWork)) {
    const account = (accounts || []).find((item) => item.id === bundle.targetId);
    if (!account || !sourceRecordableAccount(account)) continue;
    const entry = importSourceEntry({
      bundle: { ...bundle, holder: bundle.holder || account.holder || "" },
      label: labelOf(bundle),
    });
    if (!entry) continue;
    const existing = (await existingOf(bundle.targetId)) || [];
    const same = existing.some((source) => source.origin === "import"
      && source.file === entry.file && source.asOf === entry.asOf
      && source.label === entry.label);
    if (!same) out.push({ targetId: bundle.targetId, entry });
  }
  return out;
}

/**
 * True for an account a broker file created, not a depositary statement. The
 * flag is the strongest evidence; the source pair covers accounts written
 * before the flag existed.
 */
export function brokerCreatedAccount(account) {
  const meta = metaOf(account);
  if (String(meta.broker_only || "") === "1") return true;
  const identity = String(meta.identity_source || "").trim().toLowerCase();
  const holdings = String(meta.holdings_source || "").trim().toLowerCase();
  if (identity === "cas" || holdings === "cas") return false;
  if (identity) return true;
  return !!holdings;
}

/**
 * True when a broker source exists but neither identity nor holdings names a
 * depositary statement. The safe answer is no locked row: ask for the file
 * again rather than claim the rows can be split.
 */
export function brokerCreatedUncertain(account) {
  const meta = metaOf(account);
  if (brokerCreatedAccount(account)) return false;
  const identity = String(meta.identity_source || "").trim().toLowerCase();
  const holdings = String(meta.holdings_source || "").trim().toLowerCase();
  if (identity === "cas" || holdings === "cas") return false;
  return !!(meta.cost_source || meta.cost_file || meta.broker_source);
}

/** True when this account can own a dealer file written into statement rows. */
export function sourceRecordableAccount(account) {
  return !brokerCreatedAccount(account) && !brokerCreatedUncertain(account);
}

/** The stored list, or [] for an empty or damaged setting. */
export function parseCostSources(raw) {
  try {
    const list = JSON.parse(raw || "[]");
    return (Array.isArray(list) ? list : []).map(cleanEntry).filter(Boolean);
  } catch (e) {
    return [];
  }
}

/**
 * Add one source. An ISIN belongs to the report that wrote its cost last, so a
 * newer source takes it from every older one. Re-recording the same source
 * unions its bonds instead of losing the ones it no longer priced.
 */
export function mergeCostSource(list, entry) {
  const next = cleanEntry(entry);
  if (!next) return (list || []).map(cleanEntry).filter(Boolean);
  const out = [];
  for (const item of list || []) {
    const prior = cleanEntry(item);
    if (!prior || prior.id === next.id) continue;
    prior.isins = prior.isins.filter((isin) => !next.isins.includes(isin));
    if (prior.isins.length) out.push(prior);
  }
  const same = (list || []).map(cleanEntry).find((item) => item?.id === next.id);
  if (same) {
    next.isins = [...new Set([...same.isins, ...next.isins])];
    // A recorded import is stronger evidence than a backfill. Once the file has
    // been recorded, it stays movable even if the same marker was synthesized
    // earlier.
    if (same.origin === "import" || next.origin === "import") next.origin = "import";
  }
  out.push(next);
  return out;
}

/** The ISINs a broker plan wrote cost for. */
export function pricedIsins(plan) {
  const out = new Set();
  for (const decision of plan?.decisions || []) {
    const isin = String(decision?.isin || "").trim().toUpperCase();
    if (!isin) continue;
    const changes = (decision.changes || []).some((change) =>
      change?.group === "cost" && ["cost", "purchase"].includes(change.field));
    const added = decision.action === "add"
      && (decision.next?.costPaise ?? decision.next?.cost_paise) !== null
      && (decision.next?.costPaise ?? decision.next?.cost_paise) !== undefined;
    if (changes || added) out.add(isin);
  }
  return [...out];
}

/** The ISINs a parsed dealer file prices, whether or not they changed a row. */
export function reportPricedIsins(rows = []) {
  const out = new Set();
  for (const row of rows || []) {
    const isin = String(row?.isin || row?.security_id || "").trim().toUpperCase();
    if (!isin) continue;
    const cost = row?.cost_paise ?? row?.costPaise;
    if (cost !== null && cost !== undefined) out.add(isin);
  }
  return [...out];
}

/**
 * The marker a broker import records. It names the file's own costed rows, so a
 * re-import that changes nothing still proves which report the money came from.
 */
export function importSourceEntry({ bundle = null, label = "", created = false } = {}) {
  if (!bundle || created) return null;
  const isins = reportPricedIsins(bundle.rows || []);
  if (!isins.length) return null;
  return {
    label: String(label || bundle.label || "Dealer report"),
    file: String(bundle.base?.name || bundle.file || ""),
    asOf: String(bundle.asOf || ""),
    holder: String(bundle.holder || ""),
    ucid: bundle.family === "motilal" ? String(bundle.accountKey || "") : "",
    isins,
    origin: "import",
  };
}

/**
 * An account that already holds costed rows but has no stored source predates
 * the marker. The account's own `cost_source`, file and date are the evidence
 * left, so the backfill names that report and the rows it priced.
 */
export function backfillSource(account, rows) {
  const meta = metaOf(account);
  // A broker-created account holds the broker's own rows. There is no separate
  // dealer file written into a statement, so there is nothing to move.
  if (!sourceRecordableAccount(account)) return null;
  // Only a named dealer source can be backfilled. Costed rows with no source
  // are a hand-entered price, not a file that can be moved.
  if (!meta.cost_source && !meta.cost_file && !meta.broker_source) return null;
  const costed = (rows || []).filter((row) => live(row)
    && String(row.category || "").toLowerCase() === "bond"
    && row.cost_paise !== null && row.cost_paise !== undefined);
  if (!costed.length) return null;
  const label = String(meta.cost_source
    || (meta.broker_source ? `${meta.broker_source} report` : "Dealer report"));
  const asOf = String(meta.cost_as_of || meta.broker_as_of || meta.holdings_as_of || "");
  const file = String(meta.cost_file || "");
  const isins = costed.map(isinOf).filter(Boolean);
  if (!isins.length) return null;
  return cleanEntry({
    id: `dealer-${hash(`${asOf}|${file}|${label}`)}`,
    label, file, asOf,
    holder: String(meta.report_holder || account?.holder || meta.holder || ""),
    ucid: String(meta.ucid || ""),
    isins,
    origin: "backfill",
  });
}

/** Sources as a plain list for overlap checks. */
export function sourceIsins(sources) {
  return (sources || []).map((source) => ({
    id: String(source?.id || source?.account?.id || ""),
    label: String(source?.label || source?.account?.label || "another file"),
    isins: new Set((source?.isins || []).map((isin) =>
      String(isin || "").trim().toUpperCase()).filter(Boolean)),
  }));
}

/**
 * Plan moving a report written into a demat's own rows. The target must hold
 * every bond, and must not already carry cost for any of them.
 * @returns {{ok: boolean, reason?: string, message?: string, count?: number,
 *   isins?: string[], date?: string, sourceLabel?: string,
 *   sourceAccountLabel?: string, targetLabel?: string}}
 */
export function dealerMovePlan({ entry = null, sourceAccount = null,
  sourceRows = [], target = null, targetRows = [], targetSources = [] } = {}) {
  const no = (reason, message) => ({ ok: false, reason, message });
  if (!entry) return no("no-source", "That dealer file is no longer here.");
  if (entry.origin !== "import") {
    return no("unrecorded-source", BACKFILL_REFUSAL);
  }
  if (!target) return no("no-target", "Choose the demat account this cost belongs to.");
  if (categoryOf(target) !== "demat" || isFundAccount(target)) {
    return no("not-demat", `${target.label || "That account"} is not a demat account.`);
  }
  if (sourceAccount?.id === target.id) {
    return no("same-account", "The dealer file already belongs to that account.");
  }
  const isins = new Set((entry.isins || []).map((isin) =>
    String(isin || "").trim().toUpperCase()).filter(Boolean));
  const lots = (sourceRows || []).filter((row) => live(row)
    && row.cost_paise !== null && row.cost_paise !== undefined
    && isins.has(isinOf(row)));
  if (!lots.length) return no("no-lots", "This dealer file has no cost rows to move.");
  const theirs = sourceIsins(targetSources);
  const targetLive = (targetRows || []).filter(live);
  for (const isin of isins) {
    const rows = targetLive.filter((row) => isinOf(row) === isin);
    if (!rows.length) {
      const label = lots.find((row) => isinOf(row) === isin)?.label || isin;
      return no("no-holding", `${target.label || "The target account"} does not hold `
        + `${label}. Import its statement first.`);
    }
    if (rows.some((row) => row.cost_paise !== null && row.cost_paise !== undefined)) {
      const labels = [...new Set(rows
        .filter((row) => row.cost_paise !== null && row.cost_paise !== undefined)
        .map((row) => String(row.label || "").trim() || isin))].slice(0, 3).join(", ");
      return no("overlap", `${target.label || "The target account"} already holds cost `
        + `on its own rows for ${labels}. Nothing was moved, so the two cost bases cannot `
        + `double up.`);
    }
    const other = theirs.find((source) => source.isins.has(isin));
    if (other) {
      return no("overlap", `${target.label || "The target account"} already holds cost `
        + `for this bond from ${other.label}. Nothing was moved.`);
    }
  }
  return {
    ok: true, count: lots.length, isins: [...isins], date: String(entry.asOf || ""),
    sourceLabel: String(entry.label || "Dealer report"),
    sourceAccountLabel: String(sourceAccount?.label || sourceAccount?.id || "the account"),
    targetLabel: String(target.label || target.id || "the demat"),
  };
}

const lotWord = (n) => `${n} lot${Number(n) === 1 ? "" : "s"}`;

/** The sentence before pressing Move on a report written into the rows. */
export function dealerMoveSentence(plan) {
  if (!plan?.ok) return plan?.message || "";
  const when = plan.date ? ` (as of ${dayLabel(plan.date)})` : "";
  return `Move the ${plan.sourceLabel} cost, ${lotWord(plan.count)}${when}, from `
    + `${plan.sourceAccountLabel} to ${plan.targetLabel}? `
    + `The ${plan.sourceAccountLabel} rows keep their units and value.`;
}

/** What the move did. */
export function dealerMoveReceipt(plan) {
  if (!plan?.ok) return plan?.message || "";
  return `Moved the ${plan.sourceLabel} cost, ${lotWord(plan.count)}, from `
    + `${plan.sourceAccountLabel} to ${plan.targetLabel}. `
    + `The ${plan.sourceAccountLabel} rows keep their units and value.`;
}

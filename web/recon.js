// The bond audit. Two sources describe the same position and neither is
// complete: a seller report knows what was paid and when, a depository statement
// knows what is still held. This compares them per ISIN and returns a verdict.
// It never edits a number, and it never moves money between sources.
//
// The caller passes one demat account at a time. The same ISIN in two accounts is
// two owners, not a duplicate, so merging them before the comparison would hide
// exactly the error this exists to find. Pure: no storage, no network.

import { parseBondLabel } from "./bonds.js";
import { boId } from "./bo-id.js";

// What the verdict means, in the order a receipt should list them.
export const RECON_STATES = [
  "quantity_differs",
  "not_settled",
  "cost_missing",
  "in_transit",
  "matched",
  "closed",
];

const qty = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

function rowFor(map, isin) {
  if (!map.has(isin)) {
    map.set(isin, {
      isin, label: "", lotQty: 0, custodianQty: 0, lotCount: 0,
      costPaise: 0, costKnown: 0, maturity: "", firstPurchase: "",
      sources: [],
    });
  }
  return map.get(isin);
}

/**
 * One verdict per ISIN, from a seller's lots and a depository's positions.
 * @param {object} input
 * @param {Array<{security_id:string, label?:string, quantity:number,
 *   cost_paise?:number|null, purchase_date?:string}>} input.lots
 * @param {Array<{security_id:string, label?:string, quantity:number,
 *   maturity?:string}>} input.positions
 * @param {string} [input.today] ISO date; a maturity before it closes the lot
 * @param {string} [input.asOf] ISO date of the depository statement
 * @returns {Array<object>} lines, breaks first
 */
export function reconPositions({ lots = [], positions = [], today = "", asOf = "" } = {}) {
  const map = new Map();

  for (const lot of lots || []) {
    const isin = String(lot.security_id ?? "").trim().toUpperCase();
    if (!isin) continue;
    const row = rowFor(map, isin);
    const n = qty(lot.quantity);
    if (!n) continue;
    row.lotQty += n;
    row.lotCount += 1;
    if (lot.source && !row.sources.includes(lot.source)) row.sources.push(lot.source);
    if (lot.cost_paise !== null && lot.cost_paise !== undefined) {
      row.costPaise += Number(lot.cost_paise) || 0;
      row.costKnown += 1;
    }
    const bought = String(lot.purchase_date ?? "");
    if (bought && (!row.firstPurchase || bought < row.firstPurchase)) {
      row.firstPurchase = bought;
    }
    if (!row.label && lot.label) row.label = String(lot.label);
  }

  for (const position of positions || []) {
    const isin = String(position.security_id ?? "").trim().toUpperCase();
    if (!isin) continue;
    const row = rowFor(map, isin);
    row.custodianQty += qty(position.quantity);
    if (position.maturity) row.maturity = String(position.maturity);
    if (position.label) row.label = String(position.label);
  }

  const lines = [];
  for (const row of map.values()) {
    if (!row.lotQty && !row.custodianQty) continue;
    row.asOf = asOf;
    // A bond matured before the statement date is history, not a holding. Say so
    // before any quantity comparison, or the leftovers read as missing units.
    if (!row.maturity && row.label) {
      const parsed = parseBondLabel(row.label);
      if (parsed) row.maturity = parsed.maturity;
    }
    let state;
    if (row.maturity && today && row.maturity < today) {
      state = "closed";
    } else if (row.lotQty > 0 && row.custodianQty > 0) {
      state = row.lotQty === row.custodianQty ? "matched" : "quantity_differs";
    } else if (row.lotQty > 0) {
      // Bought, but not in the statement. If it was bought after the statement
      // date it is still settling; before it, something is genuinely missing.
      state = asOf && row.firstPurchase && row.firstPurchase > asOf
        ? "in_transit" : "not_settled";
    } else {
      state = "cost_missing";
    }
    lines.push({ ...row, state });
  }

  const rank = (s) => {
    const at = RECON_STATES.indexOf(s);
    return at < 0 ? RECON_STATES.length : at;
  };
  lines.sort((a, b) => rank(a.state) - rank(b.state) || a.isin.localeCompare(b.isin));
  return lines;
}

/**
 * Counts for a receipt line: "7 positions · 5 matched · 2 breaks".
 * A closed position is history and an in-transit purchase is expected, so
 * neither may read as a problem. The latest purchase date lets the card say
 * whether the statement is older than the trades it is being asked to explain.
 * @param {Array<object>} lines from reconPositions
 * @returns {{total:number, breaks:number, counts:object, costPaise:number,
 *   latestPurchase:string}}
 */
export function reconSummary(lines = []) {
  const counts = {};
  for (const state of RECON_STATES) counts[state] = 0;
  let costPaise = 0;
  let latestPurchase = "";
  for (const line of lines || []) {
    if (counts[line.state] === undefined) counts[line.state] = 0;
    counts[line.state] += 1;
    costPaise += Number(line.costPaise) || 0;
    const bought = String(line.firstPurchase || "");
    if (bought && bought > latestPurchase) latestPurchase = bought;
  }
  const breaks = (lines || []).filter((l) =>
    l.state !== "matched" && l.state !== "closed" && l.state !== "in_transit").length;
  return { total: (lines || []).length, breaks, counts, costPaise, latestPurchase };
}

// --- which cost side a demat may use ---------------------------------------
//
// A demat's own rows already say what was paid when a broker file filled them.
// Only a cost file that was explicitly attached, or whose printed identity
// agrees with this account, may stand in when they do not. Overlap alone is a
// coincidence: the same ISIN in a family can belong to another holder.

const metaOf = (asset) => {
  if (asset?.meta && typeof asset.meta === "object") return asset.meta;
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch (e) { return {}; }
};

const normName = (value) => String(value ?? "").toUpperCase()
  .replace(/\s+/g, " ").trim();

const identityOf = (asset) => {
  const meta = metaOf(asset);
  return {
    ucid: String(meta.ucid || "").trim(),
    clientKey: String(meta.clientKey || meta.client_id || asset?.clientKey || "").trim(),
    demat: boId(meta.demat || asset?.number || "").boId,
    holder: normName(asset?.holder || meta.holder),
    pan: String(meta.pan || asset?.pan || "").replace(/\s+/g, "").toUpperCase(),
  };
};

/**
 * How a cost portfolio's printed identity relates to one demat.
 * A match on any one of UCID, client key, demat number or holder is enough.
 * A printed value that disagrees with a value the demat carries is a refusal:
 * the portfolio belongs to someone else. A PAN both sides carry decides first:
 * the same PAN is the same holder, a different PAN is a different holder.
 * @returns {{state: "match"|"foreign"|"unknown", basis: string[], holder?: string}}
 */
export function costIdentity(portfolio, demat) {
  const mine = identityOf(portfolio);
  const theirs = identityOf(demat);
  if (mine.pan && theirs.pan) {
    return mine.pan === theirs.pan
      ? { state: "match", basis: ["PAN"] }
      : { state: "foreign", basis: ["PAN"],
          holder: String(portfolio?.holder || metaOf(portfolio).holder || "") };
  }
  const hits = [];
  if (mine.ucid && theirs.ucid && mine.ucid === theirs.ucid) hits.push("UCID");
  if (mine.clientKey && theirs.clientKey && mine.clientKey === theirs.clientKey) {
    hits.push("client key");
  }
  if (mine.demat && theirs.demat && mine.demat === theirs.demat) hits.push("demat");
  if (mine.holder && theirs.holder && mine.holder === theirs.holder) hits.push("holder");
  if (hits.length) return { state: "match", basis: hits };
  const foreign = [];
  if (mine.ucid && theirs.ucid && mine.ucid !== theirs.ucid) foreign.push("UCID");
  if (mine.clientKey && theirs.clientKey && mine.clientKey !== theirs.clientKey) {
    foreign.push("client key");
  }
  if (mine.holder && theirs.holder && mine.holder !== theirs.holder) foreign.push("holder");
  // A different demat number is not a holder claim: the same person can hold
  // two demats. It only fails to be a match.
  if (foreign.length) {
    return { state: "foreign", basis: foreign,
      holder: String(portfolio?.holder || metaOf(portfolio).holder || "") };
  }
  return { state: "unknown", basis: [] };
}

const isLiveLot = (row) => !row?.disposed_at
  && (row?.quantity === null || row?.quantity === undefined
    || Number(row.quantity) > 0);

/**
 * The cost side for one demat.
 * @param {{demat: object, ownRows?: Array<object>,
 *   portfolios?: Array<{account: object, lots: Array<object>}>, date?: string}} input
 * @returns {{kind: "own"|"portfolio"|"none", lots: Array<object>,
 *   sellers: Array<object>, date: string, foreign: Array<object>}}
 */
export function costSideForDemat({ demat = null, ownRows = [], portfolios = [],
  date = "" } = {}) {
  const dematMeta = metaOf(demat);
  const ownLabel = String(dematMeta.cost_source || dematMeta.cost_file || "");
  const ownCost = (ownRows || []).filter((row) => isLiveLot(row)
    && row.cost_paise !== null && row.cost_paise !== undefined);
  const foreign = [];
  const included = [];
  for (const entry of portfolios || []) {
    const account = entry?.account;
    if (!account) continue;
    const lots = (entry.lots || []).filter(isLiveLot);
    if (!lots.length) continue;
    // A file explicitly attached to another account is that account's, even
    // when a shared UCID or holder makes it look like this one's too.
    const linked = String(metaOf(account).linked_asset || "");
    if (linked && linked !== String(demat?.id || "")) continue;
    const verdict = costIdentity(account, demat);
    if (verdict.state === "foreign") {
      foreign.push({ seller: account, ...verdict });
      continue;
    }
    const explicit = linked === String(demat?.id || "");
    if (explicit || verdict.state === "match") included.push({ account, lots });
  }
  if (ownCost.length) {
    return { kind: "own", lots: ownCost, sellers: [], date: date || "",
      label: ownLabel, foreign };
  }
  if (included.length) {
    const lots = included.flatMap((entry) => entry.lots.map((lot) =>
      ({ ...lot, source: entry.account.id })));
    const first = metaOf(included[0].account);
    const when = String(first.cost_as_of || first.broker_as_of || "");
    const label = String(first.cost_source || first.cost_file
      || included[0].account.label || "");
    return { kind: "portfolio", lots, sellers: included.map((entry) => entry.account),
      date: when, label, foreign };
  }
  return { kind: "none", lots: [], sellers: [], date: "", label: "", foreign };
}

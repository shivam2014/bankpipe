// A payout report says what a bond will pay, never where it is held. Applying
// one is an enrichment of rows the account already has: no row is added and no
// quantity is touched. The caller chooses the account; this module only writes
// the schedule onto the matching ISINs and reports what had nowhere to land.

import { inferFace } from "./bonds.js";

const upper = (value) => String(value ?? "").trim().toUpperCase();
const isLive = (row) => row?.quantity === null || row?.quantity === undefined
  || Number(row.quantity) > 0;
const same = (left, right) => (left ?? null) === (right ?? null);
const numberOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

// A file can print one block per lot. The block that belongs to a row is the
// one whose invested amount or units agree with that row. A block that two
// facts point at differently, or that more than one block can claim, is left
// alone: a schedule for another lot is worse than no schedule at all.
function lotBlock(row, candidates) {
  const cost = numberOrNull(row.cost_paise);
  const quantity = numberOrNull(row.quantity);
  const byCost = cost === null ? [] : candidates.filter((group) => {
    const invested = numberOrNull(group.investment_paise);
    return invested !== null
      && Math.abs(invested - cost) <= Math.max(100, cost * 0.05);
  });
  const byUnits = quantity === null ? [] : candidates.filter((group) => {
    const units = numberOrNull(group.units);
    return units !== null && units === quantity;
  });
  const costPick = byCost.length === 1 ? byCost[0] : null;
  const unitsPick = byUnits.length === 1 ? byUnits[0] : null;
  if (costPick && unitsPick && costPick !== unitsPick) {
    return { reason: "conflict", costPick, unitsPick };
  }
  if (costPick || unitsPick) return { group: costPick || unitsPick };
  if (byCost.length > 1 || byUnits.length > 1) return { reason: "tie" };
  return { reason: "none" };
}

const REFUSAL_REASONS = {
  none: "no payout block matched its invested amount or units",
  tie: "more than one payout block matched it equally",
  conflict: "its invested amount and units point at different blocks",
  claim: "the same payout block matched more than one lot",
};

function lotName(row) {
  const label = String(row?.label || "").trim();
  const quantity = numberOrNull(row?.quantity);
  const units = quantity === null ? "" : `${quantity} unit${quantity === 1 ? "" : "s"}`;
  if (label && units) return `${label} (${units})`;
  return label || units || "the lot";
}

function refusalMessage(row, { reason, costPick, unitsPick } = {}) {
  const base = `${upper(row?.security_id)}: ${lotName(row)} was skipped; `;
  if (reason === "conflict") {
    const costFile = String(costPick?.sourceName || "").trim();
    const unitsFile = String(unitsPick?.sourceName || "").trim();
    if (costFile && unitsFile && costFile !== unitsFile) {
      return `${base}its invested amount is in ${costFile} and its units are in `
        + `${unitsFile}, which are different blocks.`;
    }
    if (costFile && unitsFile) {
      return `${base}two blocks in ${costFile} disagree on its invested amount and units.`;
    }
  }
  return `${base}${REFUSAL_REASONS[reason] || REFUSAL_REASONS.none}.`;
}

// Every field the schedule may write. `changed` is read from this list, so a
// re-import of the same file is measurable without comparing whole rows.
const PAYOUT_FIELDS = ["frequency", "payout_paise", "interest_date", "yield_bps",
  "future_interest_paise", "future_principal_paise", "principal_dates",
  "returned_paise", "returned_source", "purchase_date", "cost_paise"];

/** The live rows a payout file can enrich. Matured and sold rows are history. */
export function payoutPositions(positions = []) {
  return (positions || []).filter((row) => upper(row?.security_id) && isLive(row));
}

function payoutRow(row, group, today) {
  // Upcoming Payouts carries one row per date; the first on or after today is
  // the next interest. A cashflow block already names its next payout date.
  const next = (group.rows || []).find((item) => String(item.date || "") >= today)
    || (group.rows || [])[0] || group;
  const face = inferFace(row.cost_paise, row.quantity);
  const faceTotal = face && Number(row.quantity) > 0
    ? face * Number(row.quantity) * 100 : null;
  const priorReturned = Number(row.returned_paise) || 0;
  const returned = faceTotal && group.future_principal_paise !== null
    && group.future_principal_paise !== undefined
    ? Math.max(0, faceTotal - Number(group.future_principal_paise))
    : priorReturned;
  const principalDates = (group.principal_dates || []).join(",");
  return {
    ...row,
    frequency: next.frequency || group.frequency || row.frequency,
    payout_paise: next.amount_paise !== null && next.amount_paise !== undefined
      ? next.amount_paise : (group.amount_paise ?? row.payout_paise),
    interest_date: next.date || group.interest_date || row.interest_date,
    yield_bps: group.yield_pct !== null && group.yield_pct !== undefined
      ? Math.round(Number(group.yield_pct) * 100) : row.yield_bps,
    future_interest_paise: group.future_interest_paise ?? row.future_interest_paise,
    future_principal_paise: group.future_principal_paise ?? row.future_principal_paise,
    principal_dates: principalDates || row.principal_dates,
    returned_paise: returned,
    // Only claim this file as the source when it supplied a new return.
    returned_source: returned > priorReturned ? "cashflow" : row.returned_source,
    purchase_date: row.purchase_date || group.investment_date || "",
    cost_paise: row.cost_paise ?? group.investment_paise ?? null,
  };
}

// Which block belongs to which row. The writer and the preview share this, so
// the preview can never count a different assignment from the one saved.
function assignLots(positions, groups) {
  const byIsin = new Map();
  for (const group of groups || []) {
    const isin = upper(group?.isin);
    if (!isin) continue;
    if (!byIsin.has(isin)) byIsin.set(isin, []);
    byIsin.get(isin).push(group);
  }
  const isinOf = (row) => upper(row?.security_id);
  const live = new Set(payoutPositions(positions).map(isinOf));
  const unheld = [...byIsin.keys()].filter((isin) => !live.has(isin));

  // One ISIN can be one block covering the whole holding, or one block per
  // lot. Only the per-lot shape needs a choice; a single block keeps its old
  // meaning and lands on every row that holds the ISIN.
  const picks = new Map();
  const claims = new Map();
  const refusals = [];
  let lots = 0;
  (positions || []).forEach((row, index) => {
    if (!isLive(row)) return;
    const candidates = byIsin.get(isinOf(row));
    if (!candidates) return;
    lots += 1;
    const outcome = candidates.length === 1
      ? { group: candidates[0] } : lotBlock(row, candidates);
    if (!outcome.group) {
      refusals.push({ index, ...outcome });
      return;
    }
    picks.set(index, outcome.group);
    if (candidates.length === 1) return;
    if (!claims.has(outcome.group)) claims.set(outcome.group, []);
    claims.get(outcome.group).push(index);
  });
  // A block belongs to one lot. Two lots claiming the same block is not a
  // match, even when its amount is the only one that fits either of them.
  for (const indexes of claims.values()) {
    if (indexes.length < 2) continue;
    for (const index of indexes) {
      picks.delete(index);
      refusals.push({ index, reason: "claim" });
    }
  }
  const refused = refusals.map(({ index, ...outcome }) => {
    const row = positions[index];
    return { isin: isinOf(row), message: refusalMessage(row, outcome) };
  });
  return { picks, unheld, refused, lots };
}

/**
 * The account-page preview. It counts the blocks the writer would save, so
 * the number on the press is a number the save produces.
 */
export function previewPayoutSchedule({ positions = [], groups = [] } = {}) {
  const { picks, refused, lots } = assignLots(positions || [], groups || []);
  const matched = [...picks.values()];
  const has = (value) => value !== null && value !== undefined;
  return {
    matched: matched.length,
    lots,
    refused,
    frequency: matched.filter((group) => !!group.frequency).length,
    next: matched.filter((group) => has(group.amount_paise)).length,
    schedule: matched.filter((group) => has(group.future_interest_paise)
      || has(group.future_principal_paise)).length,
  };
}

/**
 * Write one payout file's schedule on the rows that already hold its ISINs.
 *
 * A file ISIN the account does not hold has no row to attach to. Its schedule
 * is refused and named in `unheld`; inventing a position from a payout file is
 * the one thing this writer must never do. A block that cannot be tied to one
 * lot is refused and named in `refused`, with a message a person can read.
 *
 * @param {{positions?: Array<object>, groups?: Array<object>, fileName?: string,
 *   source?: string, brokerLabel?: string, today?: string}} input
 * @returns {{rows: Array<object>, matched: number, changed: number,
 *   unheld: Array<string>, refused: Array<{isin: string, message: string}>,
 *   lots: number, meta: {payout_source: string, payout_file: string,
 *   payout_at: string}}}
 */
export function applyPayoutSchedule({ positions = [], groups = [], fileName = "",
  source = "", brokerLabel = "DigiFinn",
  today = new Date().toISOString().slice(0, 10) } = {}) {
  const { picks, unheld, refused, lots } = assignLots(positions || [], groups || []);
  let matched = 0;
  let changed = 0;
  const rows = (positions || []).map((row, index) => {
    const group = picks.get(index);
    if (!group) return row;
    matched += 1;
    const next = payoutRow(row, group, today);
    if (PAYOUT_FIELDS.some((field) => !same(next[field], row[field]))) changed += 1;
    return next;
  });
  const payoutSource = source === "cashflow"
    ? `${brokerLabel} Cashflow Future` : `${brokerLabel} Upcoming Payouts`;
  return {
    rows, matched, changed, unheld, refused, lots,
    meta: { payout_source: payoutSource, payout_file: fileName || "",
      payout_at: today },
  };
}

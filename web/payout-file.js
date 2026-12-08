// A payout report says what a bond will pay, never where it is held. Applying
// one is an enrichment of rows the account already has: no row is added and no
// quantity is touched. The caller chooses the account; this module only writes
// the schedule onto the matching ISINs and reports what had nowhere to land.

import { inferFace } from "./bonds.js";

const upper = (value) => String(value ?? "").trim().toUpperCase();
const isLive = (row) => row?.quantity === null || row?.quantity === undefined
  || Number(row.quantity) > 0;
const same = (left, right) => (left ?? null) === (right ?? null);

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

/**
 * Write one payout file's schedule on the rows that already hold its ISINs.
 *
 * A file ISIN the account does not hold has no row to attach to. Its schedule
 * is refused and named in `unheld`; inventing a position from a payout file is
 * the one thing this writer must never do.
 *
 * @param {{positions?: Array<object>, groups?: Array<object>, fileName?: string,
 *   source?: string, brokerLabel?: string, today?: string}} input
 * @returns {{rows: Array<object>, matched: number, changed: number,
 *   unheld: Array<string>, meta: {payout_source: string, payout_file: string,
 *   payout_at: string}}}
 */
export function applyPayoutSchedule({ positions = [], groups = [], fileName = "",
  source = "", brokerLabel = "DigiFinn",
  today = new Date().toISOString().slice(0, 10) } = {}) {
  const byIsin = new Map();
  for (const group of groups || []) {
    const isin = upper(group?.isin);
    if (isin) byIsin.set(isin, group);
  }
  const live = new Set(payoutPositions(positions).map((row) => upper(row.security_id)));
  const unheld = [...byIsin.keys()].filter((isin) => !live.has(isin));
  let matched = 0;
  let changed = 0;
  const rows = (positions || []).map((row) => {
    if (!isLive(row)) return row;
    const group = byIsin.get(upper(row.security_id));
    if (!group) return row;
    matched += 1;
    const next = payoutRow(row, group, today);
    if (PAYOUT_FIELDS.some((field) => !same(next[field], row[field]))) changed += 1;
    return next;
  });
  const payoutSource = source === "cashflow"
    ? `${brokerLabel} Cashflow Future` : `${brokerLabel} Upcoming Payouts`;
  return {
    rows, matched, changed, unheld,
    meta: { payout_source: payoutSource, payout_file: fileName || "",
      payout_at: today },
  };
}

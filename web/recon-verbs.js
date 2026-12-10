// The reconcile card's verbs, as rules. A line that cannot be settled by the
// file is settled by a person, and the record of that choice is tied to the
// statement date it was made against: the next statement asks again.
//
// Pure: the caller passes the holdings, the statement date and the stored
// acceptances.

import { dayLabel } from "./dates.js";

export const MOVE_COST_LABEL = "Move this cost to…";
export const INCOMPLETE_LABEL = "This statement is incomplete";
export const PRICE_LABEL = "Add purchase price";

export const ACCEPT_KEPT_QUANTITY = "kept-quantity";
export const ACCEPT_INCOMPLETE_STATEMENT = "incomplete-statement";

const isinOf = (row) => String(row?.security_id || "").trim().toUpperCase();
const live = (row) => !row?.disposed_at
  && (row?.quantity === null || row?.quantity === undefined
    || Number(row.quantity) > 0);
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const units = (n) => {
  const v = num(n);
  return `${v} unit${v === 1 ? "" : "s"}`;
};

/** The quantity button names the depository's number, never a guess. */
export function useDematLabel(quantity) {
  return `Use the demat's ${num(quantity)}`;
}

/** The acceptance button names the portfolio's number, never a guess. */
export function keepLabel(quantity) {
  return `Keep ${num(quantity)}`;
}

/** The acceptance that applies to this exact statement, or null. */
export function acceptanceFor(acceptances, isin, asOf) {
  const key = String(isin || "").trim().toUpperCase();
  if (!key || !acceptances) return null;
  const entry = acceptances[key];
  if (!entry) return null;
  return String(entry.asOf || "") === String(asOf || "") ? entry : null;
}

/** The acceptances that still apply to this statement, oldest dropped. */
export function currentAcceptances(acceptances, asOf) {
  const out = {};
  for (const [isin, entry] of Object.entries(acceptances || {})) {
    if (String(entry?.asOf || "") === String(asOf || "")) out[isin] = entry;
  }
  return out;
}

/**
 * The quantity patches that make the cost lots total the depository's number.
 * Cost is never touched: only `quantity` is written, and no row is removed.
 * @param {Array<object>} rows the cost file's holding rows
 * @param {string} isin
 * @param {number} quantity the depository's quantity
 * @returns {{ok: boolean, reason?: string, total: number, costPaise: number,
 *   changed: Array<{id: number, from: number, to: number}>}}
 */
export function planQuantityLots(rows, isin, quantity) {
  const key = isinOf({ security_id: isin });
  const mine = (rows || []).filter((row) => isinOf(row) === key && live(row));
  const total = mine.reduce((sum, row) => sum + num(row.quantity), 0);
  const costPaise = mine.reduce((sum, row) => sum + num(row.cost_paise), 0);
  const want = num(quantity);
  if (!mine.length) return { ok: false, reason: "no-lot", total, costPaise, changed: [] };
  if (!(want > 0)) return { ok: false, reason: "no-quantity", total, costPaise, changed: [] };
  let delta = want - total;
  const changed = [];
  for (let i = mine.length - 1; i >= 0 && delta !== 0; i -= 1) {
    const row = mine[i];
    const from = num(row.quantity);
    if (delta > 0) {
      changed.push({ id: row.id, from, to: from + delta });
      delta = 0;
      break;
    }
    const take = Math.min(from, -delta);
    const to = from - take;
    changed.push({ id: row.id, from, to });
    delta += take;
  }
  return { ok: true, total, costPaise, changed };
}

const rupees = (paise) => `₹${Number(paise / 100).toLocaleString("en-IN",
  { maximumFractionDigits: 2 })}`;

/** What the quantity press wrote, and what it deliberately did not. */
export function quantityReceipt(plan, isin, label = "") {
  const name = label || isin;
  if (!plan?.ok) return "";
  const total = plan.changed.length
    ? plan.changed.reduce((sum, patch) => sum + num(patch.to), 0)
    : plan.total;
  if (!plan.changed.length) {
    return `The cost lots already hold ${units(total)} for ${name}; nothing changed.`;
  }
  return `Wrote ${units(total)} on the cost lots for ${name}. `
    + `Their cost of ${rupees(plan.costPaise)} stays as it was.`;
}

/** What an acceptance recorded, in one line. */
export function acceptanceReceipt(entry) {
  if (!entry) return "";
  const name = entry.label || entry.isin || "this bond";
  const when = entry.asOf ? `the statement of ${dayLabel(entry.asOf)}` : "this statement";
  if (entry.reason === ACCEPT_INCOMPLETE_STATEMENT) {
    return `Accepted that ${when} does not list ${name}.`;
  }
  if (entry.reason === ACCEPT_KEPT_QUANTITY) {
    return `Kept portfolio ${units(entry.quantity)} against ${when} for ${name}.`;
  }
  return `Accepted ${when} for ${name}.`;
}

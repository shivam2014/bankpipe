// Bond lots that have a date on the account page belong on the calendar too.
// A live lot is a future maturity; a matured lot is money still owed and is
// labelled awaiting payment. The amount shown here is face value, the principal
// the issuer returns, not the total-if-held estimate that includes coupons.

import { categoryOf } from "./assets.js";
import { bondLabelName, bondMaturity, inferFace } from "./bonds.js";

const isBondRow = (row) => String(row?.category || "").trim().toLowerCase() === "bond"
  || /^IN[A-Z0-9]{10}$/.test(String(row?.security_id || "").toUpperCase());

/**
 * Every dated bond lot under the given accounts, live and matured.
 *
 * @param {Array<object>} accounts account rows
 * @param {Object<string, Array<object>>} holdingsByAccount
 * @param {string} [today]
 * @returns {Array<{account: object, holding: object, date: string, days: number,
 *   value: number|null, matured: boolean, name: string}>}
 */
export function bondMaturityItems(accounts, holdingsByAccount = {},
  today = new Date().toISOString().slice(0, 10)) {
  const items = [];
  for (const account of accounts || []) {
    const cat = categoryOf(account);
    if (cat !== "demat" && cat !== "bonds") continue;
    const rows = holdingsByAccount?.[account.id] || [];
    for (const holding of rows) {
      if (!isBondRow(holding) || holding.disposed_at) continue;
      const terms = bondMaturity(holding);
      if (!terms.maturity) continue;
      const quantity = Number(holding.quantity) || 0;
      if (quantity <= 0) continue;
      const storedFace = Number(holding.face_paise);
      // The card infers a face from the cost when a report did not state one.
      // The inference needs a cost; a zero-cost row would otherwise invent the
      // smallest face in the table.
      const inferred = Number(holding.cost_paise) > 0
        ? inferFace(holding.cost_paise, quantity) : null;
      const perUnit = storedFace > 0 ? storedFace : (inferred !== null ? inferred * 100 : null);
      const value = perUnit !== null ? Math.round(perUnit * quantity) : null;
      const days = Math.ceil((Date.parse(terms.maturity) - Date.parse(today)) / 86400000);
      items.push({
        account,
        holding,
        date: terms.maturity,
        days,
        value,
        inferred: !(storedFace > 0) && perUnit !== null,
        matured: terms.maturity < today,
        name: bondLabelName(holding.label) || holding.label
          || holding.security_id || "Bond",
      });
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date)
    || a.name.localeCompare(b.name));
}

export function bondUpcomingItems(accounts, holdingsByAccount = {},
  today = new Date().toISOString().slice(0, 10)) {
  return bondMaturityItems(accounts, holdingsByAccount, today)
    .filter((item) => !item.matured && item.days >= 0);
}

export function bondWhenText(days) {
  if (days < 0) return `${-days} days ago`;
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

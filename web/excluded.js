// A statement can print its summary as a row the old parser read as a
// transaction. The row is real data in the file but not a payment, so it is
// hidden rather than deleted: the marker is reversible and the row stays in the
// database for Undo.

export const SUMMARY_REASON = "statement-summary";
export const SUMMARY_NOTICE_KEY = "bp.summaryNoticeDismissed";

export function summaryNotice(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n === 1) {
    return "1 row that looks like a statement summary was hidden. "
      + "It broke the balance chain.";
  }
  return `${n} rows that look like statement summaries were hidden. `
    + "They broke the balance chain.";
}

/**
 * The ids of rows that match every summary signal at once:
 * no narration, a date after the newest narrated row, an amount shaped like a
 * balance (equal to a printed balance, or more than ten times the largest one),
 * and a running balance that does not follow.
 *
 * @param {Array<{id: number, date?: string, narration?: string,
 *   amount?: number|null, balance?: number|null}>} rows one account's facts
 * @returns {number[]}
 */
export function findSummaryRows(rows = []) {
  const list = (rows || []).filter(Boolean);
  const narrated = list.filter((row) => String(row.narration || "").trim());
  if (!narrated.length) return [];
  const newest = narrated.map((row) => String(row.date || ""))
    .filter(Boolean).sort().pop();
  if (!newest) return [];
  const balances = new Set(narrated
    .filter((row) => row.balance !== null && row.balance !== undefined)
    .map((row) => Math.abs(Number(row.balance))));
  if (!balances.size) return [];
  const largestBalance = Math.max(...balances);
  const ordered = list.slice().sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || ""))
    || Number(a.id) - Number(b.id));
  const out = [];
  let previous = null;
  for (const row of ordered) {
    const narration = String(row.narration || "").trim();
    const amount = row.amount === null || row.amount === undefined
      ? null : Number(row.amount);
    const balance = row.balance === null || row.balance === undefined
      ? null : Number(row.balance);
    const date = String(row.date || "");
    if (narration) {
      if (balance !== null) previous = balance;
      continue;
    }
    const candidate = date && date > newest
      && amount !== null && balance !== null
      && (balances.has(Math.abs(amount))
        || (largestBalance > 0 && Math.abs(amount) > largestBalance * 10))
      && previous !== null
      && Math.abs(balance - (previous + amount)) > 1;
    if (candidate) {
      out.push(Number(row.id));
      continue;
    }
    if (balance !== null) previous = balance;
  }
  return out;
}

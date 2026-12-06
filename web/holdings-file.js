import { mergeHoldingsFile } from "./import-flow.js";

/**
 * Project and write one plain holdings file onto an account. The store is the
 * consent boundary: this module only decides the projection, and the writer
 * refuses any row that would replace a hand-entered holding without one of the
 * markers the projection carries.
 *
 * @param {{store: object, account: object, rows?: Array<object>, file?: string,
 *   asOf?: string, defaultCategory?: string, acceptAsk?: boolean|null}} input
 * @returns {Promise<{needsChoice: boolean, plan: object,
 *   rows: Array<object>, asks: Array<object>}>}
 */
export async function applyHoldingsFile({ store, account, rows = [], file = "",
  asOf = "", defaultCategory = "", acceptAsk = null } = {}) {
  const holdings = await store.listHoldings(account.id);
  const { plan, rows: merged } = mergeHoldingsFile({
    account, holdings, rows, file, asOf, defaultCategory,
    acceptAsk: acceptAsk === true,
  });
  const asks = (plan.decisions || []).filter((decision) => decision.action === "ask");
  if (asks.length && acceptAsk !== true && acceptAsk !== false) {
    return { needsChoice: true, plan, rows: merged, asks };
  }
  await store.replaceHoldings(account.id, merged, asOf, {
    caller: file ? `holdings file ${file}` : "holdings file",
  });
  return { needsChoice: false, plan, rows: merged, asks };
}

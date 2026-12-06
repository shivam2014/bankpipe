import { mergeHoldingsFile } from "./import-flow.js";
import { planSnapshotFile } from "./attach.js";

/**
 * Project one holdings file onto an account without writing. A plain account
 * uses the merge plan, which asks before a hand-entered row changes. A
 * statement account uses the snapshot plan, which keeps every hand-entered row
 * and its ISIN out of the report's reach.
 *
 * @param {{account?: object, holdings?: Array<object>, rows?: Array<object>,
 *   file?: string, asOf?: string, defaultCategory?: string,
 *   acceptAsk?: boolean|null,
 *   snapshot?: {fileAsOf?: string, statementAsOf?: string}|null}} input
 * @returns {{needsChoice: boolean, empty: boolean, plan: object,
 *   rows: Array<object>, asks: Array<object>}}
 */
export function projectHoldingsFile({ account = null, holdings = [], rows = [],
  file = "", asOf = "", defaultCategory = "", acceptAsk = null,
  snapshot = null } = {}) {
  if (snapshot) {
    const plan = planSnapshotFile({ positions: holdings, rows,
      fileAsOf: snapshot.fileAsOf || "",
      statementAsOf: snapshot.statementAsOf || "" });
    return {
      needsChoice: false,
      empty: plan.mode === "cost" && !plan.attached && !plan.rows.length,
      plan, rows: plan.rows, asks: [],
    };
  }
  const { plan, rows: merged } = mergeHoldingsFile({
    account, holdings, rows, file, asOf, defaultCategory,
    acceptAsk: acceptAsk === true,
  });
  const asks = (plan.decisions || []).filter((decision) => decision.action === "ask");
  return {
    needsChoice: asks.length > 0 && acceptAsk !== true && acceptAsk !== false,
    empty: false, plan, rows: merged, asks,
  };
}

/**
 * Project and write one holdings file onto an account. The store is the consent
 * boundary: this module only builds the rows, and the writer refuses any row
 * that would replace a hand-entered holding without one of the markers the
 * projection carries.
 *
 * @param {{store: object, account: object, rows?: Array<object>, file?: string,
 *   asOf?: string, defaultCategory?: string, acceptAsk?: boolean|null,
 *   snapshot?: {fileAsOf?: string, statementAsOf?: string}|null}} input
 * @returns {Promise<{needsChoice: boolean, empty: boolean, plan: object,
 *   rows: Array<object>, asks: Array<object>}>}
 */
export async function applyHoldingsFile({ store, account, rows = [], file = "",
  asOf = "", defaultCategory = "", acceptAsk = null, snapshot = null } = {}) {
  const holdings = await store.listHoldings(account.id);
  const projected = projectHoldingsFile({
    account, holdings, rows, file, asOf, defaultCategory, acceptAsk, snapshot,
  });
  if (projected.needsChoice || projected.empty) return projected;
  await store.replaceHoldings(account.id, projected.rows, asOf, {
    caller: snapshot
      ? "holdings file on a statement account"
      : (file ? `holdings file ${file}` : "holdings file"),
  });
  return projected;
}

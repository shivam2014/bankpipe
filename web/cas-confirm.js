// The CAS import confirmation, as a pure renderer. The dialog is the last copy
// the owner reads before a write, so it lives here where a test can render it.
// The counts come from the same plan the writer will run.

import { escapeHtml, jsArg } from "./escape.js";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The heading, detail and button the confirm dialog shows.
 * @param {{depository?: string, statementAsOf?: string, accountAsOf?: string,
 *   incoming?: number, adding?: number, replacing?: number, keeping?: number,
 *   removing?: number, staying?: number, stale?: boolean}} input
 * @returns {{title: string, detail: string, action: string}}
 */
export function casConfirmCopy({ depository = "", statementAsOf = "", accountAsOf = "",
  incoming = 0, adding = 0, replacing = 0, keeping = 0, removing = 0, staying = 0,
  stale = false } = {}) {
  const source = depository ? `${depository} ` : "";
  if (!stale) {
    return {
      title: `Replace ${plural(replacing, "existing holding")} with ${incoming} `
        + `from the ${source}statement?`,
      detail: `${removing
        ? `${plural(removing, "holding")} not named in this statement will be removed.`
        : "No holding will be removed."}${staying
        ? ` ${plural(staying, "other")} stay unchanged.` : ""}`,
      action: "Replace and import",
    };
  }
  const when = statementAsOf ? `dated ${statementAsOf}` : "undated";
  const valued = `The account is valued as on ${accountAsOf}, and the statement is ${when}.`;
  const keepText = keeping === 1
    ? "The holding it names that is already on file is not replaced by this file's "
      + "units, value or date."
    : `The ${keeping} holdings it names that are already on file are not replaced by `
      + "this file's units, value or date.";
  const addText = adding === 1
    ? "One new holding will be added."
    : `${adding} new holdings will be added.`;
  const replaceText = replacing
    ? ` ${plural(replacing, "holding")} will be replaced from the statement.` : "";
  if (replacing && keeping) {
    return {
      title: `Import the ${source}statement?`,
      detail: `${valued} ${keepText}${replaceText}${adding ? ` ${addText}` : ""}`,
      action: "Import",
    };
  }
  if (keeping && adding) {
    return {
      title: `Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement and keep ${keeping} on file?`,
      detail: `${valued} ${keepText} ${addText}`,
      action: "Add and import",
    };
  }
  if (keeping) {
    return {
      title: `Keep the account as it is and import the ${source}statement?`,
      detail: `${valued} ${keepText} No new holding will be added.`,
      action: "Keep and import",
    };
  }
  if (adding) {
    return {
      title: `Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement without replacing the account?`,
      detail: `${valued} The rows on file are not replaced by this file's units, value `
        + `or date. ${addText}`,
      action: "Add and import",
    };
  }
  return {
    title: `Import the ${source}statement without replacing the account?`,
    detail: `${valued} No holding will be added or replaced; the rows on file are not `
      + "replaced by this file's units, value or date.",
    action: "Import",
  };
}

/**
 * The confirm dialog's inner HTML, ready for the card host.
 * @param {{key?: string, places?: number} & Parameters<typeof casConfirmCopy>[0]} input
 * @returns {string}
 */
export function casConfirmHtml(state = {}) {
  const copy = casConfirmCopy(state);
  const key = String(state.key || "cas-host");
  const places = Number(state.places) || 1;
  return `<div class="card pad import-wrong">
        <b>${escapeHtml(copy.title)}</b>
        <div class="muted">${escapeHtml(copy.detail)}</div>
        <div class="muted">It writes into ${places} account${places === 1 ? "" : "s"}.
          A backup is saved first, and nothing is written until you confirm.</div>
        <div class="import-actions">
          <button class="btn primary" onclick="bpCasImportConfirm(${jsArg(key)})">
            ${escapeHtml(copy.action)}</button>
          <button class="btn" onclick="bpCasImportCancel(${jsArg(key)})">Cancel</button>
        </div></div>`;
}

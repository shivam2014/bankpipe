// The CAS import confirmation, as a pure renderer. The dialog is the last copy
// the owner reads before a write, so it lives here where a test can render it.
// The counts come from the same plan the writer will run.

import { escapeHtml, jsArg } from "./escape.js";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The heading, detail and button the confirm dialog shows.
 * @param {{depository?: string, statementAsOf?: string, accountAsOf?: string,
 *   incoming?: number, adding?: number, replacing?: number, keeping?: number,
 *   removing?: number, staying?: number, stale?: boolean, applied?: number,
 *   reflected?: number, conflicts?: number}} input
 * @returns {{title: string, detail: string, action: string}}
 */
export function casConfirmCopy({ depository = "", statementAsOf = "", accountAsOf = "",
  incoming = 0, adding = 0, replacing = 0, keeping = 0, removing = 0, staying = 0,
  stale = false, applied = 0, reflected = 0, conflicts = 0 } = {}) {
  const source = depository ? `${depository} ` : "";
  const countMovements = (n) => `${n} sale${n === 1 ? "" : "s"} or `
    + `transfer${n === 1 ? "" : "s"}`;
  const movementText = [
    applied ? `The statement's ${countMovements(applied)} will be recorded.` : "",
    reflected ? `The statement's ${countMovements(reflected)} ${
      reflected === 1 ? "is" : "are"} already reflected in the row on file, so the `
      + "units do not change." : "",
    conflicts ? "The report on file disagrees about the units." : "",
  ].filter(Boolean).join(" ");
  const movementSuffix = movementText ? ` ${movementText}` : "";
  if (!stale) {
    return {
      title: `Replace ${plural(replacing, "existing holding")} with ${incoming} `
        + `from the ${source}statement?`,
      detail: `${removing
        ? `${plural(removing, "holding")} not named in this statement will be removed.`
        : "No holding will be removed."}${staying
        ? ` ${plural(staying, "other")} stay unchanged.` : ""}${movementSuffix}`,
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
  const title = (base) => applied
    ? `Import the ${source}statement and apply ${applied} `
      + `sale${applied === 1 ? "" : "s"}?`
    : base;
  if (replacing && keeping) {
    return {
      title: title(`Import the ${source}statement?`),
      detail: `${valued} ${keepText}${replaceText}${adding ? ` ${addText}` : ""}${movementSuffix}`,
      action: "Import",
    };
  }
  if (keeping && adding) {
    return {
      title: title(`Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement and keep ${keeping} on file?`),
      detail: `${valued} ${keepText} ${addText}${movementSuffix}`,
      action: "Add and import",
    };
  }
  if (keeping) {
    return {
      title: title(`Keep the account as it is and import the ${source}statement?`),
      detail: `${valued} ${keepText} No new holding will be added.${movementSuffix}`,
      action: applied ? "Apply and import" : "Keep and import",
    };
  }
  if (adding) {
    return {
      title: title(`Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement without replacing the account?`),
      detail: `${valued} The rows on file are not replaced by this file's units, value `
        + `or date. ${addText}${movementSuffix}`,
      action: "Add and import",
    };
  }
  return {
    title: title(`Import the ${source}statement without replacing the account?`),
    detail: `${valued} No holding will be added or replaced; the rows on file are not `
      + `replaced by this file's units, value or date.${movementSuffix}`,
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

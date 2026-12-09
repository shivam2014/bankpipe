// The CAS import confirmation, as a pure renderer. The dialog is the last copy
// the owner reads before a write, so it lives here where a test can render it.
// The counts come from the same plan the writer will run.

import { escapeHtml, jsArg } from "./escape.js";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The heading, detail and button the confirm dialog shows.
 * @param {{depository?: string, statementAsOf?: string, accountAsOf?: string,
 *   incoming?: number, adding?: number, replacing?: number, keeping?: number,
 *   removing?: number, staying?: number, stale?: boolean,
 *   appliedKinds?: object, reflectedKinds?: object,
 *   linked?: Array<{label: string, units: number, printed?: number,
 *     remainder?: number}>, linkedStayed?: Array<{label: string, units: number}>,
 *   conflicts?: number, clearedAccounts?: Array<string>,
 *   refusedCredits?: number}} input
 * @returns {{title: string, detail: string, action: string}}
 */
export function casConfirmCopy({ depository = "", statementAsOf = "", accountAsOf = "",
  incoming = 0, adding = 0, replacing = 0, keeping = 0, removing = 0, staying = 0,
  stale = false, appliedKinds = {}, reflectedKinds = {}, linked = [],
  linkedStayed = [], conflicts = 0, clearedAccounts = [], refusedCredits = 0 } = {}) {
  const source = depository ? `${depository} ` : "";
  const KIND_WORDS = {
    purchase: ["purchase", "purchases"],
    sale: ["sale", "sales"],
    "transfer-in": ["inbound transfer", "inbound transfers"],
    "transfer-out": ["outbound transfer", "outbound transfers"],
    movement: ["disposal", "disposals"],
  };
  const kindList = (counts = {}) => {
    const parts = [];
    for (const kind of Object.keys(KIND_WORDS)) {
      const n = Number(counts[kind]) || 0;
      if (!n) continue;
      const [one, many] = KIND_WORDS[kind];
      parts.push(`${n} ${n === 1 ? one : many}`);
    }
    return parts.join(" and ");
  };
  const kindTotal = (counts = {}) => Object.values(counts)
    .reduce((sum, n) => sum + (Number(n) || 0), 0);
  const appliedText = kindList(appliedKinds);
  const reflectedText = kindList(reflectedKinds);
  const appliedCount = kindTotal(appliedKinds);
  const reflectedCount = kindTotal(reflectedKinds);
  const linkedBody = linked.map((item) =>
    `${item.units} unit${item.units === 1 ? "" : "s"} out of ${item.label}`).join(" and ");
  const restParts = linked.filter((item) => Number(item.remainder) > 0)
    .map((item) => `${item.remainder} unit${item.remainder === 1 ? "" : "s"}`);
  const linkedText = linkedBody
    ? `It also takes ${linkedBody}, the linked cost record${
      linked.length === 1 ? "" : "s"}${restParts.length
      ? `; the other ${restParts.join(" and ")} stay` : ""}.`
    : "";
  const stayedText = linkedStayed.map((item) =>
    `The live units in the linked cost record ${item.label} did not change; the `
    + `${item.units} units stay.`).join(" ");
  const refusedText = refusedCredits
    ? `The statement's ${refusedCredits} credit${refusedCredits === 1 ? "" : "s"} `
      + `ha${refusedCredits === 1 ? "s" : "ve"} no purchase or transfer wording and `
      + "will not be added."
    : "";
  const clearedText = clearedAccounts.length
    ? ` The file prints no date, so the holdings date on ${
      clearedAccounts.join(" and ")} will be cleared.`
    : "";
  const movementText = [
    appliedText ? `The statement's ${appliedText} will be recorded.` : "",
    reflectedText ? `The statement's ${reflectedText} ${
      reflectedCount === 1 ? "is" : "are"} already reflected in the row on file, so the `
      + "units do not change." : "",
    linkedText,
    stayedText,
    refusedText,
    conflicts ? "The report on file disagrees about the units." : "",
  ].filter(Boolean).join(" ");
  const movementSuffix = movementText ? ` ${movementText}` : "";
  const onlyDisposals = appliedCount > 0
    && Object.keys(appliedKinds).every((kind) => kind === "movement");
  const title = (base) => appliedText
    ? `Import the ${source}statement and ${onlyDisposals ? "record" : "apply"} ${appliedText}?`
    : base;
  if (!stale) {
    return {
      title: `Replace ${plural(replacing, "existing holding")} with ${incoming} `
        + `from the ${source}statement?`,
      detail: `${removing
        ? `${plural(removing, "holding")} not named in this statement will be removed.`
        : "No holding will be removed."}${staying
        ? ` ${plural(staying, "other")} stay unchanged.` : ""}${movementSuffix}${clearedText}`,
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
      title: title(`Import the ${source}statement?`),
      detail: `${valued} ${keepText}${replaceText}${adding ? ` ${addText}` : ""}${movementSuffix}${clearedText}`,
      action: "Import",
    };
  }
  if (keeping && adding) {
    return {
      title: title(`Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement and keep ${keeping} on file?`),
      detail: `${valued} ${keepText} ${addText}${movementSuffix}${clearedText}`,
      action: "Add and import",
    };
  }
  if (keeping) {
    return {
      title: title(`Keep the account as it is and import the ${source}statement?`),
      detail: `${valued} ${keepText} No new holding will be added.${movementSuffix}${clearedText}`,
      action: appliedCount ? "Apply and import" : "Keep and import",
    };
  }
  if (adding) {
    return {
      title: title(`Add ${adding} new holding${adding === 1 ? "" : "s"} from the `
        + `${source}statement without replacing the account?`),
      detail: `${valued} The rows on file are not replaced by this file's units, value `
        + `or date. ${addText}${movementSuffix}${clearedText}`,
      action: "Add and import",
    };
  }
  return {
    title: title(`Import the ${source}statement without replacing the account?`),
    detail: `${valued} No holding will be added or replaced; the rows on file are not `
      + `replaced by this file's units, value or date.${movementSuffix}${clearedText}`,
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
  const linked = Array.isArray(state.linked) ? state.linked : [];
  const stayed = Array.isArray(state.linkedStayed) ? state.linkedStayed : [];
  const linkedCount = linked.length + stayed.length;
  const accountsText = `${places} holding account${places === 1 ? "" : "s"}`;
  const linkedText = linkedCount
    ? ` and ${linkedCount} linked cost record${linkedCount === 1 ? "" : "s"}` : "";
  return `<div class="card pad import-wrong">
        <b>${escapeHtml(copy.title)}</b>
        <div class="muted">${escapeHtml(copy.detail)}</div>
        <div class="muted">It writes into ${accountsText}${linkedText}.
          A backup is saved first, and nothing is written until you confirm.</div>
        <div class="import-actions">
          <button class="btn primary" onclick="bpCasImportConfirm(${jsArg(key)})">
            ${escapeHtml(copy.action)}</button>
          <button class="btn" onclick="bpCasImportCancel(${jsArg(key)})">Cancel</button>
        </div></div>`;
}

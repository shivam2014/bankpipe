// The Reconcile card, as text. The audit lives in recon.js and the storage link
// in db.js; this only turns a result into the sentence a person reads, so the
// wording is testable without a browser.
//
// The one rule: a card that has nothing to say says why. An empty list is not a
// clean report, it is a missing statement.

import { jsArg } from "./escape.js";
import { categoryOf } from "./assets.js";
import { dayLabel, isoDay } from "./dates.js";
import { acceptanceFor, useDematLabel, keepLabel, MOVE_COST_LABEL,
  INCOMPLETE_LABEL, PRICE_LABEL } from "./recon-verbs.js";

const escape = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

const FUND_ACCOUNT = /mutual\s*fund|^mf$/i;

/** The one localStorage key a dismissed card uses. Per account, restorable. */
export function reconDismissKey(assetId) {
  return `bp.recon.dismissed.${String(assetId || "")}`;
}

/** Does this account have a bond reconcile at all? */
export function reconEligible(asset, holdings = []) {
  const cat = categoryOf(asset);
  if (cat === "bonds") return true;
  if (cat !== "demat") return false;
  if (FUND_ACCOUNT.test(String(asset?.subtype || ""))) return false;
  return (holdings || []).some((h) =>
    String(h?.category || "").toLowerCase() === "bond");
}

const HIDDEN_REASONS = new Set([
  "no-cost-source", "no-bond-holdings", "no-linked-demat", "not-applicable",
]);

/** A result that has a card to show. The hidden reasons stay off the page. */
export function reconHasCard(result) {
  return !!result && !HIDDEN_REASONS.has(result.reason);
}

export function reconHiddenHtml() {
  return `<div class="card pad recon-hidden">
    <span class="muted">Reconcile hidden for this account.</span>
    <button class="actlink" onclick="bpReconShow()">Show again</button></div>`;
}

const units = (n) => {
  const v = Number(n) || 0;
  return `${v} unit${v === 1 ? "" : "s"}`;
};

const dayText = (value) => dayLabel(value);

// The left side is the linked cost portfolio (the trade file), never the
// counterparty: "portfolio" is what the person actually owns there.
const STATE_TEXT = {
  quantity_differs: (l) => `portfolio ${units(l.lotQty)} · depository ${units(l.custodianQty)}`,
  not_settled: (l) => l.firstPurchase
    ? `portfolio ${units(l.lotQty)} · not in the statement`
    : `portfolio ${units(l.lotQty)} · purchase date unknown`,
  cost_missing: (l) => `${units(l.custodianQty)} held · no purchase record`,
  in_transit: (l) => `bought ${dayText(l.firstPurchase)} · after the statement date`,
  matched: (l) => units(l.lotQty),
  closed: (l) => `matured ${l.maturity}`,
};

const STATE_LABEL = {
  quantity_differs: "Quantity differs",
  not_settled: "Not settled",
  cost_missing: "Cost missing",
  in_transit: "In transit",
  matched: "Matched",
  closed: "Closed",
};

/** The one-line receipt: what was compared and what broke. */
export function reconHeadline(result) {
  if (!result) return "";
  if (result.reason === "empty") {
    return "No demat number on this asset yet. Add it to link the depository statement.";
  }
  if (result.reason === "client-code" || result.reason === "unknown") {
    return "The number here is not a BO ID, so no depository statement can be matched to it.";
  }
  if (result.reason === "no-second-statement") {
    return "No second statement for this account yet. Import the demat file or a CAS to audit it.";
  }
  if (result.reason === "ambiguous-pair") {
    return "Two assets share this demat. Make one of them the depository view before auditing.";
  }
  if (result.reason === "no-bond-holdings") {
    return "This account holds no bond positions, so there is nothing to reconcile.";
  }
  if (result.reason === "no-linked-demat") {
    return "No demat account is linked to this bond portfolio yet.";
  }
  if (result.reason === "unlinked-demat") {
    return "This bond portfolio names a demat that is not on file. Import that statement "
      + "or attach it to the right demat.";
  }
  if (result.reason === "unlinked-ucid") {
    return "This bond portfolio names a UCID that no account carries. Add it to the right "
      + "demat or import its holdings report.";
  }
  if (result.reason === "unlinked-client") {
    return "This bond portfolio names a client key that no account carries. Add it to the "
      + "right demat or import its holdings report.";
  }
  if (result.reason === "ambiguous-key") {
    return Number(result.keyHolds) === 0
      ? "More than one demat carries this portfolio's key, and none holds its "
        + "bonds. Choose the right one before auditing."
      : "More than one demat carries this portfolio's key. "
        + "Choose the right one before auditing.";
  }
  if (result.reason === "ambiguous-demat") {
    return "More than one demat holds some of this portfolio. "
      + "Link the right one before auditing.";
  }
  if (result.reason === "not-applicable") {
    return "Reconciliation compares bond lots with a demat. This account is neither.";
  }
  if (result.reason === "foreign-holder") {
    return categoryOf(result.asset) === "bonds"
      ? "This cost portfolio names another holder. It was not used to cost a demat."
      : "A cost portfolio for another holder overlaps this account. It was not used.";
  }
  const total = Number(result.total) || 0;
  const breaks = Number(result.breaks) || 0;
  const matched = Number(result.counts?.matched) || 0;
  const transits = Number(result.counts?.in_transit) || 0;
  const asOf = isoDay(result.asOf);
  const latest = isoDay(result.latestPurchase);
  // One line, because the age of the statement is part of the verdict: a gap
  // against a statement older than the trade that created it is not the same
  // finding as a gap against the latest one.
  const statement = asOf
    ? latest && latest > asOf
      ? ` · statement ${dayText(asOf)} · trades to ${dayText(latest)}`
      : ` · statement ${dayText(asOf)}`
    : "";
  const transit = transits ? ` · ${transits} in transit` : "";
  return `${total} position${total === 1 ? "" : "s"} · ${matched} matched · `
    + `${breaks} break${breaks === 1 ? "" : "s"}${transit}${statement}`;
}

/** "cost from this account's own lots · Motilal report · 8 Dec" or
 * "cost from the portfolio attached · Motilal report · 25 Nov". The file label
 * sits beside the date so the source is named, not just the day. */
export function reconSourceLine(result) {
  if (!result || categoryOf(result.asset) !== "demat") return "";
  const short = (value) => dayLabel(value).replace(/ \d{4}$/, "");
  const bits = [result.sourceLabel, result.sourceDate ? short(result.sourceDate) : ""]
    .filter(Boolean);
  const tail = bits.length ? ` · ${bits.join(" · ")}` : "";
  if (result.sourceKind === "own") {
    return `cost from this account's own lots${tail}`;
  }
  if (result.sourceKind === "portfolio") {
    return `cost from the portfolio attached${tail}`;
  }
  return "";
}

/** The refused cost file, named so the reader knows why it was not used. */
export function reconForeignLine(result) {
  const one = (result?.foreign || [])[0];
  if (!one) return "";
  const name = one.seller?.label || "A cost portfolio";
  const holder = String(one.seller?.holder || one.holder || "").trim();
  const basis = (one.basis || []).join(" and ") || "identity";
  const verb = (one.basis || []).length > 1 ? "belong" : "belongs";
  return holder
    ? `${name} was not used: its ${basis} ${verb} to ${holder}, another holder.`
    : `${name} was not used: its ${basis} ${verb} to another holder.`;
}

/** One row per break, in the order recon.js sorted them. An accepted row keeps
 * its place and its label, so the card still shows the fact it accepted. */
export function reconRows(result, { acceptances = {} } = {}) {
  if (!result || !result.lines) return [];
  return result.lines
    .filter((line) => line.state !== "matched")
    .map((line) => {
      const accepted = acceptanceFor(acceptances, line.isin, result.asOf);
      const matured = line.state === "closed";
      const noCost = Number(line.costKnown) === 0;
      const note = matured && noCost ? "Cost needed when the payment is recorded" : "";
      return {
        isin: line.isin,
        label: line.label || line.isin,
        state: line.state,
        stateLabel: STATE_LABEL[line.state] || line.state,
        detail: (STATE_TEXT[line.state] || (() => ""))(line),
        lotQty: line.lotQty,
        custodianQty: line.custodianQty,
        sources: line.sources || [],
        accepted: !!accepted,
        acceptance: accepted || null,
        note,
        actionable: !accepted && !note,
      };
    });
}

const moveId = (isin) => `recon-move-${String(isin || "").replace(/[^A-Za-z0-9]/g, "")}`;

function rowVerbs(row, accountId, demats) {
  if (!accountId || !row.actionable) return "";
  const id = jsArg(accountId);
  const isin = jsArg(row.isin);
  if (row.state === "quantity_differs") {
    return `<div class="recon-verbs">
      <button class="mini-btn" title="Write the depository's quantity on the cost lots"
        onclick="bpReconUseDemat(${id},${isin})">${useDematLabel(row.custodianQty)}</button>
      <button class="mini-btn" title="Accept the portfolio's quantity for this statement"
        onclick="bpReconKeep(${id},${isin})">${keepLabel(row.lotQty)}</button></div>`;
  }
  if (row.state === "not_settled") {
    const choices = (demats || []).filter((demat) => demat && demat.id);
    const picker = choices.length
      ? `<select class="recon-move-pick" id="${moveId(row.isin)}"
          aria-label="Choose a demat for this cost">
          <option value="">Choose a demat</option>
          ${choices.map((demat) => `<option value="${escape(demat.id)}">${
            escape(demat.label || demat.id)}</option>`).join("")}
        </select>`
      : `<span class="muted recon-none">No other demat account to move it to.</span>`;
    return `<div class="recon-verbs">${picker}
      ${choices.length ? `<button class="mini-btn"
        onclick="bpReconMoveCost(${id},${isin})">${MOVE_COST_LABEL}</button>` : ""}
      <button class="mini-btn" title="Accept this gap for this statement only"
        onclick="bpReconIncomplete(${id},${isin})">${INCOMPLETE_LABEL}</button></div>`;
  }
  if (row.state === "cost_missing") {
    return `<div class="recon-verbs">
      <button class="mini-btn" title="Open this bond's purchase price"
        onclick="bpReconPrice(${id},${isin})">${PRICE_LABEL}</button></div>`;
  }
  return "";
}

/** The whole card. `money` formats paise so this module stays free of the UI. */
export function reconCardHtml(result, { money = (p) => String(p), shapeText = "",
  dismissId = "", acceptances = {}, demats = [], receipt = "" } = {}) {
  if (!result) return "";
  const rows = reconRows(result, { acceptances });
  const cost = Number(result.costPaise) || 0;
  const head = reconHeadline(result);
  const sourceLine = reconSourceLine(result);
  const foreignLine = reconForeignLine(result);
  const accountId = String(result.asset?.id || dismissId || "");
  const notes = rows.filter((row) => row.note);
  const breaks = rows.filter((row) => !row.note);
  const body = breaks.length
    ? breaks.map((r) => `<div class="kv-row${r.accepted ? " recon-accepted-row" : ""}">
        <div class="k">${r.stateLabel}</div>
        <div class="v">${escape(r.label)}<br>
          <span class="muted recon-detail">${escape(r.detail)}</span>
          ${r.accepted ? `<span class="pill ok recon-accepted">Accepted</span>`
            : rowVerbs(r, accountId, demats)}
        </div>
      </div>`).join("")
    : "";
  const noteBlock = notes.length
    ? `<div class="recon-notes">${notes.map((r) => `<div class="recon-note">
        <span class="recon-note-name">${escape(r.label)}</span>
        <span class="recon-detail">${escape(r.detail)} · ${escape(r.note)}</span>
      </div>`).join("")}</div>`
    : "";
  // The shape report is safe to paste: counts and formats, never a value. It is
  // the only way a report can be debugged without the statements themselves.
  const shapeBlock = shapeText
    ? `<details style="margin-top:10px">
        <summary class="muted" style="font-size:11px;cursor:pointer">
          Shape report — safe to share</summary>
        <pre style="font-size:11px;white-space:pre-wrap;margin:8px 0 0">${escape(shapeText)}</pre>
      </details>`
    : "";
  return `<div class="card pad recon-card">
    <div class="recon-head">
      <h2>Reconcile</h2>
      <div class="recon-actions">
        ${cost ? `<span class="muted recon-cost">cost ${escape(money(cost))}</span>` : ""}
        ${dismissId ? `<button class="mini-btn"
          onclick="bpReconDismiss(${jsArg(dismissId)})">Dismiss</button>` : ""}
      </div>
    </div>
    <div class="muted recon-headline">${escape(head)}</div>
    ${sourceLine ? `<div class="recon-source">${escape(sourceLine)}</div>` : ""}
    ${foreignLine ? `<div class="recon-foreign">${escape(foreignLine)}</div>` : ""}
    ${receipt ? `<div class="recon-receipt" role="status">${escape(receipt)}</div>` : ""}
    ${body ? `<div class="kv recon-rows">${body}</div>` : ""}
    ${noteBlock}
    ${shapeBlock}
  </div>`;
}
